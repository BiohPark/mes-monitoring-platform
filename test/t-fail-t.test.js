'use strict';
// T-FAIL-T: target failures (connection refused, timeout, 500, condition mismatch, DB off for a DB signal)
// -> quality target_fail, Red after enter_n (not Gray), reason code on the transition; recovery -> Green after exit_n.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, stateOf, transitionsOf, ensureReader, dbProxy, freePort } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

test('T-FAIL-T: target failures go Red, recover to Green', { skip: skipNoDb }, async () => {
  const pool = await freshDb('failt');
  const env = await ensureReader('failt');
  const fakes = { refused: createFakeTarget(), hang: createFakeTarget(), err500: createFakeTarget(), cond: createFakeTarget() };
  const ports = {};
  for (const [k, f] of Object.entries(fakes)) ports[k] = await f.listen(k === 'refused' ? await freePort() : 0);   // refused: closed and opened again on the same port
  const proxy = dbProxy(); await proxy.up();
  const app = await startApp(pool, { env });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const sigs = {};
    for (const k of Object.keys(fakes)) {
      const t = await c.post('/api/v1/admin/targets', { name: `synthetic-${k}` });
      const s = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: `http-${k}`, timeout_ms: 600, config_json: { url: `http://127.0.0.1:${ports[k]}/health`, conditions: [{ field: 'body.status', op: '==', value: 'UP' }] } });
      sigs[k] = await c.post('/api/v1/admin/signals', { name: `up ${k}`, category_id: cats.web_was, target_id: t.id, metric: 'up', source_id: s.id });
    }
    const dbs = await c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'db-via-proxy', timeout_ms: 2000,
      config_json: { server: '127.0.0.1', port: proxy.port, database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true, query: "SELECT CAST(COUNT(*) AS float) AS not_online FROM sys.databases WHERE state_desc <> N'ONLINE'", values: { not_online: 'not_online' } } });
    const t = await c.post('/api/v1/admin/targets', { name: 'synthetic-db' });
    sigs.db = await c.post('/api/v1/admin/signals', { name: 'db not online', category_id: cats.db, target_id: t.id, metric: 'not_online', source_id: dbs.id });
    for (const s of Object.values(sigs)) await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: s.metric === 'up' ? 'low' : 'high', red_on: s.metric === 'up' ? 0 : 1, enter_n: 2, exit_n: 2 });

    const cycle = () => app.engine.runCycle({ force: true });
    for (let i = 0; i < 2; i++) await cycle();
    for (const s of Object.values(sigs)) assert.strictEqual((await stateOf(pool, s.id)).state, 'green', `${s.name} starts green`);

    await fakes.refused.close();
    fakes.hang.setMode('hang'); fakes.err500.setMode('down500'); fakes.cond.setMode('cond');
    await proxy.down();
    await cycle();
    for (const s of Object.values(sigs)) assert.strictEqual((await stateOf(pool, s.id)).state, 'green', `${s.name}: one failure is only pending (enter_n = 2)`);
    await cycle();
    const want = { refused: 'http_conn_refused', hang: 'http_timeout', err500: 'http_5xx', cond: 'http_cond_fail', db: 'sql_conn_fail' };
    for (const [k, s] of Object.entries(sigs)) {
      const st = await stateOf(pool, s.id);
      assert.strictEqual(st.state, 'red', `${k} -> red (not gray)`);
      assert.strictEqual(st.last_quality, 'target_fail', k);
      const tr = (await transitionsOf(pool, s.id)).at(-1);
      assert.deepStrictEqual([tr.from_state, tr.to_state, tr.quality, tr.reason_code], ['green', 'red', 'target_fail', want[k]], k);
    }
    const raw = (await pool.request().query('SELECT DISTINCT reason_code FROM sample_raw WHERE quality = 1')).recordset.map(r => r.reason_code).sort();
    assert.deepStrictEqual(raw, Object.values(want).sort());

    // recovery: exit_n = 2 good samples
    fakes.refused = createFakeTarget(); await fakes.refused.listen(ports.refused);
    fakes.hang.setMode('ok'); fakes.err500.setMode('ok'); fakes.cond.setMode('ok');
    await proxy.up();
    await new Promise(r => setTimeout(r, 1200));   // let the abandoned hanging request settle (overrun guard)
    await cycle();
    for (const s of Object.values(sigs)) assert.strictEqual((await stateOf(pool, s.id)).state, 'red', `${s.name}: one good sample is not enough`);
    await cycle();
    for (const s of Object.values(sigs)) assert.strictEqual((await stateOf(pool, s.id)).state, 'green', `${s.name} recovered`);
    const alerts = (await pool.request().query('SELECT status FROM alert')).recordset;
    assert.strictEqual(alerts.length, 5);
    assert.ok(alerts.every(a => a.status === 'resolved'));
  } finally { await app.close(); for (const f of Object.values(fakes)) await f.close().catch(() => {}); await proxy.down().catch(() => {}); await pool.close(); }
});
