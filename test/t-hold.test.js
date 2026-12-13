'use strict';
// T-HOLD (S-30, C13 "a hold stops only what is shown"): during a hold (hold_reason or a maintenance window) collection,
// evaluation and recording go on; the shown state is Gray/hold; no alert opens and nothing is notified; a recovery
// during the hold closes the alert at that time; at the end the shown state is the raw state at once, and a signal
// still Red gets a new alert. Disabled wins over a hold; a key change under a hold starts the raw state over quietly;
// a restart keeps the raw count; the platform signal is never held.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const q = async (pool, text) => (await pool.request().query(text)).recordset;

test('T-HOLD: hold and maintenance windows change only what is shown', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('hold');
  const fake = createFakeTarget(); const port = await fake.listen();
  let clock = Date.parse('2026-12-11T03:00:00Z');
  const now = () => new Date(clock);
  let app = await startApp(pool, { now });
  const sent = [];
  const spy = a => { const d = a.engine.alerts.send; a.engine.alerts.send = (ch, n) => { sent.push(`${n.kind}:${n.alert_id}`); return d(ch, n); }; };   // what reaches a channel
  spy(app);
  try {
    let c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h', interval_s: 1, timeout_ms: 2000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const tg = await c.post('/api/v1/admin/targets', { name: 'hold-t' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'hold-s', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    const cycle = async (mode, step = 10000) => { fake.setMode(mode); clock += step; return app.engine.runCycle({ force: true }); };
    const st = async () => (await q(pool, `SELECT * FROM signal_state WHERE signal_id = ${sig.id}`))[0];
    const alerts = () => q(pool, `SELECT id, status, resolved_reason, opened_utc, resolved_utc FROM alert WHERE signal_id = ${sig.id} ORDER BY id`);
    const kinds = async () => (await q(pool, `SELECT kind, to_state FROM state_transition WHERE signal_id = ${sig.id} ORDER BY id`)).map(r => `${r.kind}:${r.to_state}`);
    const raws = async () => (await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = ${sig.id}`))[0].n;
    const hold = v => c.put(`/api/v1/admin/signals/${sig.id}`, { hold_reason: v });

    // 1. Green, held, raw goes Red, still Red at the end: nothing during, a new notified alert at the end
    await cycle('ok');
    assert.strictEqual((await st()).state, 'green');
    await hold('work');
    await cycle('ok');
    let s = await st();
    assert.deepStrictEqual([s.state, s.gray_kind, s.hold_kind, s.raw_state], ['gray', 'hold', 'hold', 'green']);
    const before = await raws();
    await cycle('down500');
    s = await st();
    assert.deepStrictEqual([s.state, s.raw_state], ['gray', 'red'], 'shown held, raw Red');
    assert.ok((await raws()) > before, 'samples recorded during the hold');
    assert.deepStrictEqual(await alerts(), [], 'no alert during the hold');
    assert.deepStrictEqual(sent, []);
    await hold(null);
    await cycle('down500');
    s = await st();
    assert.deepStrictEqual([s.state, s.hold_kind, new Date(s.since_utc).getTime()], ['red', null, clock], 'shown is the raw state at once, since the release');
    let al = await alerts();
    assert.strictEqual(al.length, 1); assert.strictEqual(al[0].status, 'open');
    assert.deepStrictEqual(sent, [`alert_open:${al[0].id}`], 'notified once, at the release');
    assert.strictEqual((await q(pool, `SELECT reason_code FROM alert WHERE id = ${al[0].id}`))[0].reason_code, 'http_5xx', 'the new alert says why, not that the hold ended');
    assert.deepStrictEqual(await kinds(), ['shown:green', 'shown:gray', 'raw:red', 'shown:red'], 'raw history kept, shown has start and release only');
    assert.ok(!(await c.get(`/api/v1/signals/${sig.id}/transitions`)).some(x => x.to_state === 'red' && x.reason_code !== 'hold_released'), 'timeline shows shown transitions only');

    // 2. Red with alert A, held, stays Red: A ends as hold_ended, new alert B at the end, one notification
    const A = al[0].id; sent.length = 0;
    await hold('work 2');
    await cycle('down500'); await cycle('down500');
    assert.strictEqual((await alerts())[0].status, 'open', 'an alert open at the start stays open during the hold');
    await hold(null);
    await cycle('down500');
    al = await alerts();
    assert.deepStrictEqual(al.map(a => [a.id === A ? 'A' : 'B', a.status, a.resolved_reason]), [['A', 'resolved', 'hold_ended'], ['B', 'open', null]]);
    assert.deepStrictEqual(sent, [`alert_open:${al[1].id}`], 'the old one closes quietly; the new one is notified');

    // 3. Red with alert B, held, raw recovers: B resolved at the recovery time, quietly; shown Green at the end
    const B = al[1].id; sent.length = 0;
    await hold('work 3');
    await cycle('down500');
    await cycle('ok');
    const recoveredAt = clock;
    let b = (await alerts()).find(a => a.id === B);
    assert.deepStrictEqual([b.status, b.resolved_reason], ['resolved', 'recovered']);
    assert.ok(Math.abs(new Date(b.resolved_utc).getTime() - recoveredAt) < 5000, 'at the raw recovery, not at the release');
    await cycle('ok');
    await hold(null);
    await cycle('ok');
    assert.strictEqual((await st()).state, 'green');
    assert.deepStrictEqual(sent, [], 'nothing notified for a recovery during a hold');

    // 4. a restart during a hold keeps the raw consecutive count
    await c.put(`/api/v1/admin/policies/${(await c.get('/api/v1/admin/policies')).find(p => p.signal_id === sig.id).id}`, { enter_n: 3 });
    await hold('work 4');
    await cycle('down500');
    assert.deepStrictEqual([(await st()).raw_pending_state, (await st()).raw_pending_count], ['red', 1]);
    await app.close();
    app = await startApp(pool, { now }); spy(app); c = await client(app.base);
    await cycle('down500');
    s = await st();
    assert.deepStrictEqual([s.raw_state, s.raw_pending_count], ['green', 2], 'counted on from the stored count');
    await cycle('down500');
    assert.strictEqual((await st()).raw_state, 'red', 'third failure in a row, across the restart');

    // 5. a key change under the hold starts the raw state over; shown stays held, no shown transition, no notification
    const shownBefore = (await kinds()).filter(k => k.startsWith('shown')).length; sent.length = 0;
    await c.put(`/api/v1/admin/signals/${sig.id}`, { metric: 'status' });
    await cycle('ok');
    s = await st();
    assert.deepStrictEqual([s.state, s.gray_kind, s.raw_state], ['gray', 'hold', 'green']);
    const lastRaw = (await q(pool, `SELECT TOP (1) from_state, to_state FROM state_transition WHERE signal_id = ${sig.id} AND kind = 'raw' ORDER BY id DESC`))[0];
    assert.deepStrictEqual(lastRaw, { from_state: 'gray', to_state: 'green' }, 'the raw state started over (from unknown, not from the old key\'s Red)');
    const twoRaw = (await q(pool, `SELECT TOP (2) from_state, to_state, reason_code FROM state_transition WHERE signal_id = ${sig.id} AND kind = 'raw' ORDER BY id DESC`)).reverse();
    assert.deepStrictEqual(twoRaw.map(t => `${t.from_state}>${t.to_state}:${t.reason_code}`), ['red>gray:key_changed', 'gray>green:null'], 'the raw history records the key change');
    assert.deepStrictEqual(sent, [], 'nothing notified for the key change under the hold');
    assert.strictEqual((await kinds()).filter(k => k.startsWith('shown')).length, shownBefore);
    await c.put(`/api/v1/admin/signals/${sig.id}`, { metric: 'up' });
    await cycle('ok');

    // 6. disabled wins over a hold: an open alert closes as signal_disabled
    await c.put(`/api/v1/admin/policies/${(await c.get('/api/v1/admin/policies')).find(p => p.signal_id === sig.id).id}`, { enter_n: 1 });
    await hold(null); await cycle('down500');
    const C = (await alerts()).find(a => a.status === 'open');
    assert.ok(C, 'red again, alert C');
    await hold('work 6'); await cycle('down500');
    await c.put(`/api/v1/admin/signals/${sig.id}`, { enabled: false });
    await cycle('down500');
    assert.deepStrictEqual((await alerts()).find(a => a.id === C.id).resolved_reason, 'signal_disabled');
    s = await st();
    assert.deepStrictEqual([s.state, s.gray_kind, s.hold_kind], ['gray', 'unknown', null]);
    await c.put(`/api/v1/admin/signals/${sig.id}`, { enabled: true, hold_reason: null });
    await cycle('auth', 10000);   // back on, but nothing known yet: still unknown Gray, yet the off time ends here
    const offOn = (await q(pool, `SELECT reason_code FROM state_transition WHERE signal_id = ${sig.id} AND kind = 'shown' AND reason_code IN ('signal_disabled', 'switched_on') ORDER BY id`)).map(r => r.reason_code);
    assert.deepStrictEqual(offOn.slice(-2), ['signal_disabled', 'switched_on'], 'the shown history says when it was off');
    await cycle('ok'); await cycle('ok');

    // 7. a maintenance window applied by the engine; the platform signal is not held by an "all" window
    const mw = await c.post('/api/v1/admin/maintenance', { name: 'nightly', reason: 'planned work', scope: 'target', scope_id: tg.id, kind: 'once',
      start_utc: new Date(clock).toISOString(), end_utc: new Date(clock + 3600e3).toISOString() });
    const all = await c.post('/api/v1/admin/maintenance', { name: 'everything', reason: 'planned work', scope: 'all', kind: 'once',
      start_utc: new Date(clock - 600e3).toISOString(), end_utc: new Date(clock + 3600e3).toISOString() });
    await cycle('ok');
    s = await st();
    assert.deepStrictEqual([s.state, s.hold_kind, s.hold_window_id], ['gray', 'maintenance', all.id], 'the earliest-started window (not the lowest id)');
    const row = (await c.get('/api/v1/signals')).find(x => x.id === sig.id);
    assert.deepStrictEqual([row.hold_kind, row.raw_state, row.maintenance_window], ['maintenance', 'green', { id: all.id, name: 'everything' }]);
    const self = (await q(pool, `SELECT st.hold_kind FROM signal_state st WHERE st.signal_id = ${app.engine.selfSignalId}`))[0];
    assert.strictEqual(self.hold_kind, null, 'the platform signal is never held');
    // a manual hold over a maintenance window: still held, same start, the stronger kind
    const since = (await st()).since_utc;
    await hold('manual'); await cycle('ok');
    s = await st();
    assert.deepStrictEqual([s.hold_kind, new Date(s.since_utc).getTime()], ['hold', new Date(since).getTime()]);
    await hold(null);
    // windows switched off: released in the next cycle
    for (const w of [mw, all]) await c.put(`/api/v1/admin/maintenance/${w.id}`, { enabled: false });
    await cycle('ok');
    s = await st();
    assert.deepStrictEqual([s.state, s.hold_kind], ['green', null]);

    // 9. an acknowledged alert, then the raw state recovers during a hold: resolved quietly as well
    await cycle('down500');
    const D = (await alerts()).find(a => a.status === 'open');
    assert.ok(D, 'red again, alert D');
    await c.post(`/api/v1/alerts/${D.id}/ack`, {});
    sent.length = 0;
    await hold('work 9'); await cycle('down500'); await cycle('ok');
    assert.deepStrictEqual((await alerts()).filter(a => a.id === D.id).map(a => [a.status, a.resolved_reason]), [['resolved', 'recovered']]);
    assert.deepStrictEqual(sent, []);
    await hold(null); await cycle('ok');

    // 10. switched off in the cycle a window starts: the alert closes quietly
    await cycle('down500');
    const E = (await alerts()).find(a => a.status === 'open');
    sent.length = 0;
    const w2 = await c.post('/api/v1/admin/maintenance', { name: 'w2', reason: 'planned work', scope: 'signal', scope_id: sig.id, kind: 'once', start_utc: new Date(clock + 5000).toISOString(), end_utc: new Date(clock + 3600e3).toISOString() });
    await c.put(`/api/v1/admin/targets/${tg.id}`, { enabled: false });
    await cycle('down500');
    assert.strictEqual((await alerts()).find(a => a.id === E.id).resolved_reason, 'target_disabled');
    assert.deepStrictEqual(sent, [], 'no notification: the signal was held as it was switched off');
    await c.put(`/api/v1/admin/maintenance/${w2.id}`, { enabled: false });
    await c.put(`/api/v1/admin/targets/${tg.id}`, { enabled: true });
    await cycle('ok'); await cycle('ok');

    // 8. released while not collectable: shown unknown Gray from the release (the escalation clock starts there)
    await hold('work 8'); await cycle('ok');
    await c.put(`/api/v1/admin/sources/${src.id}`, { source_type: 'http_check', config_json: { url: `http://127.0.0.1:${port}/health` }, enabled: true });
    await pool.request().query(`UPDATE signal SET source_id = NULL WHERE id = ${sig.id}`);
    await cycle('ok');
    assert.strictEqual((await st()).raw_state, 'gray');
    await hold(null); await cycle('ok');
    s = await st();
    assert.deepStrictEqual([s.state, s.gray_kind, new Date(s.since_utc).getTime()], ['gray', 'unknown', clock]);
  } finally { await app.close(); await fake.close(); await pool.close(); }
});

test('T-HOLD: a signal held before its first result is shown held', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('hold_first');
  const fake = createFakeTarget(); fake.setMode('hang'); const port = await fake.listen();
  const app = await startApp(pool, { budgetMs: 500, graceMs: 200 });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'slow', interval_s: 60, timeout_ms: 5000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const tg = await c.post('/api/v1/admin/targets', { name: 'first-t' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'first-s', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id, stale_after_s: 0 });
    await c.post('/api/v1/admin/maintenance', { name: 'now', reason: 'planned work', scope: 'all', kind: 'once', start_utc: new Date(Date.now() - 60e3).toISOString(), end_utc: new Date(Date.now() + 3600e3).toISOString() });
    await app.engine.runCycle({ force: true });   // the call is still running when the cycle ends: no result yet
    const st = (await q(pool, `SELECT state, gray_kind, hold_kind FROM signal_state WHERE signal_id = ${sig.id}`))[0];
    assert.deepStrictEqual(st, { state: 'gray', gray_kind: 'hold', hold_kind: 'maintenance' });
  } finally { await app.close(); await fake.close(); await pool.close(); }
});
