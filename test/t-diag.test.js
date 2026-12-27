'use strict';
// D1 diagnostics: the full view, the share text (no site name, address, account, path or secret — checked with canary
// strings planted where site data lives), one source collected now without saving, collection statistics, the recent
// events of the real logger, and `mmp --diagnose` on a reachable and an unreachable database.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { sql, skipNoDb, freshDb, startApp, client, catIds, runtimeLogin, spawnMmp, ADMIN_PW } = require('./helpers');
const { ensureBuilt, ROOT } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

const CANARY = 'CNRY7q';
const secretsOf = env => Object.entries(env).filter(([k, v]) => /PASSWORD|SECRET|_PW$/.test(k) && v && v.length >= 6).map(([, v]) => v);
// rows and their contents: an UPDATE of an existing state or alert row counts too
const counts = async pool => (await pool.request().query(`SELECT (SELECT COUNT(*) FROM sample_raw) AS raw, (SELECT COUNT(*) FROM state_transition) AS tr, (SELECT COUNT(*) FROM alert) AS al,
  (SELECT COUNT(*) FROM signal_state) AS st, (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(*)) FROM signal_state) AS st_sum, (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(*)) FROM alert) AS al_sum`)).recordset[0];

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
      const sig = await c.post('/api/v1/admin/signals', { name: `${CANARY}-sig-${name}`, category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id, hold_reason: name === 'up' ? `${CANARY} hold` : null });
      if (name === 'up') sigUp = sig;
      return src;
    };
    let sigUp = null; const sUp = await mk('up', upPort); const sDown = await mk('down', downPort); const sHang = await mk('hang', hangPort);
    await assert.rejects(mk('refused', upPort, { method: 'POST' }), e => e.status === 400 && /GET or HEAD/.test(e.body.errors[0]));
    await assert.rejects(mk('refused', upPort, { body: '{}' }), e => e.status === 400 && /body is not allowed/.test(e.body.errors[0]));
    // a source saved while POST was still accepted
    const sPost = await mk('post', upPort);
    await pool.request().input('id', sPost.id).query("UPDATE source SET config_json = JSON_MODIFY(JSON_MODIFY(config_json, '$.method', 'POST'), '$.body', '{}') WHERE id = @id");
    const postSignal = (await pool.request().input('id', sPost.id).query('SELECT id FROM signal WHERE source_id = @id')).recordset[0].id;
    await app.engine.runCycle({ force: true });
    // site data where a share text could pick it up: site tables in the same database (the sa login here is "too
    // powerful" on them, so they show in the permission findings) — one with ":" in its name — a site column added to
    // one of our tables, a setting someone typed in the form of a URL, a reason code written into the database by hand
    await pool.request().query(`CREATE TABLE dbo.${CANARY}_orders (id int, ${CANARY}_col int); CREATE TABLE dbo.[x:${CANARY}:y] (id int);
      ALTER TABLE dbo.heartbeat ADD ${CANARY}_note int NULL; UPDATE setting SET value = N'http://${CANARY}.example/a' WHERE [key] = 'display_tz';
      UPDATE signal_state SET state = 'gray', gray_kind = 'unknown', last_reason_code = '${CANARY}.lan' WHERE signal_id = ${sigUp.id}`);

    const d = await c.get('/api/v1/admin/diagnostics');
    assert.ok(d.app.version && d.db.version && d.db.rtt_ms >= 0 && Number.isFinite(d.db.clock_skew_ms));
    assert.deepStrictEqual(d.db.schema.problems, []);
    const st = id => d.sources.find(x => x.id === id).stats;
    assert.deepStrictEqual([st(sDown.id).runs, st(sDown.id).fails, st(sDown.id).last_reason], [1, 1, 'http_5xx'], 'counted once per source run');
    assert.strictEqual(d.sources.find(x => x.id === sUp.id).host, '127.0.0.1', 'the full view (site screen) shows the address');

    const text = await (await fetch(`${app.base}/api/v1/admin/diagnostics/share`, { headers: { cookie: await cookieOf(app.base) } })).text();
    for (const bad of [CANARY, '127.0.0.1', 'mmp_t_diag', ...secretsOf(process.env), ADMIN_PW]) assert.ok(!text.includes(bad), `share text must not contain ${bad === CANARY ? 'site names' : 'a secret or address'}`);
    assert.match(text, new RegExp(`source#${sDown.id}: http_check host#1 .* fails=1 last=target_fail/http_5xx`));
    assert.match(text, /^db\.version: /m);
    assert.match(text, /table#1(\.col)?:/, 'a site table is counted, not named');
    assert.match(text, /display_tz=\? /, 'a typed value that is not a time zone becomes ?');
    assert.match(text, /^signals\.gray_reasons: .*"\?":1/m, 'a hand-written reason code that is not a code becomes ?');
    assert.match(text, /heartbeat\.col:UPDATE/, 'a site column on our table is not named');
    assert.ok(!/table#\d+:[a-z]/.test(text), 'nothing of a site table name is left after its number');

    // viewer: no diagnostics
    await c.post('/api/v1/admin/users', { login: 'v1', role: 'viewer', password: 'viewer-pass-1234' });
    const v = await client(app.base, 'v1', 'viewer-pass-1234');
    await assert.rejects(v.get('/api/v1/admin/diagnostics'), e => e.status === 403);
    await assert.rejects(v.post(`/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, {}), e => e.status === 403);

    // one source now: the result, nothing saved
    const before = await counts(pool);
    const ok = await c.post(`/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, {});
    { const { would, ...up } = ok.samples.find(x => x.metric === 'up'); assert.deepStrictEqual(up, { metric: 'up', instance: '', quality: 'ok', reason_code: null, value: 1 }); assert.ok(Array.isArray(would) && would.every(w => ['green', 'amber', 'red'].includes(w.state)), 'what the value would be, per signal (U3a)'); }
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
    // ... also when the test starts while the cycle is loading its settings (after it has read the configuration)
    const hangRow = (await pool.request().query(`SELECT * FROM source WHERE id = ${sHang.id}`)).recordset[0];
    const realRequest = pool.request.bind(pool); let raced = null;
    pool.request = () => { const r = realRequest(); const q = r.query.bind(r);
      r.query = (text, ...a) => { if (!raced && /FROM setting$/.test(text)) raced = app.engine.probe(hangRow); return q(text, ...a); }; return r; };
    const hitsBefore = hang.hits;
    try { await app.engine.runCycle({ force: true }); } finally { pool.request = realRequest; }
    assert.ok(raced, 'the test started during the cycle');
    await raced; await new Promise(r => setTimeout(r, 300));
    assert.strictEqual(hang.hits - hitsBefore, 1, 'one call to the source: the test\'s, not the cycle\'s too');
    // the source that was saved with POST: nothing is sent, in the cycle or in a test, and its signal says why
    const st4 = (await pool.request().input('id', postSignal).query('SELECT state, gray_kind, last_reason_code FROM signal_state WHERE signal_id = @id')).recordset[0];
    assert.deepStrictEqual(st4, { state: 'gray', gray_kind: 'unknown', last_reason_code: 'http_method_denied' });
    const sent = up.hits;
    const denied = await c.post(`/api/v1/admin/diagnostics/sources/${sPost.id}/probe`, {});
    assert.deepStrictEqual(denied.samples.map(x => [x.metric, x.quality, x.reason_code]), [['*', 'collector_fail', 'http_method_denied']]);
    assert.strictEqual(up.hits, sent, 'the target was not called');
    // it can be switched off as it is, not on again, and a save with GET puts it right
    await assert.rejects(c.put(`/api/v1/admin/sources/${sPost.id}`, { timeout_ms: 3001 }), e => e.status === 400 && /GET or HEAD/.test(e.body.errors[0]));
    assert.strictEqual((await c.put(`/api/v1/admin/sources/${sPost.id}`, { enabled: false })).enabled, false);
    await assert.rejects(c.put(`/api/v1/admin/sources/${sPost.id}`, { enabled: true }), e => e.status === 400);
    await assert.rejects(c.put(`/api/v1/admin/sources/${sPost.id}`, { config_json: { url: `http://127.0.0.1:${upPort}/other`, method: 'POST' } }), e => e.status === 400, 'switched off, but another configuration: checked');
    await c.put(`/api/v1/admin/sources/${sPost.id}`, { enabled: true, config_json: { url: `http://127.0.0.1:${upPort}/health` } });
    { const { would, ...one } = (await c.post(`/api/v1/admin/diagnostics/sources/${sPost.id}/probe`, {})).samples.find(x => x.metric === 'up'); assert.deepStrictEqual(one, { metric: 'up', instance: '', quality: 'ok', reason_code: null, value: 1 }); }
    // a test needs a JSON body: a form or a bodiless request from another page on the same host is refused
    const bare = await fetch(`${app.base}/api/v1/admin/diagnostics/sources/${sUp.id}/probe`, { method: 'POST', headers: { cookie: await cookieOf(app.base) } });
    assert.strictEqual(bare.status, 415);
    const audits = (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'probe'")).recordset[0].n;
    assert.strictEqual(audits, 6, 'every test that ran through the API is audited, the refused ones are not');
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
  const dir = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'mmp-tail-'));
  const f = path.join(dir, 'mmp.log');
  require('node:fs').writeFileSync(f, JSON.stringify({ at: 'x', event: 'admin_missing' }) + '\n');
  assert.deepStrictEqual(logTail(f).map(e => e.event), ['admin_missing']);
  require('node:fs').writeFileSync(f, 'x'.repeat(200 * 1024) + '\n' + JSON.stringify({ event: 'last' }) + '\n');
  assert.deepStrictEqual(logTail(f).map(e => e.event), ['last']);
});

test('Diagnostics of the real process: build stamp and recent events; `mmp --diagnose` with and without a database', { skip: skipNoDb, timeout: 120e3 }, async () => {
  ensureBuilt();
  const sa = await freshDb('diag_rt');
  const rt = await runtimeLogin('diag_rt', 'mmp_t_diag_rt');
  const p = spawnMmp({ ...rt.env, MMP_PORT: '0', MMP_SHUTDOWN_MS: '8000', MMP_SRC_READER_USER: 'reader', MMP_SRC_READER_PASSWORD: 'reader-pass-1' });
  // a SQL server that accepts the connection and never answers: the driver keeps connecting until its own timeout
  const silent = require('node:net').createServer(() => {}); await new Promise(r => silent.listen(0, '127.0.0.1', r));
  let code = null; let t0 = null;
  try {
    const ready = await p.wait('ready', 30000);
    assert.ok(ready.version && ready.commit && ready.commit !== 'dev', 'the built server carries its build stamp');
    const c = await client(`http://127.0.0.1:${ready.port}`);
    const d = await c.get('/api/v1/admin/diagnostics');
    assert.strictEqual(d.app.commit, ready.commit);
    assert.ok(d.events.some(e => e.event === 'ready'), 'recent events come from the real logger');
    assert.deepStrictEqual(d.db.powers, [], 'the start checks again: nothing too powerful');
    assert.strictEqual(d.engine.lock.state, 'held');
    // a stop while a test of that SQL source is connecting: a clean exit 0 soon after, not the shutdown deadline (exit 1)
    const src = await c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'silent-db', timeout_ms: 60000,
      config_json: { server: '127.0.0.1', port: silent.address().port, database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true, query: 'SELECT 1 AS v' } });
    c.post(`/api/v1/admin/diagnostics/sources/${src.id}/probe`, {}).catch(() => {});
    await new Promise(r => setTimeout(r, 700));
    t0 = Date.now(); p.child.kill('SIGTERM'); code = await p.exited;
  } finally { if (code == null) { p.child.kill('SIGTERM'); await p.exited; } silent.close(); }
  assert.strictEqual(code, 0, `exit ${code}: ${JSON.stringify(p.events.slice(-5))}`);
  assert.ok(Date.now() - t0 < 6000, `exited ${Date.now() - t0} ms after the stop`);
  assert.ok(!p.events.some(e => e.event === 'shutdown_timeout'));

  const run = env => new Promise(res => execFile(process.execPath, [path.join(ROOT, 'dist/server.cjs'), '--diagnose'], { env: { PATH: process.env.PATH, MMP_LOG_DIR: path.join(p.dir, 'logs'), MMP_RUN_DIR: path.join(p.dir, 'run'), ...env }, timeout: 60000 },
    (err, stdout) => res({ code: err ? err.code : 0, out: stdout })));
  const good = await run(rt.env);
  assert.strictEqual(good.code, 0);
  assert.match(good.out, /^app\.commit: /m); assert.match(good.out, /^db\.schema: .*"problems":\[\]/m);
  assert.match(good.out, /^engine\.lock: \{"platform_running":false,"migration_running":false,"heartbeat_recent":false\}/m, 'a clean stop: nothing running');
  assert.match(good.out, /^event: .*event=shutdown_complete/m, 'the last run\'s events, from its log file');
  for (const bad of ['mmp_t_diag_rt', rt.login, ...secretsOf(rt.env)]) assert.ok(!good.out.includes(bad), 'no database name, login or password');
  // no active administrator (a start would be refused, exit 4): shown
  await sa.request().query("UPDATE app_user SET disabled = 1 WHERE login = 'admin'");
  assert.match((await run(rt.env)).out, /^db\.admins_active: 0$/m);
  await sa.request().query("UPDATE app_user SET disabled = 0 WHERE login = 'admin'");
  // a log line nested very deep (anything can be in a log file): still printed, still exit 0
  const logFile = path.join(p.dir, 'logs', 'mmp.log');
  require('node:fs').appendFileSync(logFile, `{"event":"deep","code":${'{"a":'.repeat(20000)}1${'}'.repeat(20000)}}\n`);
  const deep = await run(rt.env);
  assert.strictEqual(deep.code, 0); assert.match(deep.out, /^event: event=deep code=/m);
  // --diagnose writes nothing: a missing log folder is reported, not made
  const noDir = path.join(p.dir, 'no-logs');
  assert.match((await run({ ...rt.env, MMP_LOG_DIR: noDir })).out, /^config\.log_dir_state: exists=false/m);
  assert.ok(!require('node:fs').existsSync(noDir), 'no log folder made by --diagnose');
  const none = await run({ ...rt.env, MMP_DB_PORT: '9' });
  assert.strictEqual(none.code, 0, 'prints even when the database cannot be reached');
  assert.match(none.out, /^db\.error: /m);
  assert.deepStrictEqual(require('node:fs').readdirSync(path.join(p.dir, 'run')), [], 'no run file: --diagnose does not start a platform');
  await sa.close();
});
