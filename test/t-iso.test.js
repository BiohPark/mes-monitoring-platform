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
  const env = await ensureReader('iso');
  register({ type: 'throw_test', validate: () => [], readOnly: () => null, denied: 'http_method_denied', collect: async () => { throw new Error('boom'); } });
  register({ type: 'never_test', validate: () => [], readOnly: () => null, denied: 'http_method_denied', collect: () => new Promise(() => {}) });
  const ok = createFakeTarget(), hang = createFakeTarget(), big = createFakeTarget();
  const pOk = await ok.listen(), pHang = await hang.listen(), pBig = await big.listen();
  hang.setMode('hang'); big.setMode('big');
  const app = await startApp(pool, { env, budgetMs: 400, graceMs: 300 });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    await c.put('/api/v1/admin/settings/cycle_s', { value: '1' });
    const db = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };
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
    const okSamples = (await pool.request().input('s', sigs.healthy.id).input('t0', t0).query("SELECT observed_utc, quality FROM sample_raw WHERE signal_id = @s AND observed_utc >= @t0 ORDER BY observed_utc")).recordset;
    assert.ok(okSamples.length >= hb.length - 1, `healthy sampled each cycle (${okSamples.length} samples / ${hb.length} cycles)`);
    assert.ok(okSamples.every(s => s.quality === 0), 'quality 0 = ok');
    assert.strictEqual((await stateOf(pool, sigs.healthy.id)).state, 'green');

    // caps and overruns recorded
    const reasons = (await pool.request().input('t0', t0).query('SELECT DISTINCT reason_code FROM sample_raw WHERE observed_utc >= @t0 AND reason_code IS NOT NULL')).recordset.map(r => r.reason_code);
    for (const r of ['http_timeout', 'http_too_large', 'sql_row_limit', 'plat_adapter_error', 'plat_skipped_overrun']) assert.ok(reasons.includes(r), `${r} recorded (got ${reasons.join(',')})`);
    assert.ok(hb.length && (await pool.request().query('SELECT SUM(skipped) AS n FROM heartbeat')).recordset[0].n > 0, 'overrun skips counted in heartbeat');
    assert.ok(app.logLines.some(l => l.includes('sources_skipped_overrun')));
  } finally { await app.close(); for (const f of [ok, hang, big]) await f.close().catch(() => {}); await pool.close(); }
});

// Review fix 2: a result that finishes after the cycle budget is queued, not overwritten by the next result of the same
// source — every finished result is evaluated exactly once, in the order the results finished.
test('T-ISO: late results are evaluated exactly once, in order', { skip: skipNoDb }, async () => {
  const { sql } = require('./helpers');
  const pool = await freshDb('iso2');
  let calls = 0;
  register({ type: 'seq_test', validate: () => [], readOnly: () => null, denied: 'http_method_denied', collect: () => { const n = ++calls; return new Promise(r => setTimeout(() => r([{ metric: 'v', value: n, quality: 'ok' }]), n === 1 ? 900 : 0)); } });
  const app = await startApp(pool, { budgetMs: 300, graceMs: 2000 });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { name: 'src-seq', source_type: 'seq_test', interval_s: 1, timeout_ms: 3000, config_json: {} });
    const t = await c.post('/api/v1/admin/targets', { name: 't-seq' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'sig seq', category_id: cats.app, target_id: t.id, metric: 'v', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'high', red_on: 2, enter_n: 1, exit_n: 1 });

    const r1 = await app.engine.runCycle({ force: true });   // call 1 is still running when the budget ends
    assert.strictEqual(r1.sources_run, 0);
    await sleep(1000);                                        // call 1 finishes between cycles
    await app.engine.runCycle({ force: true });               // call 2 finishes at once: both are evaluated, 1 first
    await app.engine.runCycle({ force: true });               // call 3
    const rows = (await pool.request().input('s', sql.Int, sig.id).query('SELECT value FROM sample_raw WHERE signal_id = @s ORDER BY observed_utc, ingest_seq')).recordset.map(r => r.value);
    assert.deepStrictEqual(rows, [1, 2, 3], 'each result stored once, in completion order');
    const tr = (await pool.request().input('s', sql.Int, sig.id).query('SELECT to_state, value FROM state_transition WHERE signal_id = @s ORDER BY id')).recordset;
    assert.deepStrictEqual(tr.filter(x => x.value != null).map(x => [x.to_state, x.value]), [['green', 1], ['red', 2]], 'the late value 1 was evaluated before 2');
  } finally { await app.close(); await pool.close(); }
});
