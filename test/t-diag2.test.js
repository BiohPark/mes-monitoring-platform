'use strict';
// D2 site environment check: verdict rules, the PowerShell host check (with a fake child process — the real one runs on
// the Windows CI job), mark of the web, the timing window, the share text's new fields and reason allowlist, the
// database's operating facts under the least-privilege runtime login, and the host-check route (JSON body, audit first,
// one at a time).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { verdict, finalizeLag } = require('../src/server/diag-rules');
const { probeHost, runPowerShell, parse, interpret, zoneOf } = require('../src/server/hostcheck');
const { createPerf } = require('../src/server/perf');
const { shareText, collect } = require('../src/server/diagnostics');
const { REASONS, isReason, isEventCode } = require('../src/server/reasons');
const { expressLimitBytes } = require('../src/server/db');
const { skipNoDb, freshDb, startApp, client, runtimeLogin, catIds, sql } = require('./helpers');

const codes = (v, level) => v.filter(x => !level || x.level === level).map(x => x.code);
const H = 3600e3;

test('verdict: each rule fires on its fact and stays quiet without enough measurement', () => {
  const now = Date.parse('2026-12-11T10:00:00Z');
  const base = { db: { rtt_ms: 5, clock_skew_ms: 0, express_used_pct: 10, schema: { problems: [], pending: [] }, admins_active: 1, now_utc: new Date(now).toISOString(), ops: {} }, settings: { cycle_s: '10', accept_hours: '24', display_tz: 'Asia/Seoul' } };
  assert.deepStrictEqual(verdict(base, { now }), [], 'a healthy site says nothing');
  assert.deepStrictEqual(codes(verdict({ db: { error: 'ESOCKET' } })), ['db_unreachable']);
  const v = (patch, n = now) => codes(verdict({ ...base, ...patch, db: { ...base.db, ...(patch.db || {}), ops: { ...(patch.db && patch.db.ops) } } }, { now: n }));
  assert.deepStrictEqual(v({ db: { express_used_pct: 75 } }), ['express_over_70']);
  assert.deepStrictEqual(v({ db: { express_used_pct: 91 } }), ['express_over_90']);
  assert.deepStrictEqual(v({ db: { clock_skew_ms: 9000 } }), ['clock_skew']);
  assert.deepStrictEqual(v({ db: { clock_skew_ms: 9000, rtt_ms: 900 } }), [], 'a slow read cannot measure the clock');
  // finalize: the boundary normally sits accept_hours back — that is not "behind"
  const fbOk = new Date(Math.floor((now - 24 * H) / H) * H).toISOString();
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalized_before_utc: fbOk } }), []);
  assert.deepStrictEqual(finalizeLag({ ...base, settings: { ...base.settings, finalized_before_utc: fbOk } }).behind_h, 0);
  const fbLate = new Date(Math.floor((now - 30 * H) / H) * H).toISOString();
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalized_before_utc: fbLate } }), ['finalize_behind']);
  // finalize_pending_utc holds the HOUR being finalized (a day back): age comes from when it was written
  const hourBack = new Date(Math.floor((now - 25 * H) / H) * H).toISOString();
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalize_pending_utc: hourBack }, finalize_pending_since_utc: new Date(now - 1000).toISOString() }), [], 'just started: not stuck');
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalize_pending_utc: hourBack }, finalize_pending_since_utc: new Date(now - 2 * H).toISOString() }), ['finalize_stuck']);
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalize_pending_utc: '' }, finalize_pending_since_utc: new Date(now - 2 * H).toISOString() }), [], 'cleared: nothing pending');
  assert.deepStrictEqual(v({ settings: { ...base.settings, finalized_before_utc: '' } }), [], 'not set yet: nothing to say');
  // timings: below 20 measurements nothing is judged
  const perf = (n, p95) => ({ engine: { running: true, health: { lastSaveFailures: 0, lastFullSaveMs: now, cycleS: 10 }, perf: { n, tx_ms: { p95 }, gave_up: 0 } } });
  assert.deepStrictEqual(v(perf(19, 5000)), []);
  assert.deepStrictEqual(v(perf(20, 1500)), ['writer_slow']);
  assert.deepStrictEqual(v({ perf_db: { cycle: { n: 30, p95: 11000 }, late_24h: 0 } }), ['cycle_over_budget']);
  assert.deepStrictEqual(v({ perf_db: { cycle: { n: 5, p95: 11000 }, late_24h: 2 } }), ['late_samples']);
  // saving: the health rule (2 cycles + 10 s)
  assert.deepStrictEqual(v({ engine: { running: true, health: { lastSaveFailures: 0, lastFullSaveMs: now - 29000, cycleS: 10 } } }), []);
  assert.deepStrictEqual(v({ engine: { running: true, health: { lastSaveFailures: 0, lastFullSaveMs: now - 31000, cycleS: 10 } } }), ['save_stale']);
  assert.deepStrictEqual(v({ engine: { running: true, health: { lastSaveFailures: 2, lastFullSaveMs: now, cycleS: 10 } } }), ['save_failing']);
  // --diagnose has no engine in memory: the heartbeat's age in the database decides
  assert.deepStrictEqual(v({ engine: { heartbeat_age_s: 3600, lock: { platform_running: true, migration_running: false } } }), ['save_stale']);
  assert.deepStrictEqual(v({ engine: { heartbeat_age_s: 20, lock: { platform_running: true, migration_running: false } } }), []);
  assert.deepStrictEqual(v({ engine: { heartbeat_age_s: 3600, lock: { platform_running: false, migration_running: false } } }), ['platform_not_running']);
  // database operations
  assert.deepStrictEqual(v({ db: { ops: { encrypted: 'no_permission', view_server_state: 0, backup: 'no_permission' } } }), ['backup_not_visible', 'no_view_server_state'], 'a missing permission is information, not a fault');
  assert.deepStrictEqual(v({ db: { ops: { encrypted: 'FALSE' } } }), ['db_not_encrypted']);
  assert.deepStrictEqual(v({ db: { ops: { backup: { full: 'none', diff: 'none', log: 'none' }, options: { recovery: 'SIMPLE' } } } }), ['no_full_backup'], 'SIMPLE: no log backups expected');
  assert.deepStrictEqual(v({ db: { ops: { backup: { full: 20, diff: 'none', log: 'none' }, options: { recovery: 'FULL' } } } }), ['log_backup_old']);
  assert.deepStrictEqual(v({ db: { ops: { backup: { full: 200, diff: 'none', log: 2 }, options: { recovery: 'FULL', auto_shrink: true } } } }), ['auto_shrink_on', 'full_backup_old']);
  assert.deepStrictEqual(v({ db: { ops: { volume_free_pct: 4.5 } } }), ['volume_free_low']);
  // the Windows host
  const ps = x => ({ host: { platform: 'windows', os_tz: 'Asia/Seoul', motw_zone: 'none', ps: { complete: true, ps_language: 'FullLanguage', integrity: 'standard', session_id: 0, dpapi_current_user: 'ok', dpapi_local_machine: 'ok', users_can_write_exe: false, users_can_write_dir: false, ...x } } });
  assert.deepStrictEqual(v(ps({})), []);
  assert.deepStrictEqual(v({ host: { platform: 'windows', motw_zone: 'none' } }), ['host_not_checked']);
  assert.deepStrictEqual(v(ps({ dpapi_current_user: 'fail_80090345', dpapi_local_machine: 'fail_80090345' })), ['dpapi_blocked']);
  assert.deepStrictEqual(v(ps({ dpapi_local_machine: 'mismatch' })), ['dpapi_partial']);
  assert.deepStrictEqual(v(ps({ ps_language: 'ConstrainedLanguage', dpapi_current_user: 'fail_80131500', dpapi_local_machine: 'fail_80131500' })), ['constrained_language', 'dpapi_blocked']);
  assert.deepStrictEqual(v(ps({ complete: false, dpapi_current_user: 'timeout', dpapi_local_machine: 'timeout' })), ['powershell_blocked'], 'never tried: not a DPAPI result');
  assert.deepStrictEqual(v(ps({ complete: false, dpapi_current_user: 'spawn_failed', dpapi_local_machine: 'spawn_failed' })), ['powershell_blocked']);
  assert.deepStrictEqual(v(ps({ integrity: 'system', users_can_write_dir: true, session_id: 2 })), ['elevated', 'users_can_write_exe', 'interactive_session']);
  assert.deepStrictEqual(v({ host: { platform: 'windows', motw_zone: 3, os_tz: 'UTC', ps: ps({}).host.ps } }), ['downloaded_mark', 'tz_differs']);
  assert.deepStrictEqual(v({ config: { trust_cert: true } }), ['trust_cert']);
  // order: fail, warn, info
  const mixed = verdict({ db: { error: 'x' }, host: { platform: 'windows', motw_zone: 4 }, config: { trust_cert: true } });
  assert.deepStrictEqual(mixed.map(x => x.level), ['fail', 'warn', 'info', 'info']);
});

// a fake child process: what Windows PowerShell would print, or not
function fakeSpawn({ stdout = '', exit = 0, hang = false, throwCode = null, errorEvent = false } = {}) {
  const calls = [];
  const fn = (file, args, opts) => {
    calls.push({ file, args, opts });
    if (throwCode) throw Object.assign(new Error('spawn'), { code: throwCode });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stdin = new PassThrough();
    let script = ''; child.stdin.on('data', b => { script += b; });
    child.kill = () => { setImmediate(() => child.emit('close', null)); };
    calls[calls.length - 1].script = () => script;
    setImmediate(() => {
      if (errorEvent) return child.emit('error', Object.assign(new Error('x'), { code: 'EACCES' }));
      if (hang) return;
      child.stdout.write(stdout); child.emit('close', exit);
    });
    return child;
  };
  fn.calls = calls;
  return fn;
}
const GOOD = ['MMP_LANG=FullLanguage', 'MMP_SYSTEM=0', 'MMP_ADMIN=0', 'MMP_SESSION=0', 'MMP_DPAPI_LOAD=ok', 'MMP_DPAPI_CurrentUser=ok', 'MMP_DPAPI_LocalMachine=ok', 'MMP_ACL_EXE=0', 'MMP_ACL_DIR=1', 'MMP_DONE=1'].join('\r\n') + '\r\n';

test('host check: PowerShell results in our words; failures of the child are results too', async () => {
  const env = { SystemRoot: 'C:\\Windows', MMP_DB_PASSWORD: 'never-to-child', TEMP: 'C:\\t', Path: 'C:\\evil' };
  const sp = fakeSpawn({ stdout: GOOD });
  const r = await runPowerShell({ env, exePath: 'D:\\mmp\\mmp.exe', spawnFn: sp });
  assert.strictEqual(r.code, 'ok');
  const call = sp.calls[0];
  assert.strictEqual(call.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'by its full path, never through Path');
  assert.deepStrictEqual(call.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
  assert.strictEqual(call.args.length, 5, 'the script is one argument (no stdin: it stopped after one line on Windows)');
  assert.strictEqual(call.opts.stdio[0], 'ignore');
  assert.ok(!('MMP_DB_PASSWORD' in call.opts.env), 'no secret of ours reaches the child');
  assert.strictEqual(call.opts.env.Path.split(';')[0], 'C:\\Windows\\System32');
  assert.strictEqual(call.opts.env.MMP_PROBE_EXE, 'D:\\mmp\\mmp.exe');
  assert.ok(!call.opts.shell, 'no shell');
  const script = call.args[4];
  assert.match(script, /ProtectedData\]::Unprotect/);
  assert.ok(!script.includes('"') && !script.includes('\n'), 'no double quote for Windows argument quoting to escape, one line');
  assert.ok(script.length < 8000, 'well inside the Windows command line limit');
  assert.ok(!/\b(Add-Type|New-Object|Get-Item|Split-Path|Get-Acl|Import-Module)\b/.test(script), 'no cmdlet that loads a module (it stopped the run on Windows CI)');
  assert.ok(script.endsWith("'MMP_DONE=1'; exit 0"));
  assert.deepStrictEqual(interpret(parse(r.stdout), r), { run: 'ok', exit: 0, ms: r.ms, complete: true, last_step: null, ps_language: 'FullLanguage', integrity: 'standard', session_id: 0, dpapi_load: 'ok',
    dpapi_current_user: 'ok', dpapi_local_machine: 'ok', users_can_write_exe: false, users_can_write_dir: true });

  // only our own lines are read: a line with a path or a long value is ignored
  const t = parse('MMP_LANG=FullLanguage\nWARNING C:\\Users\\x\\profile\nMMP_DPAPI_CurrentUser=C:\\x\nMMP_SESSION=' + '9'.repeat(50) + '\nMMP_DONE=1\n');
  assert.deepStrictEqual(t, { LANG: 'FullLanguage', DONE: '1' });
  // Constrained Language: DPAPI lines fail in PowerShell itself
  const clm = await runPowerShell({ env, spawnFn: fakeSpawn({ stdout: 'MMP_LANG=ConstrainedLanguage\nMMP_ADMIN=error\nMMP_DPAPI_LOAD=fail\nMMP_DPAPI_CurrentUser=fail_80131500\nMMP_DPAPI_LocalMachine=fail_80131500\nMMP_ACL_EXE=error\nMMP_ACL_DIR=error\nMMP_DONE=1\n' }) });
  const ci = interpret(parse(clm.stdout), clm);
  assert.deepStrictEqual([ci.ps_language, ci.integrity, ci.dpapi_current_user, ci.users_can_write_exe], ['ConstrainedLanguage', 'unknown', 'fail_80131500', null]);
  // blocked, killed, hung, flooding
  const blocked = await runPowerShell({ env, spawnFn: fakeSpawn({ throwCode: 'EACCES' }) });
  assert.strictEqual(blocked.code, 'spawn_failed');
  assert.strictEqual((await runPowerShell({ env, spawnFn: fakeSpawn({ errorEvent: true }) })).code, 'spawn_failed');
  const killed = await runPowerShell({ env, spawnFn: fakeSpawn({ stdout: 'MMP_LANG=FullLanguage\n', exit: 1 }) });
  assert.deepStrictEqual([killed.code, killed.exit], ['exit_nonzero', 1]);
  const ki = interpret(parse(killed.stdout), killed);
  assert.strictEqual(interpret(parse('MMP_LANG=FullLanguage\nMMP_STEP=2\nMMP_STEP=3\n'), { code: 'timeout' }).last_step, 3, 'where a stopped run was');
  assert.deepStrictEqual([ki.complete, ki.dpapi_current_user], [false, 'exit_nonzero'], 'a run that stopped says so for what it did not reach');
  const hung = await runPowerShell({ env, spawnFn: fakeSpawn({ hang: true }), timeoutMs: 50 });
  assert.strictEqual(hung.code, 'timeout');
  const flood = await runPowerShell({ env, spawnFn: fakeSpawn({ stdout: 'x'.repeat(70 * 1024), exit: 0 }) });
  assert.strictEqual(flood.code, 'output_too_large');
  const wide = await runPowerShell({ env, spawnFn: fakeSpawn({ stdout: '가'.repeat(30000), exit: 0 }) });   // 30 000 characters, 90 000 bytes
  assert.strictEqual(wide.code, 'output_too_large', 'the cap counts bytes');
  // off Windows: nothing is started
  const sp2 = fakeSpawn({ stdout: GOOD });
  const h = await probeHost({ active: true, platform: 'linux', spawnFn: sp2 });
  assert.strictEqual(sp2.calls.length, 0); assert.strictEqual(h.platform, 'not_windows'); assert.ok(!h.ps);
  // passive only (the default): nothing is started on Windows either
  const sp3 = fakeSpawn({ stdout: GOOD });
  const hp = await probeHost({ active: false, platform: 'win32', env: { SESSIONNAME: 'RDP-Tcp#3' }, spawnFn: sp3, readFn: () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, sea: true, execPath: __filename });
  assert.strictEqual(sp3.calls.length, 0);
  assert.deepStrictEqual([hp.session, hp.motw_zone], ['remote', 'none']);
  assert.match(hp.exe_sha256, /^[0-9a-f]{64}$/);
});

test('mark of the web: the zone number only, never the download address', () => {
  const stream = '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://CNRY.example/\r\nHostUrl=https://CNRY.example/mmp.exe\r\n';
  assert.strictEqual(zoneOf('x', () => stream), 3);
  assert.strictEqual(zoneOf('x', () => '[ZoneTransfer]\r\nHostUrl=x\r\n'), 'unknown');
  assert.strictEqual(zoneOf('x', () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }), 'none');
  assert.strictEqual(zoneOf('x', () => { throw Object.assign(new Error(), { code: 'EPERM' }); }), 'unknown');
});

test('timing window: 60 minutes or 2 000 entries, percentiles of what is in it', () => {
  let t = 0; const p = createPerf({ now: () => t });
  for (let i = 1; i <= 100; i++) p.add({ lock_ms: i / 10, tx_ms: i });
  p.add({ lock_ms: 1, tx_ms: null, failed: 1205, gave_up: false }); p.add({ lock_ms: null, tx_ms: null, failed: 'ETIMEOUT', gave_up: true });
  const s = p.summary();
  assert.deepStrictEqual([s.n, s.tx_ms.p50, s.tx_ms.p95, s.tx_ms.max, s.lock_ms.max, s.failed, s.gave_up], [100, 50, 95, 100, 10, { 1205: 1, ETIMEOUT: 1 }, 1]);
  t = 3600e3 + 1; assert.strictEqual(p.summary().n, 0, 'older than an hour: gone');
  for (let i = 0; i < 2500; i++) p.add({ tx_ms: 1 });
  assert.strictEqual(p.summary().n, 2000);
  assert.doesNotThrow(() => createPerf({ now: () => { throw new Error('clock'); } }).add({ tx_ms: 1 }), 'never throws after a commit');
});

test('Express limit by version: 10 GB up to 2022, 50 GB from 2025', () => {
  assert.strictEqual(expressLimitBytes('16.0.4135.4'), 10 * 1024 ** 3);
  assert.strictEqual(expressLimitBytes('17.0.1000.7'), 50 * 1024 ** 3);
  assert.strictEqual(expressLimitBytes(null), 10 * 1024 ** 3);
});

test('share text: new fields keep only known forms; stored reasons only when they are ours', () => {
  const C = 'CNRY9z';
  const d = {
    at_utc: '2026-12-11T00:00:00.000Z', app: { version: '0.1.0', node: 'v24.22.3' }, config: { env: {} },
    host: { checked_utc: '2026-12-11T00:00:00Z', active: true, platform: 'windows', os_tz: `${C}/Zone`, session: `C:\\${C}`, exe_sha256: `C:\\${C}\\mmp.exe`, motw_zone: `${C}.lan`,
      ps: { run: 'ok', complete: true, ps_language: `${C}_x.y`, integrity: 'standard', dpapi_current_user: `\\\\${C}\\share`, dpapi_local_machine: 'ok', session_id: 0 } },
    db: { version: 'Microsoft SQL Server 2022', edition: 'Express Edition', product_version: '16.0.1', now_utc: '2026-12-11T00:00:00.000Z',
      ops: { encrypted: 'TRUE', view_server_state: 0, options: { recovery: `${C}.example`, log_reuse_wait: 'NOTHING', auto_close: false, auto_shrink: false }, files: { data: { files: 1, size_mb: 8, max_mb: 'unlimited', growth: 'mb64' } }, volume_free_pct: 'no_permission', backup: 'no_permission' } },
    settings: { finalize_pending_utc: '2026-12-11T00:00:00.000Z' },
    engine: { perf: { n: 3, tx_ms: { p50: 1, p95: 2, max: 3 }, lock_ms: { p95: 0, max: 0 }, failed: { [`${C}.lan`]: 1, 1205: 2 }, gave_up: 0 } },
    perf_db: { cycle: { n: 10, p50: 100, p95: 200, max: 300 }, late_24h: 0, outbox: { pending: 2, held: 2, oldest_pending_s: null, failed_24h: 0, skipped_24h: 0 } }, finalize: { behind_h: 0, pending_age_h: null },
    maintenance: { finalize: { at_utc: '2026-12-11T00:00:00.000Z', ms: 12, rows: 3, hours: 1 }, purge: null },
    sources: [{ id: 1, type: 'http_check', host: `${C}.lan`, enabled: true, interval_s: 10, timeout_ms: 1000, secrets: [], stats: { runs: 1, fails: 1, last_quality: 'target_fail', last_reason: 'SITEHOST01', last_ms: 1 } }],
    signals: { by_state: { gray: 4, green: 1 }, gray_reasons: { SITEHOST01: 2, OTHERHOST: 1, stale: 1, none: 1 } },
    alerts: { unresolved: 3, by_reason: { 'open:red:SITEHOST01': 1, 'open:red:http_5xx': 1, 'ack:unknown:none': 1, [`${C}:${C}:stale`]: 1 } },
    verdict: [{ level: 'fail', code: 'dpapi_blocked' }, { level: 'info', code: `${C}.x` }],
    events: [{ at: '2026-12-11T00:00:00.000Z', event: 'db_connect_failed', code: 'SITEACCOUNT01', reason: 'SITEHOST01' }, { at: '2026-12-11T00:00:00.000Z', event: 'shutdown_start', reason: 'SIGTERM', code: 'ESOCKET' }],
  };
  d.db.error = undefined;
  const text = shareText(d);
  assert.ok(!text.includes(C), text.split('\n').filter(l => l.includes(C)).join('\n'));
  assert.ok(!/SITEHOST01|OTHERHOST|SITEACCOUNT01/.test(text), 'a code-shaped site name in a stored reason, an event or an error is not repeated');
  assert.match(text, /^event: at=\S+ event=shutdown_start reason=SIGTERM code=ESOCKET$/m);
  assert.match(text, /^verdict\.fail: dpapi_blocked$/m);
  assert.match(text, /^verdict\.info: \?$/m);
  assert.match(text, /^host\.ps\.dpapi_local_machine: ok$/m);
  assert.match(text, /^host\.os_tz: \?$/m);
  assert.match(text, /^db\.ops\.files: \{"data":\{"files":1,"size_mb":8,"max_mb":"unlimited","growth":"mb64"\}\}$/m);
  assert.match(text, /^db\.ops\.backup: no_permission$/m);
  assert.match(text, /^engine\.perf\.failed: \{"1205":2,"\?":1\}$/m);
  assert.match(text, /^signals\.gray_reasons: \{"\?":3,"stale":1,"none":1\}$/m, 'masked reasons add up');
  assert.match(text, /^alerts\.by_reason: \{"open:red:\?":1,"open:red:http_5xx":1,"ack:unknown:none":1,"\?:\?:stale":1\}$/m);
  assert.match(text, /^outbox\.held: 2$/m);
  assert.match(text, /last=target_fail\/\? /);
  assert.match(text, /^settings: finalize_pending_utc=2026-12-11T00:00:00.000Z$/m);
  assert.match(shareText({ ...d, db: { error: `C:\\${C}` } }), /^db\.error: \?$/m);
  assert.match(shareText({ ...d, db: { error: 'SITEACCOUNT01', number: 18456 } }), /^db\.error: \? \(18456\)$/m);
  assert.match(shareText({ ...d, db: { error: 'ELOGIN' } }), /^db\.error: ELOGIN$/m);
  // a failure-map row edited in the database is not trusted: the bundled migrations say what the map's codes are
  assert.match(shareText({ ...d, signals: { by_state: {}, gray_reasons: { http_5xx: 1 } } }), /"http_5xx":1/);
});

test('every reason code our code writes is in the allowlist (reasons.js) or the failure map', () => {
  const dir = path.join(__dirname, '../src/server');
  const files = [...fs.readdirSync(dir).map(f => path.join(dir, f)), ...fs.readdirSync(path.join(dir, 'collectors')).map(f => path.join(dir, 'collectors', f))].filter(f => f.endsWith('.js'));
  const migr = fs.readFileSync(path.join(__dirname, '../db/migrations/001_init.sql'), 'utf8');
  const map = new Set([...migr.matchAll(/\('[a-z_]+', '([a-z0-9_]+)', '(?:target|collector)', [01]\b/g)].map(m => m[1]));
  assert.ok(map.size > 10, 'failure map rows read');
  const found = new Set();
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    for (const m of t.matchAll(/(?:reason_code|last_reason_code)\s*:\s*'([a-z0-9_]+)'/g)) found.add(m[1]);
    for (const m of t.matchAll(/forceGray\([^,]+,\s*'[a-z]+',\s*'([a-z0-9_]+)'/g)) found.add(m[1]);
    for (const m of t.matchAll(/\? '([a-z_]+_disabled)'/g)) found.add(m[1]);
  }
  assert.ok(found.size >= 10, `found ${[...found]}`);
  const missing = [...found].filter(r => !REASONS.has(r) && !map.has(r));
  assert.deepStrictEqual(missing, []);
  assert.deepStrictEqual([...map].filter(r => !isReason(r)), [], 'the bundled map is read');
  // literal codes and reasons in log events and thrown errors are kept by the share text's event filter
  const ev = new Set();
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    for (const m of t.matchAll(/log\(\{ event: [^)]*?\b(?:code|reason): '([A-Za-z0-9_]+)'/g)) ev.add(m[1]);
    for (const m of t.matchAll(/new Error\([^)]*\), \{ code: '([A-Za-z0-9_]+)'/g)) ev.add(m[1]);
    for (const m of t.matchAll(/onStop\('([a-z_]+)'\)/g)) ev.add(m[1]);
  }
  assert.deepStrictEqual([...ev].filter(x => !isEventCode(x)), []);
});

test('database facts under the runtime login; the host check route', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('diag2');
  const rt = await runtimeLogin('diag2', 'mmp_t_diag2');
  const rp = await rt.pool();
  let release; const gate = new Promise(r => { release = r; });
  const calls = []; let answered = 0; let probeDone = 0;
  const fakeProbe = async opts => {
    // the audit row is there before anything is started; a check never starts while the previous answer is still built
    calls.push({ opts, answeredBefore: answered, audited: (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'host_check'")).recordset[0].n });
    await gate; probeDone++;
    return { checked_utc: new Date().toISOString(), active: true, platform: 'windows', os_tz: 'Asia/Seoul', session: 'none', exe_sha256: null, motw_zone: 'none',
      ps: { run: 'ok', exit: 0, ms: 5, complete: true, ps_language: 'FullLanguage', integrity: 'standard', session_id: 0, dpapi_load: 'ok', dpapi_current_user: 'fail_80090345', dpapi_local_machine: 'ok', users_can_write_exe: false, users_can_write_dir: false } };
  };
  const app = await startApp(pool, { diag: { probeHost: fakeProbe } });
  try {
    await pool.request().query(`INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES
        (DATEADD(minute, -1, SYSUTCDATETIME()), 100, 0, 0, 0, SYSUTCDATETIME(), 0), (DATEADD(minute, -2, SYSUTCDATETIME()), 200, 0, 0, 0, SYSUTCDATETIME(), 0),
        (DATEADD(minute, -3, SYSUTCDATETIME()), 300, 0, 0, 0, SYSUTCDATETIME(), 0), (DATEADD(hour, -25, SYSUTCDATETIME()), 99999, 0, 0, 0, SYSUTCDATETIME(), 0);
      INSERT late_samples (signal_id, observed_utc, generation, config_version, value, quality) VALUES (1, DATEADD(day, -3, SYSUTCDATETIME()), 1, 1, 1, 0);
      INSERT late_samples (signal_id, observed_utc, received_utc, generation, config_version, value, quality) VALUES (1, DATEADD(day, -3, SYSUTCDATETIME()), DATEADD(hour, -30, SYSUTCDATETIME()), 1, 1, 1, 0);
      UPDATE setting SET value = CONVERT(nvarchar(40), DATEADD(hour, -25, SYSUTCDATETIME()), 127), updated_utc = DATEADD(minute, -90, SYSUTCDATETIME()) WHERE [key] = 'finalize_pending_utc';`);
    // least privilege: no server state, no msdb history — answered as results, the rest still read
    const d = await collect({ pool: rp });
    assert.ok(!d.db.error, JSON.stringify(d.db));
    assert.strictEqual(d.db.ops.view_server_state, 0);
    assert.ok(['no_permission', 'TRUE', 'FALSE'].includes(d.db.ops.encrypted), `encrypted: ${JSON.stringify(d.db.ops.encrypted)}`);
    assert.ok(d.db.ops.backup === 'no_permission' || (d.db.ops.backup && d.db.ops.backup.full === 'none'), `backup: ${JSON.stringify(d.db.ops.backup)}`);
    assert.strictEqual(d.db.ops.volume_free_pct, 'no_permission');
    assert.match(d.db.ops.files.data.growth, /^(none|pct\d+|mb\d+|mixed)$/);
    assert.ok(d.db.ops.options && typeof d.db.ops.options.auto_close === 'boolean');
    assert.deepStrictEqual(d.perf_db.cycle, { n: 3, p50: 200, p95: 290, max: 300 }, 'the last 24 hours only');
    assert.strictEqual(d.perf_db.late_24h, 1);
    assert.ok(codes(d.verdict).includes('no_view_server_state'));
    assert.ok(codes(d.verdict).includes('finalize_stuck') && d.finalize.pending_age_h >= 1.4 && d.finalize.pending_age_h < 2, `pending since its write, not since its hour: ${JSON.stringify(d.finalize)}`);
    assert.ok(!codes(d.verdict, 'fail').length, JSON.stringify(d.verdict));
    // the server login sees more (and SQL Server in a container is not Express here, or it is: either way a number or null)
    const ds = await collect({ pool });
    assert.strictEqual(ds.db.ops.view_server_state, 1);
    assert.ok(['TRUE', 'FALSE'].includes(ds.db.ops.encrypted));
    assert.ok(typeof ds.db.ops.volume_free_pct === 'number');

    const c = await client(app.base);
    // timings after a cycle that wrote something
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 't' });
    await c.post('/api/v1/admin/signals', { name: 's', category_id: cats.app, target_id: tg.id, metric: 'm' });
    await app.engine.runCycle({ force: true });
    const full = await c.get('/api/v1/admin/diagnostics');
    assert.ok(full.engine.perf.n >= 1 && full.engine.perf.tx_ms.max >= full.engine.perf.tx_ms.p50, JSON.stringify(full.engine.perf));
    assert.ok(full.host && full.host.active === false, 'the screen shows the passive host facts until a check is run');

    // no JSON body: refused before the audit and before anything starts
    const cookie = c.raw && (await (async () => { const r = await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin', password: require('./helpers').ADMIN_PW }) }); return r.headers.get('set-cookie').split(';')[0]; })());
    const form = await fetch(`${app.base}/api/v1/admin/diagnostics/host-check`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1', signal: AbortSignal.timeout(5000) });
    assert.strictEqual(form.status, 415);
    const empty = await fetch(`${app.base}/api/v1/admin/diagnostics/host-check`, { method: 'POST', headers: { cookie }, signal: AbortSignal.timeout(5000) });   // without the check this would start the (held) probe
    assert.strictEqual(empty.status, 415);
    assert.strictEqual(calls.length, 0);
    // one at a time
    const first = c.post('/api/v1/admin/diagnostics/host-check', {});
    while (!calls.length) await new Promise(r => setTimeout(r, 20));
    const second = await c.post('/api/v1/admin/diagnostics/host-check', {}).catch(e => e);
    assert.strictEqual(second.status, 429);
    release();
    while (!probeDone) await new Promise(r => setImmediate(r));
    // the probe is done, the answer (diagnostics) is still being read: a second check waits its turn
    const third = c.post('/api/v1/admin/diagnostics/host-check', {}).catch(e => e);
    const r = await first; answered++;
    const t3 = await third;
    assert.ok(t3.status === 429 || calls.length === 2, `third: ${t3.status}`);
    for (const x of calls.slice(1)) assert.strictEqual(x.answeredBefore, 1, 'a check started before the previous answer was sent');
    if (calls.length === 2) calls.pop();
    assert.strictEqual(calls.length, 1); assert.strictEqual(calls[0].audited, 1, 'audited before the check started');
    assert.strictEqual(calls[0].opts.active, true);
    assert.ok(codes(r.verdict).includes('dpapi_partial'), JSON.stringify(r.verdict));
    // the result stays for the screen; the share text carries it
    const again = await c.get('/api/v1/admin/diagnostics');
    assert.strictEqual(again.host.ps.dpapi_current_user, 'fail_80090345');
    const share = await (await fetch(`${app.base}/api/v1/admin/diagnostics/share`, { headers: { cookie } })).text();
    assert.match(share, /^verdict\.warn: .*dpapi_partial/m);
    assert.match(share, /^host\.ps\.dpapi_current_user: fail_80090345$/m);
    // viewers cannot run it
    await pool.request().input('h', sql.NVarChar(256), await require('../src/server/auth').hashPassword('viewer-pass-123')).query("INSERT app_user (login, pw_hash, role) VALUES ('v', @h, 'viewer')");
    const v = await client(app.base, 'v', 'viewer-pass-123');
    assert.strictEqual((await v.post('/api/v1/admin/diagnostics/host-check', {}).catch(e => e)).status, 403);
  } finally { release(); await app.close(); await rp.close(); await pool.close(); }
});
