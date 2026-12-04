'use strict';
// T-DEDUP: same key Red again -> one active alert (attached, no new notify); Red while acknowledged -> no notify;
// Red after resolve -> a new alert.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

test('T-DEDUP: one open alert per key, quiet while acknowledged, new alert after resolve', { skip: skipNoDb }, async () => {
  const pool = await freshDb('dedup');
  const fake = createFakeTarget();
  const port = await fake.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const t = await c.post('/api/v1/admin/targets', { name: 'synthetic-queue' });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'queue-src', config_json: { url: `http://127.0.0.1:${port}/health`, values: { queue: 'body.queue' } } });
    const sig = await c.post('/api/v1/admin/signals', { name: 'queue depth', category_id: cats.app, target_id: t.id, metric: 'queue', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, amber_on: 50, red_on: 100, enter_n: 1, exit_n: 1 });
    const step = async (queue, want) => { fake.setMode('ok', queue); await app.engine.runCycle({ force: true }); assert.strictEqual((await stateOf(pool, sig.id)).state, want, `queue ${queue}`); };
    const alerts = async () => (await pool.request().query('SELECT id, status, notify_count, repeat_count FROM alert ORDER BY id')).recordset;
    const opens = () => { const f = path.join(app.logDir, 'alerts.log'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse).filter(n => n.kind === 'alert_open').length : 0; };

    await step(10, 'green');
    await step(150, 'red');
    let a = await alerts();
    assert.deepStrictEqual(a.map(x => [x.status, x.notify_count, x.repeat_count]), [['open', 1, 0]]);
    assert.strictEqual(opens(), 1);

    await step(70, 'amber');
    await step(150, 'red');   // same key, still active -> attached
    a = await alerts();
    assert.deepStrictEqual(a.map(x => [x.status, x.notify_count, x.repeat_count]), [['open', 1, 1]], 'one active alert, no second notify');
    assert.strictEqual(opens(), 1);

    await c.post(`/api/v1/alerts/${a[0].id}/ack`, {});
    await assert.rejects(c.post(`/api/v1/alerts/${a[0].id}/ack`, {}), e => e.status === 409);
    await step(70, 'amber');
    await step(150, 'red');   // acknowledged -> quiet
    a = await alerts();
    assert.deepStrictEqual(a.map(x => [x.status, x.notify_count, x.repeat_count]), [['ack', 1, 2]], 'no notify while acknowledged');
    assert.strictEqual(opens(), 1);

    await step(10, 'green');  // resolve
    a = await alerts();
    assert.deepStrictEqual(a.map(x => x.status), ['resolved']);
    await step(150, 'red');   // after resolve -> new alert
    a = await alerts();
    assert.deepStrictEqual(a.map(x => [x.status, x.notify_count]), [['resolved', 1], ['open', 1]]);
    assert.strictEqual(opens(), 2);
    const api = await c.get('/api/v1/alerts');
    assert.ok(JSON.stringify(api).includes('"open"'));
  } finally { await app.close(); await fake.close(); await pool.close(); }
});
