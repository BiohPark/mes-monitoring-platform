'use strict';
// T-OPEN: register a dummy source, signal, policy and board widget through the admin API only.
// With no restart and no code change, the next cycle collects it and it shows on the summary and the board.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

test('T-OPEN: admin API registration is picked up by the next cycle', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open');
  const fake = createFakeTarget(); const port = await fake.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    await app.engine.runCycle();   // the engine is already running with nothing registered
    const t = await c.post('/api/v1/admin/targets', { name: 'dummy-target' });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'dummy-http', interval_s: 1, timeout_ms: 2000,
      config_json: { url: `http://127.0.0.1:${port}/health`, conditions: [{ field: 'body.status', op: '==', value: 'UP' }], values: { queue: 'body.queue' } } });
    const sig = await c.post('/api/v1/admin/signals', { name: 'Dummy queue', category_id: cats.app, target_id: t.id, metric: 'queue', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'high', amber_on: 50, red_on: 100, enter_n: 1, exit_n: 1 });
    await c.post('/api/v1/admin/boards', { uid: 'dummy-board', title: 'Dummy', definition_json: { widgets: [{ id: 'all', kind: 'signal_table', w: 12 }] } });

    const before = fake.hits;
    await app.engine.runCycle();
    assert.ok(fake.hits > before, 'collected in the next cycle');
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'green');

    const sum = await c.get('/api/v1/summary');
    const tile = sum.tiles.find(x => x.code === 'app');
    assert.strictEqual(tile.state, 'green');
    assert.strictEqual(tile.counts.green, 1);
    const board = await c.get('/api/v1/boards/dummy-board');
    assert.strictEqual(board.definition.widgets[0].kind, 'signal_table');
    assert.ok((await c.get('/api/v1/signals')).some(s => s.id === sig.id && s.state === 'green'));

    // a policy change also applies on the next cycle (no restart)
    fake.setMode('ok', 150);
    await c.put(`/api/v1/admin/policies/${(await c.get('/api/v1/admin/policies')).find(p => p.signal_id === sig.id).id}`, { red_on: 120 });
    await sleep(1100);   // interval_s = 1
    await app.engine.runCycle();
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'red');

    // audit trail for every change; validation rejects bad input
    const audit = await c.get('/api/v1/admin/audit');
    for (const e of ['target', 'source', 'signal', 'rag_policy', 'board']) assert.ok(audit.some(a => a.entity === e), `audit for ${e}`);
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'bad', config_json: { server: 'x', database: 'y', user_env: 'U', password_env: 'P', query: 'DELETE FROM t' } }), e => e.status === 400);
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'bad2', config_json: { url: `http://127.0.0.1:${port}/`, password: 'literal' } }), e => e.status === 400);
    await assert.rejects(c.post('/api/v1/admin/channels', { name: 'mail', kind: 'email', enabled: true }), e => e.status === 400);
  } finally { await app.close(); await fake.close(); await pool.close(); }
});
