'use strict';
// D1 diagnostics: the full view, the share text (no site name, address, account, path or secret — checked with canary
// strings planted where site data lives), one source collected now without saving, collection statistics, the recent
// events of the real logger, and `ems --diagnose` on a reachable and an unreachable database.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { sql, skipNoDb, freshDb, startApp, client, catIds, runtimeLogin, spawnEms, ADMIN_PW } = require('./helpers');
const { ensureBuilt, ROOT } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

const CANARY = 'CNRY7q';
const secretsOf = env => Object.entries(env).filter(([k, v]) => /PASSWORD|SECRET|_PW$/.test(k) && v && v.length >= 6).map(([, v]) => v);
const counts = async pool => (await pool.request().query('SELECT (SELECT COUNT(*) FROM sample_raw) AS raw, (SELECT COUNT(*) FROM state_transition) AS tr, (SELECT COUNT(*) FROM alert) AS al, (SELECT COUNT(*) FROM signal_state) AS st')).recordset[0];

test('Diagnostics: full view, share text without site data, one source collected without saving', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('diag');
  const app = await startApp(pool, { graceMs: 200 });
  const up = createFakeTarget(); const upPort = await up.listen();
  const down = createFakeTarget(); down.setMode('down500'); const downPort = await down.listen();
  const hang = createFakeTarget(); hang.setMode('hang'); const hangPort = await hang.listen();
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const mk = async (name, port, extra = {}) => {
      const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: `${CANARY}-src-${name}`, interval_s: 1, timeout_ms: 3000,
        config_json: { url: `http://127.0.0.1:${port}/health?tenant=${CANARY}-q`, ...extra } });
      const tg = await c.post('/api/v1/admin/targets', { name: `${CANARY}-tgt-${name}` });
      await c.post('/api/v1/admin/signals', { name: `${CANARY}-sig-${name}`, category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id, hold_reason: name === 'up' ? `${CANARY} hold` : null });
      return src;
    };
    const sUp = await mk('up', upPort); const sDown = await mk('down', downPort); const sHang = await mk('hang', hangPort);
    const sPost = await mk('post', upPort, { method: 'POST' });
    await app.engine.runCycle({ force: true });
    // site data where a share text could pick it up: a site table in the same database (the sa login here is "too
    // powerful" on it, so it shows in the permission findings), a setting someone typed
    await pool.request().query(`CREATE TABLE dbo.${CANARY}_orders (id int, ${CANARY}_col int); UPDATE setting SET value = N'${CANARY} plant' WHERE [key] = 'display_tz'`);

    const d = await c.get('/api/v1/admin/diagnostics');
    assert.ok(d.app.version && d.db.version && d.db.rtt_ms >= 0 && Number.isFinite(d.db.clock_skew_ms));
    assert.deepStrictEqual(d.db.schema.problems, []);
    const st = id => d.sources.find(x => x.id === id).stats;
    assert.deepStrictEqual([st(sDown.id).runs, st(sDown.id).fails, st(sDown.id).last_reason], [1, 1, 'http_5xx'], 'counted once per source run');
    assert.strictEqual(d.sources.find(x => x.id === sUp.id).host, '127.0.0.1', 'the full view (site screen) shows the address');

    const text = await (await fetch(`${app.base}/api/v1/admin/diagnostics/share`, { headers: { cookie: await cookieOf(app.base) } })).text();
    for (const bad of [CANARY, '127.0.0.1', 'ems_t_diag', ...secretsOf(process.env), ADMIN_PW]) assert.ok(!text.includes(bad), `share text must not contain ${bad === CANARY ? 'site names' : 'a secret or address'}`);
    assert.match(text, new RegExp(`source#${sDown.id}: http_check host#1 .* fails=1 last=target_fail/http_5xx`));
    assert.match(text, /^db\.version: /m);
    assert.match(text, /table#1(\.col)?:/, 'a site table is counted, not named');
    assert.match(text, /display_tz=\? /, 'a typed value that is not a code becomes ?');

    // viewer: no diagnostics
    await c.post('/api/v1/admin/users', { login: 'v1', role: 'viewer', password: 'viewer-pass-1234' });
    const v = await client(app.base, 'v1', 'viewer-pass-1234');
    await assert.rejects(v.get('/api/v1/admin/diagnostics'), e => e.status === 403);
    await assert.rejects(v.post(`/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, {}), e => e.status === 403);

    // one source now: the result, nothing saved
    const before = await counts(pool);
    const ok = await c.post(`/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, {});
    assert.deepStrictEqual(ok.samples.find(x => x.metric === 'up'), { metric: 'up', quality: 'ok', reason_code: null, value: 1 });
    assert.strictEqual(ok.samples.find(x => x.metric === 'status').value, 200);
    const bad = await c.post(`/api/v1/admin/diagnostics/sources/${sDown.id}/probe`, {});
    assert.strictEqual(bad.samples[0].reason_code, 'http_5xx');
    assert.deepStrictEqual(await counts(pool), before, 'no sample, state, transition or alert written');
    // one at a time: a second test while one hangs is refused
    const first = c.post(`/api/v1/admin/diagnostics/sources/${sHang.id}/probe`, {});
    await new Promise(r => setTimeout(r, 200));
    await assert.rejects(c.post(`/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, {}), e => e.status === 429);
    const hung = await first;
    assert.ok(hung.samples[0].quality !== 'ok' && hung.ms >= 2500, `ended by the source's deadline (${hung.ms} ms)`);
    // while a source is being tested the engine leaves it for the next cycle (one call per source; no overrun sample)
    const again = c.post(`/api/v1/admin/diagnostics/sources/${sHang.id}/probe`, {});
    await new Promise(r => setTimeout(r, 200));
    const runsBefore = app.engine.sourceStats.get(sHang.id).runs;
    await app.engine.runCycle({ force: true });
    assert.strictEqual(app.engine.sourceStats.get(sHang.id).runs, runsBefore, 'not collected while tested');
    assert.strictEqual(app.engine.sourceStats.get(sHang.id).overrun_skips, 0);
    await again;
    // a POST source is sent only when asked twice
    await assert.rejects(c.post(`/api/v1/admin/diagnostics/sources/${sPost.id}/probe`, {}), e => e.status === 409 && e.body.error === 'confirm_required');
    const posted = await c.post(`/api/v1/admin/diagnostics/sources/${sPost.id}/probe`, { confirm: true });
    assert.ok(posted.samples.length >= 1);
    const audits = (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'probe'")).recordset[0].n;
    assert.strictEqual(audits, 5, 'every test that ran is audited, the refused ones are not');
    // a stop does not wait for a test of a source that never answers
    const slow = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'slow', interval_s: 60, timeout_ms: 60000, config_json: { url: `http://127.0.0.1:${hangPort}/health` } });
    const t0 = Date.now(); const pending = c.post(`/api/v1/admin/diagnostics/sources/${slow.id}/probe`, {});
    await new Promise(r => setTimeout(r, 300));
    await app.engine.stop();
    await pending;
    assert.ok(Date.now() - t0 < 5000, `the test ended with the stop (${Date.now() - t0} ms)`);
  } finally { await app.close(); await pool.close(); await up.close(); await down.close(); await hang.close(); }

  async function cookieOf(base) {
    const r = await fetch(`${base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) });
    return r.headers.get('set-cookie').split(';')[0];
  }
});

test('Log tail: a log of one line is read whole; a cut first line is dropped', () => {
  const { logTail } = require('../src/server/diagnostics');
  const dir = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'ems-tail-'));
  const f = path.join(dir, 'ems.log');
  require('node:fs').writeFileSync(f, JSON.stringify({ at: 'x', event: 'admin_missing' }) + '\n');
  assert.deepStrictEqual(logTail(f).map(e => e.event), ['admin_missing']);
  require('node:fs').writeFileSync(f, 'x'.repeat(200 * 1024) + '\n' + JSON.stringify({ event: 'last' }) + '\n');
  assert.deepStrictEqual(logTail(f).map(e => e.event), ['last']);
});

test('Diagnostics of the real process: build stamp and recent events; `ems --diagnose` with and without a database', { skip: skipNoDb, timeout: 120e3 }, async () => {
  ensureBuilt();
  const sa = await freshDb('diag_rt');
  const rt = await runtimeLogin('diag_rt', 'ems_t_diag_rt');
  const p = spawnEms({ ...rt.env, EMS_PORT: '0' });
  try {
    const ready = await p.wait('ready', 30000);
    assert.ok(ready.version && ready.commit && ready.commit !== 'dev', 'the built server carries its build stamp');
    const c = await client(`http://127.0.0.1:${ready.port}`);
    const d = await c.get('/api/v1/admin/diagnostics');
    assert.strictEqual(d.app.commit, ready.commit);
    assert.ok(d.events.some(e => e.event === 'ready'), 'recent events come from the real logger');
    assert.deepStrictEqual(d.db.powers, [], 'the start checks again: nothing too powerful');
    assert.strictEqual(d.engine.lock.state, 'held');
  } finally { p.child.kill('SIGTERM'); await p.exited; }

  const run = env => new Promise(res => execFile(process.execPath, [path.join(ROOT, 'dist/server.cjs'), '--diagnose'], { env: { PATH: process.env.PATH, EMS_LOG_DIR: path.join(p.dir, 'logs'), EMS_RUN_DIR: path.join(p.dir, 'run'), ...env }, timeout: 60000 },
    (err, stdout) => res({ code: err ? err.code : 0, out: stdout })));
  const good = await run(rt.env);
  assert.strictEqual(good.code, 0);
  assert.match(good.out, /^app\.commit: /m); assert.match(good.out, /^db\.schema: .*"problems":\[\]/m);
  assert.match(good.out, /^engine\.lock: \{"platform_running":false,"migration_running":false,"heartbeat_recent":false\}/m, 'a clean stop: nothing running');
  assert.match(good.out, /^event: .*event=shutdown_complete/m, 'the last run\'s events, from its log file');
  for (const bad of ['ems_t_diag_rt', rt.login, ...secretsOf(rt.env)]) assert.ok(!good.out.includes(bad), 'no database name, login or password');
  // no active administrator (a start would be refused, exit 4): shown
  await sa.request().query("UPDATE app_user SET disabled = 1 WHERE login = 'admin'");
  assert.match((await run(rt.env)).out, /^db\.admins_active: 0$/m);
  await sa.request().query("UPDATE app_user SET disabled = 0 WHERE login = 'admin'");
  const none = await run({ ...rt.env, EMS_DB_PORT: '9' });
  assert.strictEqual(none.code, 0, 'prints even when the database cannot be reached');
  assert.match(none.out, /^db\.error: /m);
  assert.deepStrictEqual(require('node:fs').readdirSync(path.join(p.dir, 'run')), [], 'no run file: --diagnose does not start a platform');
  await sa.close();
});
