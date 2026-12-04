'use strict';
// Review medium items: a disabled target/signal is neither collected nor notified and its open alert closes;
// a key change closes the old key's alert; state, transition and alert are one transaction;
// an admin change and its audit row commit together.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sql, skipNoDb, freshDb, startApp, client, catIds, stateOf } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const alertsOf = async (pool, sid) => (await pool.request().input('s', sql.Int, sid).query('SELECT id, dedup_key, status, resolved_reason FROM alert WHERE signal_id = @s ORDER BY id')).recordset;
const rawCount = async (pool, sid) => (await pool.request().input('s', sql.Int, sid).query('SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = @s')).recordset[0].n;

test('Lifecycle: disable, key change, atomic writes, atomic audit', { skip: skipNoDb }, async () => {
  const pool = await freshDb('life');
  const f = createFakeTarget(); const port = await f.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'life-http', interval_s: 1, timeout_ms: 2000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const mk = async name => {
      const t = await c.post('/api/v1/admin/targets', { name: `t-${name}` });
      const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: t.id, metric: 'up', source_id: src.id });
      await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
      return { t, s };
    };
    const A = await mk('life-a'), B = await mk('life-b'), C = await mk('life-c');
    const cycle = () => app.engine.runCycle({ force: true });
    const logLines = () => { const p = path.join(app.logDir, 'alerts.log'); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []; };

    f.setMode('down500');
    await cycle();
    for (const x of [A, B, C]) assert.strictEqual((await stateOf(pool, x.s.id)).state, 'red');

    // disabled target: no collection, no notification, open alert closed with a reason
    await c.put(`/api/v1/admin/targets/${A.t.id}`, { enabled: false });
    const n0 = await rawCount(pool, A.s.id);
    await cycle(); await cycle();
    assert.strictEqual(await rawCount(pool, A.s.id), n0, 'no new samples for a disabled target');
    assert.deepStrictEqual((await alertsOf(pool, A.s.id)).map(a => [a.status, a.resolved_reason]), [['resolved', 'target_disabled']]);
    assert.ok(logLines().some(l => l.kind === 'alert_resolved' && l.resolved_reason === 'target_disabled'), 'resolution sent to the log channel');
    assert.strictEqual((await stateOf(pool, A.s.id)).last_reason_code, 'target_disabled');
    // back on: starts over and a still-failing target opens a new alert
    await c.put(`/api/v1/admin/targets/${A.t.id}`, { enabled: true });
    await cycle();
    assert.deepStrictEqual((await alertsOf(pool, A.s.id)).map(a => a.status), ['resolved', 'open']);
    // disabled signal: same
    await c.put(`/api/v1/admin/signals/${A.s.id}`, { enabled: false });
    await cycle();
    assert.deepStrictEqual((await alertsOf(pool, A.s.id)).map(a => a.resolved_reason), ['target_disabled', 'signal_disabled']);

    // key change (metric) under an open alert: the old key closes, the new key gets its own alert
    const oldKey = (await alertsOf(pool, B.s.id))[0].dedup_key;
    await c.put(`/api/v1/admin/signals/${B.s.id}`, { metric: 'status' });
    await cycle();
    const bAlerts = await alertsOf(pool, B.s.id);
    assert.deepStrictEqual(bAlerts.map(a => [a.dedup_key === oldKey, a.status, a.resolved_reason]), [[true, 'resolved', 'key_changed'], [false, 'open', null]]);
    assert.ok(bAlerts[1].dedup_key.endsWith(':status'));

    // atomic: the transition insert fails -> the state, the sample and the alert are not written either
    f.setMode('ok');
    await cycle();
    assert.strictEqual((await stateOf(pool, C.s.id)).state, 'green');
    const cAlerts = (await alertsOf(pool, C.s.id)).length;
    const cRaw = await rawCount(pool, C.s.id);
    f.setMode('down500');
    await pool.request().batch("CREATE TRIGGER t_fail_tr ON state_transition AFTER INSERT AS THROW 50000, 'test: transition write failed', 1;");
    await cycle();
    assert.strictEqual((await stateOf(pool, C.s.id)).state, 'green', 'state not saved without its transition');
    assert.strictEqual(await rawCount(pool, C.s.id), cRaw, 'sample rolled back too');
    assert.strictEqual((await alertsOf(pool, C.s.id)).length, cAlerts);
    assert.ok(app.logLines.some(l => l.includes('signal_eval_failed')));
    await pool.request().batch('DROP TRIGGER t_fail_tr');
    await cycle();
    assert.strictEqual((await stateOf(pool, C.s.id)).state, 'red', 'the next cycle makes the transition');
    assert.strictEqual((await alertsOf(pool, C.s.id)).filter(a => a.status === 'open').length, 1, 'and opens the alert');

    // admin change + audit: a failing audit write leaves no change behind
    await pool.request().batch(`CREATE TRIGGER t_fail_audit ON audit_log AFTER INSERT AS
      IF EXISTS (SELECT 1 FROM inserted WHERE after_json LIKE '%audit-fail%' OR (entity = 'setting' AND entity_id = 'heartbeat_days')) THROW 50000, 'test: audit failed', 1;`);
    await assert.rejects(c.post('/api/v1/admin/targets', { name: 'audit-fail-1' }), e => e.status === 500);
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM target WHERE name = 'audit-fail-1'")).recordset[0].n, 0, 'create rolled back');
    await assert.rejects(c.put(`/api/v1/admin/targets/${C.t.id}`, { name: 'audit-fail-2' }), e => e.status === 500);
    assert.strictEqual((await pool.request().input('id', C.t.id).query('SELECT name FROM target WHERE id = @id')).recordset[0].name, 't-life-c', 'update rolled back');
    await assert.rejects(c.put('/api/v1/admin/settings/heartbeat_days', { value: '9' }), e => e.status === 500);
    assert.strictEqual((await pool.request().query("SELECT value FROM setting WHERE [key] = 'heartbeat_days'")).recordset[0].value, '7', 'setting rolled back');
    await pool.request().batch('DROP TRIGGER t_fail_audit');
  } finally { await app.close(); await f.close(); await pool.close(); }
});
