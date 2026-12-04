'use strict';
// T-ISO: one source throws, one never answers (hard deadline), one hangs on HTTP, two return huge results.
// The healthy source next to them is still sampled every cycle (delay < 1 cycle), the scheduler keeps beating,
// and caps / overruns are cut and recorded.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, ensureReader, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');
const { register } = require('../src/server/collectors');

test('T-ISO: a misbehaving source does not hold up the others', { skip: skipNoDb }, async () => {
  const pool = await freshDb('iso');
  const env = await ensureReader();
  register({ type: 'throw_test', validate: () => [], collect: async () => { throw new Error('boom'); } });
  register({ type: 'never_test', validate: () => [], collect: () => new Promise(() => {}) });
  const ok = createFakeTarget(), hang = createFakeTarget(), big = createFakeTarget();
  const pOk = await ok.listen(), pHang = await hang.listen(), pBig = await big.listen();
  hang.setMode('hang'); big.setMode('big');
  const app = await startApp(pool, { env, budgetMs: 400, graceMs: 300 });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    await c.put('/api/v1/admin/settings/cycle_s', { value: '1' });
    const db = { server: '127.0.0.1', port: Number(process.env.EMS_TEST_DB_PORT || 14330), database: 'master', user_env: 'EMS_READER_USER', password_env: 'EMS_READER_PASSWORD', trust_cert: true };
    const defs = {
      healthy: { source_type: 'http_check', timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${pOk}/health`, conditions: [{ field: 'body.status', op: '==', value: 'UP' }] } },
      hang: { source_type: 'http_check', timeout_ms: 800, config_json: { url: `http://127.0.0.1:${pHang}/health` } },
      big_http: { source_type: 'http_check', timeout_ms: 2000, max_bytes: 4096, config_json: { url: `http://127.0.0.1:${pBig}/health` } },
      big_sql: { source_type: 'sql_scan', timeout_ms: 3000, max_rows: 10, config_json: { ...db, query: 'SELECT CAST(a.object_id AS float) AS v FROM sys.all_objects a CROSS JOIN sys.all_objects b', values: { v: 'v' } } },
      throws: { source_type: 'throw_test', timeout_ms: 500, config_json: {} },
      never: { source_type: 'never_test', timeout_ms: 200, config_json: {} },
    };
    const sigs = {};
    for (const [k, d] of Object.entries(defs)) {
      const src = await c.post('/api/v1/admin/sources', { name: `src-${k}`, interval_s: 1, ...d });
      const t = await c.post('/api/v1/admin/targets', { name: `t-${k}` });
      sigs[k] = await c.post('/api/v1/admin/signals', { name: `sig ${k}`, category_id: cats.app, target_id: t.id, metric: d.source_type === 'sql_scan' ? 'v' : d.source_type === 'http_check' ? 'up' : 'x', source_id: src.id });
      await c.post('/api/v1/admin/policies', { signal_id: sigs[k].id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    }

    const t0 = new Date();
    app.engine.start();
    await sleep(7000);
    app.engine.stop();
    await sleep(300);

    const hb = (await pool.request().input('t0', t0).query('SELECT at_utc, cycle_ms FROM heartbeat WHERE at_utc >= @t0 ORDER BY id')).recordset;
    assert.ok(hb.length >= 3, `scheduler alive: ${hb.length} heartbeats in 7 s`);
    const maxCycle = Math.max(...hb.map(h => h.cycle_ms));
    assert.ok(maxCycle < 1000, `no cycle took a whole cycle (max ${maxCycle} ms)`);
    for (let i = 1; i < hb.length; i++) assert.ok(hb[i].at_utc - hb[i - 1].at_utc < 2 * 1000 + 500, 'cycles keep their period');

    // healthy source: an ok sample in every cycle
    const okSamples = (await pool.request().input('s', sigs.healthy.id).input('t0', t0).query("SELECT ts_utc, quality FROM sample_raw WHERE signal_id = @s AND ts_utc >= @t0 ORDER BY ts_utc")).recordset;
    assert.ok(okSamples.length >= hb.length - 1, `healthy sampled each cycle (${okSamples.length} samples / ${hb.length} cycles)`);
    assert.ok(okSamples.every(s => s.quality === 'ok'));
    assert.strictEqual((await stateOf(pool, sigs.healthy.id)).state, 'green');

    // caps and overruns recorded
    const reasons = (await pool.request().input('t0', t0).query('SELECT DISTINCT reason_code FROM sample_raw WHERE ts_utc >= @t0 AND reason_code IS NOT NULL')).recordset.map(r => r.reason_code);
    for (const r of ['http_timeout', 'http_too_large', 'sql_row_limit', 'plat_adapter_error', 'plat_skipped_overrun']) assert.ok(reasons.includes(r), `${r} recorded (got ${reasons.join(',')})`);
    assert.ok(hb.length && (await pool.request().query('SELECT SUM(skipped) AS n FROM heartbeat')).recordset[0].n > 0, 'overrun skips counted in heartbeat');
    assert.ok(app.logLines.some(l => l.includes('sources_skipped_overrun')));
  } finally { await app.close(); for (const f of [ok, hang, big]) await f.close().catch(() => {}); await pool.close(); }
});
