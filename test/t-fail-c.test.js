'use strict';
// T-FAIL-C: collector failures (bad credentials, missing credential env, SQL syntax, row cap, body parse, size cap,
// HTTP auth, adapter exception, no source) -> collector_fail, unknown Gray with the reason code, never Red.
// Unknown Gray older than gray_escalate_s -> an alert of the signal's own, of the kind 'unknown'; the platform stays Green. No secret value in logs / DB / API.
// Classification is data: a source override or a failure_class_map edit turns the same DB outage Gray (no code change).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, transitionsOf, ensureReader, readerPassword, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');
const { register } = require('../src/server/collectors');

const closedPort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('T-FAIL-C: collector failures go unknown Gray, each signal says so itself, no secret leaks', { skip: skipNoDb }, async () => {
  const pool = await freshDb('failc');
  const BAD = 'wrong-reader-pw-Zq81x';
  const env = { ...(await ensureReader('failc')), MMP_SRC_BAD_PASSWORD: BAD };
  register({ type: 'boom_test', validate: () => [], readOnly: () => null, denied: 'http_method_denied', collect: async () => { throw new Error('adapter blew up'); } });
  const fakes = { badjson: createFakeTarget(), big: createFakeTarget(), auth: createFakeTarget() };
  const ports = {};
  for (const [k, f] of Object.entries(fakes)) { ports[k] = await f.listen(); f.setMode(k); }
  const deadDb = await closedPort();
  const app = await startApp(pool, { env });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const db = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };
    const sources = {
      sql_login_fail: { source_type: 'sql_scan', config_json: { ...db, password_env: 'MMP_SRC_BAD_PASSWORD', query: 'SELECT CAST(1 AS float) AS v', values: { v: 'v' } } },
      secret_env_missing: { source_type: 'sql_scan', config_json: { ...db, password_env: 'MMP_SRC_NOT_SET_ANYWHERE', query: 'SELECT CAST(1 AS float) AS v', values: { v: 'v' } } },
      sql_syntax: { source_type: 'sql_scan', config_json: { ...db, query: 'SELECT CAST(1 AS float) AS v FROM WHERE', values: { v: 'v' } } },
      sql_row_limit: { source_type: 'sql_scan', max_rows: 5, config_json: { ...db, query: 'SELECT CAST(object_id AS float) AS v FROM sys.all_objects', values: { v: 'v' } } },
      http_body_parse: { source_type: 'http_check', config_json: { url: `http://127.0.0.1:${ports.badjson}/health`, conditions: [{ field: 'body.status', op: '==', value: 'UP' }] } },
      http_too_large: { source_type: 'http_check', max_bytes: 4096, config_json: { url: `http://127.0.0.1:${ports.big}/health` } },
      http_auth: { source_type: 'http_check', config_json: { url: `http://127.0.0.1:${ports.auth}/health` } },
      plat_adapter_error: { source_type: 'boom_test', config_json: {} },
    };
    const sigs = {};
    for (const [reason, s] of Object.entries(sources)) {
      const src = await c.post('/api/v1/admin/sources', { name: `src-${reason}`, timeout_ms: 3000, ...s });
      const t = await c.post('/api/v1/admin/targets', { name: `t-${reason}` });
      const metric = s.source_type === 'http_check' ? 'up' : s.source_type === 'sql_scan' ? 'v' : 'x';
      sigs[reason] = await c.post('/api/v1/admin/signals', { name: `sig ${reason}`, category_id: cats.app, target_id: t.id, metric, source_id: src.id });
    }
    const tn = await c.post('/api/v1/admin/targets', { name: 't-not-collectable' });
    sigs.not_collectable = await c.post('/api/v1/admin/signals', { name: 'sig without source', category_id: cats.os, target_id: tn.id, metric: 'cpu_pct' });
    // DB outage seen by two DB-category signals: one source overrides sql_conn_fail to collector
    const dbOut = {};
    for (const k of ['plain', 'override']) {
      const src = await c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: `db-down-${k}`, timeout_ms: 2000, failure_overrides_json: k === 'override' ? { sql_conn_fail: 'collector' } : null,
        config_json: { ...db, port: deadDb, query: 'SELECT CAST(0 AS float) AS v', values: { v: 'v' } } });
      const t = await c.post('/api/v1/admin/targets', { name: `t-db-${k}` });
      dbOut[k] = await c.post('/api/v1/admin/signals', { name: `db down ${k}`, category_id: cats.db, target_id: t.id, metric: 'v', source_id: src.id });
    }
    for (const s of [...Object.values(sigs), ...Object.values(dbOut)]) await c.post('/api/v1/admin/policies', { signal_id: s.id, red_on: 100, enter_n: 1, exit_n: 1, gray_escalate_s: 1 });
    // a source override that is not allowed is refused
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'bad-override', failure_overrides_json: { sql_login_fail: 'target' }, config_json: { ...db, query: 'SELECT 1 AS v' } }), e => e.status === 400);

    const cycle = () => app.engine.runCycle({ force: true });
    await cycle();
    for (const [reason, s] of Object.entries(sigs)) {
      const st = await stateOf(pool, s.id);
      assert.deepStrictEqual([st.state, st.gray_kind, st.last_reason_code], ['gray', 'unknown', reason], reason);
      if (reason !== 'not_collectable') assert.strictEqual(st.last_quality, 'collector_fail', reason);
    }
    assert.strictEqual((await stateOf(pool, dbOut.plain.id)).state, 'red', 'DB outage on a DB signal is a target failure');
    assert.deepStrictEqual([(await stateOf(pool, dbOut.override.id)).state, (await stateOf(pool, dbOut.override.id)).last_reason_code], ['gray', 'sql_conn_fail'], 'source override -> Gray');
    const self = app.engine.selfSignalId;
    const said = async () => (await pool.request().query("SELECT signal_id, severity, status, reason_code FROM alert WHERE severity = 'unknown' ORDER BY signal_id")).recordset;
    assert.deepStrictEqual([(await stateOf(pool, self)).state, await said()], ['green', []], 'too early');

    // classification table edit (data only): sql_conn_fail no longer a target failure for DB signals
    await pool.request().query("UPDATE failure_class_map SET [rule] = NULL WHERE source_type = 'sql_scan' AND reason_code = 'sql_conn_fail'");
    await sleep(1100);
    await cycle();
    assert.deepStrictEqual([(await stateOf(pool, dbOut.plain.id)).state, (await stateOf(pool, dbOut.plain.id)).gray_kind], ['gray', 'unknown'], 'table edit -> same outage is Gray');

    // never Red for collector failures, neither the signal nor the platform: each signal has an alert of its own
    const red = (await pool.request().input('self', self).query("SELECT signal_id FROM signal_state WHERE state = 'red' AND signal_id <> @self")).recordset;
    assert.deepStrictEqual(red, [], 'no monitored signal is Red');
    assert.strictEqual((await stateOf(pool, self)).state, 'green');
    const want = [...Object.entries(sigs).filter(([reason]) => reason !== 'not_collectable'), ['sql_conn_fail', dbOut.override]].map(([reason, s]) => [s.id, 'open', reason]).sort((x, y) => x[0] - y[0]);
    assert.deepStrictEqual((await said()).map(x => [x.signal_id, x.status, x.reason_code]), want, 'one for each that is collected and cannot be read');
    for (const s of Object.values(sigs)) assert.ok(!(await transitionsOf(pool, s.id)).some(t => t.to_state === 'red'), `${s.name} never Red`);
    const alertLines = fs.readFileSync(path.join(app.logDir, 'alerts.log'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(alertLines.filter(a => a.kind === 'alert_open' && a.severity === 'unknown').map(a => [a.state, a.value, a.reason_code]).sort(), want.map(([, , reason]) => ['gray', null, reason]).sort(), 'and each is told');
    const s = await c.get('/api/v1/summary');
    assert.ok(JSON.stringify(s).includes('sql_login_fail'), 'reason code shown');

    // no secret value anywhere
    const secrets = [BAD, readerPassword(), process.env.MMP_SA_PASSWORD, process.env.MMP_ADMIN_PASSWORD].filter(Boolean);
    const tables = (await pool.request().query("SELECT name FROM sys.tables")).recordset.map(r => r.name);
    let dump = '';
    for (const t of tables) dump += JSON.stringify((await pool.request().query(`SELECT * FROM [${t}]`)).recordset);
    const files = fs.readdirSync(app.logDir).map(f => fs.readFileSync(path.join(app.logDir, f), 'utf8')).join('\n') + app.logLines.join('\n');
    let api = '';
    for (const u of ['/api/v1/summary', '/api/v1/signals', '/api/v1/alerts', '/api/v1/admin/sources', '/api/v1/admin/audit', '/api/v1/admin/settings', '/api/v1/admin/channels', '/api/v1/admin/users'])
      api += JSON.stringify(await c.get(u));
    for (const v of secrets) {
      assert.ok(!dump.includes(v), 'secret in DB');
      assert.ok(!files.includes(v), 'secret in logs');
      assert.ok(!api.includes(v), 'secret in API');
    }
    assert.ok(dump.includes('MMP_SRC_BAD_PASSWORD'), 'env variable names are stored instead of values');
  } finally { await app.close(); for (const f of Object.values(fakes)) await f.close().catch(() => {}); await pool.close(); }
});
