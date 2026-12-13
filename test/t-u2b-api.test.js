'use strict';
// U2b (API): maintenance as the shift uses it — the snapshot (phases, what a window covers, what ending it will do),
// a quick start, ending and extending a running window, who may do what. And the arithmetic of coming occurrences.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');
const M = require('../src/server/maintenance');
const V = require('../src/server/maint-view');

test('Maintenance (unit): coming occurrences as exact intervals; a running stretch ends where its cover ends', () => {
  const at = s => Date.parse(s); const iso = o => [new Date(o.start).toISOString(), new Date(o.end).toISOString()];
  const once = { enabled: true, kind: 'once', start_utc: '2026-06-10T10:00:00Z', end_utc: '2026-06-10T12:00:00Z' };
  assert.deepStrictEqual(M.occurrences(once, at('2026-06-10T09:00:00Z')).map(iso), [['2026-06-10T10:00:00.000Z', '2026-06-10T12:00:00.000Z']]);
  assert.deepStrictEqual(M.occurrences(once, at('2026-06-10T11:59:59Z')).length, 1);
  assert.deepStrictEqual([M.occurrences(once, at('2026-06-10T12:00:00Z')), M.occurrences({ ...once, enabled: false }, at('2026-06-10T09:00:00Z'))], [[], []], 'ended; switched off');
  // weekly, Monday and Wednesday 23:30 for two hours in Seoul (14:30Z): across midnight, the day it starts on
  const wk = { enabled: true, kind: 'weekly', weekdays: 1 | 4, local_start: '23:30', duration_min: 120, tz: 'Asia/Seoul' };
  assert.deepStrictEqual(M.occurrences(wk, at('2026-06-08T15:00:00Z'), 3).map(iso),   // Monday 2026-06-08, half an hour in
    [['2026-06-08T14:30:00.000Z', '2026-06-08T16:30:00.000Z'], ['2026-06-10T14:30:00.000Z', '2026-06-10T16:30:00.000Z'], ['2026-06-15T14:30:00.000Z', '2026-06-15T16:30:00.000Z']]);
  assert.deepStrictEqual(M.occurrences(wk, at('2026-06-08T16:30:00Z'), 1).map(iso), [['2026-06-10T14:30:00.000Z', '2026-06-10T16:30:00.000Z']], 'the end is not part of it');
  // one day a week: three of them need more than a week of looking
  const sun = { enabled: true, kind: 'weekly', weekdays: 64, local_start: '02:00', duration_min: 60, tz: 'Asia/Seoul' };
  assert.strictEqual(M.occurrences(sun, at('2026-06-08T00:00:00Z'), 3, 8).length, 1);
  assert.deepStrictEqual(M.occurrences(sun, at('2026-06-08T00:00:00Z'), 3, 22).map(o => new Date(o.start).toISOString()), ['2026-06-13T17:00:00.000Z', '2026-06-20T17:00:00.000Z', '2026-06-27T17:00:00.000Z']);
  // a start that does not exist (New York, 2026-03-08 02:30) is as much later as the clock jumped; one that happens twice (2026-11-01 01:30) is the first
  const ny = { enabled: true, kind: 'weekly', weekdays: 127, local_start: '02:30', duration_min: 30, tz: 'America/New_York' };
  assert.deepStrictEqual(M.occurrences(ny, at('2026-03-08T06:00:00Z'), 1).map(iso), [['2026-03-08T07:30:00.000Z', '2026-03-08T08:00:00.000Z']]);
  assert.deepStrictEqual(M.occurrences({ ...ny, local_start: '01:30' }, at('2026-11-01T04:00:00Z'), 1).map(iso), [['2026-11-01T05:30:00.000Z', '2026-11-01T06:00:00.000Z']]);
  // what is listed as running is what startOf calls active, at many instants around both clock changes
  let n = 0;
  for (const w of [ny, { ...ny, local_start: '00:00', duration_min: 1440 }, { ...wk, tz: 'Europe/Berlin', duration_min: 1440 }]) {
    for (const base of [Date.UTC(2026, 2, 1), Date.UTC(2026, 9, 20)]) for (let t = base; t < base + 21 * 86400e3; t += 53 * 60e3 + 7e3) {
      const s = M.startOf(w, t); const run = M.occurrences(w, t, 3).find(o => o.start <= t && t < o.end); n++;
      assert.strictEqual(s == null, run == null, `${w.tz} ${w.local_start} ${new Date(t).toISOString()}`);
    }
  }
  assert.ok(n > 1500);
  // every day for 24 hours: occurrences touch (and overlap across a 23-hour day) — the cover does not end at the first one's end
  const always = { enabled: true, kind: 'weekly', weekdays: 127, local_start: '00:00', duration_min: 1440, tz: 'America/New_York' };
  const c = V.cover(always, at('2026-03-07T12:00:00Z'));
  assert.ok(c.current.end - at('2026-03-07T12:00:00Z') > 5 * 86400e3, 'one unbroken stretch');
  assert.strictEqual(c.current.endless, true);
  // the same schedule before the autumn change: the 25-hour day leaves an hour uncovered — that is its end, three weeks away or not
  const gap = V.cover(always, at('2026-10-12T12:00:00Z'));
  assert.deepStrictEqual([new Date(gap.current.end).toISOString(), gap.current.endless, new Date(gap.next[0].start).toISOString()], ['2026-11-02T04:00:00.000Z', false, '2026-11-02T05:00:00.000Z']);
  const c2 = V.cover(wk, at('2026-06-08T15:00:00Z'));
  assert.deepStrictEqual([new Date(c2.current.end).toISOString(), c2.next.length, new Date(c2.next[0].start).toISOString()], ['2026-06-08T16:30:00.000Z', 3, '2026-06-10T14:30:00.000Z']);
  assert.deepStrictEqual(V.cover(wk, at('2026-06-09T00:00:00Z')).current, null);
  // what an operator could have made
  const row = (scope, min, kind = 'once') => ({ kind, scope, start_utc: '2026-06-10T10:00:00Z', end_utc: new Date(at('2026-06-10T10:00:00Z') + min * 60e3).toISOString() });
  assert.deepStrictEqual([V.operatorRow(row('signal', 480)), V.operatorRow(row('signal', 481)), V.operatorRow(row('target', 60)), V.operatorRow(row('signal', 60, 'weekly'))], [true, false, false, false]);
});

test('U2b: the snapshot, a quick start (who, what, how long), end and extend under what the caller saw, a renamed account keeps its windows', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const pool = await freshDb('u2b');
  const fake = createFakeTarget(); const port = await fake.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h', interval_s: 1, timeout_ms: 2000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
    const s1 = await c.post('/api/v1/admin/signals', { name: 'up', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
    const s2 = await c.post('/api/v1/admin/signals', { name: 'temp', category_id: cats.app, target_id: tg.id, metric: 'temp' });
    const off = await c.post('/api/v1/admin/signals', { name: 'unused', category_id: cats.app, target_id: tg.id, metric: 'unused', enabled: false });
    await c.post('/api/v1/admin/policies', { signal_id: s1.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    const PW = 'shift-password-123';
    const users = {};
    for (const [login, role] of [['op1', 'operator'], ['op2', 'operator'], ['view1', 'viewer'], ['wall1', 'wall']]) users[login] = await c.post('/api/v1/admin/users', { login, role, password: PW });
    const op1 = await client(app.base, 'op1', PW); const op2 = await client(app.base, 'op2', PW); const viewer = await client(app.base, 'view1', PW); const wall = await client(app.base, 'wall1', PW);
    const cycle = async mode => { fake.setMode(mode); return app.engine.runCycle({ force: true }); };
    const st = p => p.then(() => 200, e => e.status);
    const err = p => p.then(() => null, e => e);
    const state = async id => (await pool.request().query(`SELECT state, gray_kind, hold_kind, raw_state, hold_window_id FROM signal_state WHERE signal_id = ${id}`)).recordset[0];
    const alerts = async id => (await pool.request().query(`SELECT id, status, resolved_reason FROM alert WHERE signal_id = ${id} ORDER BY id`)).recordset;
    const win = async (who, id) => (await who.get('/api/v1/maintenance')).windows.find(w => w.id === id);
    const min = w => (new Date(w.end_utc) - new Date(w.start_utc)) / 60e3;

    await cycle('down500');
    assert.strictEqual((await state(s1.id)).state, 'red');
    const A = (await alerts(s1.id))[0];
    assert.strictEqual(A.status, 'open');
    assert.deepStrictEqual((await op1.get('/api/v1/maintenance')).windows, []);

    // --- a quick start: an operator, one signal, at most 8 hours, with a reason
    const quick = (who, body) => who.post('/api/v1/maintenance/quick', body);
    const ok = { scope: 'signal', scope_id: s1.id, minutes: 60, reason: '  bearing swap  ' };
    for (const [bad, field] of [[{ scope: 'target', scope_id: tg.id }, 'scope'], [{ scope: 'all' }, 'scope'], [{ minutes: 481 }, 'minutes'], [{ minutes: 4 }, 'minutes'], [{ minutes: 60.5 }, 'minutes'],
      [{ reason: '   ' }, 'reason'], [{ reason: undefined }, 'reason'], [{ reason: 'x'.repeat(401) }, 'reason'], [{ scope_id: 999999 }, 'scope_id'], [{ scope_id: off.id }, 'scope_id'], [{ scope_id: '1' }, 'scope_id']]) {
      const e = await err(quick(op1, { ...ok, ...bad }));
      assert.deepStrictEqual([e.status, Object.keys(e.body.fields)], [400, [field]], JSON.stringify(bad));
    }
    const self = (await pool.request().query("SELECT s.id FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name = 'platform' AND s.metric = 'self'")).recordset[0];
    if (self) assert.strictEqual(await st(quick(op1, { ...ok, scope_id: self.id })), 400, 'the platform\'s own signal is never held');
    for (const who of [viewer, wall]) assert.strictEqual(await st(quick(who, ok)), 403);
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM maintenance_window')).recordset[0].n, 0, 'nothing was made');
    const w1 = await quick(op1, ok);
    assert.deepStrictEqual([w1.name, w1.reason, w1.scope, w1.scope_id, w1.kind, w1.created_by, w1.tz, w1.enabled, min(w1)], ['quick', 'bearing swap', 'signal', s1.id, 'once', 'op1', 'Asia/Seoul', true, 60]);
    assert.ok(new Date(w1.start_utc) <= new Date() && new Date() - new Date(w1.start_utc) < 5000, 'from now (a whole second that has begun)');
    const tr = (await pool.request().query(`SELECT actor, action, after_json FROM audit_log WHERE entity = 'maintenance_window' AND entity_id = '${w1.id}'`)).recordset;
    assert.deepStrictEqual(tr.map(r => [r.actor, r.action, JSON.parse(r.after_json).reason]), [['op1', 'create', 'bearing swap']]);
    // held already: a second window would only hide when the first ends
    const dup = await err(quick(op2, { ...ok, reason: 'me too' }));
    assert.deepStrictEqual([dup.status, dup.body.error, dup.body.window.id, new Date(dup.body.window.end_utc).getTime()], [409, 'already_held', w1.id, new Date(w1.end_utc).getTime()]);

    // --- the snapshot: before the engine has applied it nothing is promised; after a cycle, what ending it will do
    let x = await win(op1, w1.id);
    assert.deepStrictEqual([x.phase, x.pending, x.signals, x.will_alert, x.scope_name, x.can_end, x.can_extend, x.reason, x.created_by], ['active', true, 1, 0, 'up', true, true, 'bearing swap', 'op1'], 'made after the engine last looked: not applied yet');
    assert.deepStrictEqual([new Date(x.current.end_utc).getTime(), x.next], [new Date(w1.end_utc).getTime(), []]);
    await cycle('down500');
    assert.deepStrictEqual(await state(s1.id), { state: 'gray', gray_kind: 'hold', hold_kind: 'maintenance', raw_state: 'red', hold_window_id: w1.id });
    assert.deepStrictEqual((await alerts(s1.id)).map(a => [a.status, a.resolved_reason]), [['open', null]], 'the alert of before stays as it is while the signal is held');
    x = await win(op1, w1.id);
    assert.deepStrictEqual([x.will_alert, 'pending' in x], [1, false], 'applied; red underneath, held by this alone');
    // another operator sees it and may not change it; a viewer reads the schedule, not who and why; a wall account nothing
    x = await win(op2, w1.id);
    assert.deepStrictEqual([x.can_end, x.can_extend, x.reason], [false, false, 'bearing swap']);
    x = await win(viewer, w1.id);
    assert.deepStrictEqual([x.phase, x.name, 'reason' in x, 'created_by' in x, x.can_end], ['active', 'quick', false, false, false]);
    assert.strictEqual(await st(wall.get('/api/v1/maintenance')), 403);
    assert.ok(Math.abs(Date.parse((await viewer.get('/api/v1/maintenance')).as_of_utc) - Date.now()) < 10e3);
    // a manual hold on the signal as well: ending the window would not show it red
    await c.put(`/api/v1/admin/signals/${s1.id}`, { hold_reason: 'also by hand' });
    assert.strictEqual((await win(op1, w1.id)).will_alert, 0);
    await c.put(`/api/v1/admin/signals/${s1.id}`, { hold_reason: null });

    // --- extend: the one who started it, on the window as they saw it, never past 8 hours from its start
    const act = (who, id, name, body) => who.post(`/api/v1/maintenance/${id}/${name}`, body);
    x = await win(op1, w1.id);
    assert.strictEqual(await st(act(op2, w1.id, 'extend', { updated_utc: x.updated_utc, minutes: 30 })), 403);
    assert.strictEqual(await st(act(viewer, w1.id, 'end', { updated_utc: x.updated_utc })), 403);
    for (const bad of [{ minutes: 30 }, { updated_utc: x.updated_utc, minutes: 45 }, { updated_utc: 'soon', minutes: 30 }]) assert.strictEqual(await st(act(op1, w1.id, 'extend', bad)), 400, JSON.stringify(bad));
    let stale = await err(act(op1, w1.id, 'extend', { updated_utc: new Date(Date.parse(x.updated_utc) - 1000).toISOString(), minutes: 30 }));
    assert.deepStrictEqual([stale.status, stale.body.error, stale.body.current.id], [409, 'conflict', w1.id]);
    let r = await act(op1, w1.id, 'extend', { updated_utc: x.updated_utc, minutes: 30 });
    assert.deepStrictEqual([min(r), new Date(r.updated_utc) > new Date(x.updated_utc)], [90, true]);
    assert.strictEqual(await st(act(op1, w1.id, 'extend', { updated_utc: x.updated_utc, minutes: 30 })), 409, 'the token of before is spent');
    for (;;) { const e = await err(act(op1, w1.id, 'extend', { updated_utc: r.updated_utc, minutes: 60 })); if (e) { assert.deepStrictEqual([e.status, e.body.error], [400, 'too_long']); break; } r = (await pool.request().query(`SELECT * FROM maintenance_window WHERE id = ${w1.id}`)).recordset[0]; }
    assert.strictEqual(min(r), 450, 'sixty more would pass eight hours');
    r = await act(op1, w1.id, 'extend', { updated_utc: new Date(r.updated_utc).toISOString(), minutes: 30 });
    assert.strictEqual(min(r), 480);
    x = await win(op1, w1.id);
    assert.deepStrictEqual([x.can_end, x.can_extend], [true, false], 'no room left for an operator');
    assert.strictEqual((await win(c, w1.id)).can_extend, true, 'an administrator has seven days');

    // --- end: once, by whoever is first; the engine's next cycle shows what is real and opens a new alert
    await sleep(1100);   // (a second after it started: it ends, rather than being switched off — that case is below)
    const ends = await Promise.all([st(act(op1, w1.id, 'end', { updated_utc: x.updated_utc })), st(act(op1, w1.id, 'end', { updated_utc: x.updated_utc }))]);
    assert.deepStrictEqual(ends.sort(), [200, 409]);
    r = (await pool.request().query(`SELECT * FROM maintenance_window WHERE id = ${w1.id}`)).recordset[0];
    assert.ok(new Date(r.end_utc) <= new Date() && new Date(r.end_utc) > new Date(r.start_utc) && r.enabled === true);
    assert.deepStrictEqual((await win(op1, w1.id)).phase, 'past');
    const acts = (await pool.request().query(`SELECT actor, action FROM audit_log WHERE entity = 'maintenance_window' AND entity_id = '${w1.id}' ORDER BY id`)).recordset.map(a => `${a.actor}:${a.action}`);
    assert.deepStrictEqual([acts[0], acts.length, new Set(acts.slice(1)).size, acts[1]], ['op1:create', 10, 1, 'op1:update'], 'one row per change: the start, eight extensions, the end');
    await cycle('down500');
    assert.deepStrictEqual([(await state(s1.id)).state, (await state(s1.id)).hold_kind], ['red', null]);
    const after = await alerts(s1.id);
    assert.deepStrictEqual([after.length, after[0].status, after[0].resolved_reason, after[1].status, Number(after[1].id) > Number(A.id)], [2, 'resolved', 'hold_ended', 'open', true], 'the old alert ends with the hold; a new one is opened');
    assert.strictEqual(await st(act(op1, w1.id, 'end', { updated_utc: new Date(r.updated_utc).toISOString() })), 409, 'not running');

    // --- an administrator: a target (every working signal of it, not the one switched off), longer; a weekly window is not ended here
    assert.strictEqual(await st(quick(c, { scope: 'service_group', scope_id: 1, minutes: 60, reason: 'x' })), 400);
    const wt = await quick(c, { scope: 'target', scope_id: tg.id, minutes: 3000, reason: 'line stop' });
    x = await win(c, wt.id);
    assert.deepStrictEqual([x.signals, x.scope_name, min(wt), x.can_extend], [2, 'press-1', 3000, true]);
    const held = await err(quick(op1, { ...ok, scope_id: s2.id }));
    assert.deepStrictEqual([held.status, held.body.error, held.body.window.id], [409, 'already_held', wt.id], 'the target\'s window already holds its signal');
    assert.strictEqual(await st(act(op1, wt.id, 'end', { updated_utc: x.updated_utc })), 403, 'not an operator\'s');
    await act(c, wt.id, 'end', { updated_utc: x.updated_utc });
    const wk = await c.post('/api/v1/admin/maintenance', { name: 'always', reason: 'test', scope: 'signal', scope_id: s2.id, kind: 'weekly', weekdays: 127, local_start: '00:00', duration_min: 1440 });
    assert.strictEqual(wk.tz, 'Asia/Seoul', 'the site\'s zone when none is given');
    x = await win(c, wk.id);
    assert.deepStrictEqual([x.phase, x.can_end, x.can_extend, x.next.length], ['active', false, false, 0], 'an unbroken cover has no "next"');
    assert.ok(Date.parse(x.current.end_utc) - Date.now() > 20 * 86400e3);
    const noWeekly = await err(act(c, wk.id, 'end', { updated_utc: x.updated_utc }));
    assert.deepStrictEqual([noWeekly.status, noWeekly.body.error], [409, 'weekly']);
    await c.put(`/api/v1/admin/maintenance/${wk.id}`, { enabled: false });
    assert.strictEqual((await win(c, wk.id)).phase, 'off');
    // a reason is asked of every window made or changed in the form too
    assert.strictEqual(await st(c.post('/api/v1/admin/maintenance', { name: 'why', scope: 'all', kind: 'once', start_utc: '2027-01-01T00:00:00Z', end_utc: '2027-01-01T01:00:00Z' })), 400);

    // --- a window from before reasons were asked: it can be ended, not extended
    const legacy = (await pool.request().query(`INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, created_by) OUTPUT inserted.*
      VALUES ('old', 'signal', ${s2.id}, 'once', DATEADD(minute, -10, SYSUTCDATETIME()), DATEADD(minute, 50, SYSUTCDATETIME()), 'admin')`)).recordset[0];
    x = await win(c, legacy.id);
    assert.deepStrictEqual([x.can_end, x.can_extend], [true, false]);
    const nr = await err(act(c, legacy.id, 'extend', { updated_utc: x.updated_utc, minutes: 30 }));
    assert.deepStrictEqual([nr.status, nr.body.error], [409, 'reason_required']);
    await act(c, legacy.id, 'end', { updated_utc: x.updated_utc });

    // --- ended in the second it started: it cannot end at its start (the table's rule) — it is switched off, and holds nothing
    let offSeen = false;
    for (let i = 0; i < 6 && !offSeen; i++) {   // (start and end fall into one second most of the time; tried until they do)
      const flash = await quick(c, { ...ok, scope_id: s2.id, reason: 'mistake' });
      await act(c, flash.id, 'end', { updated_utc: new Date(flash.updated_utc).toISOString() });
      r = (await pool.request().query(`SELECT * FROM maintenance_window WHERE id = ${flash.id}`)).recordset[0];
      assert.ok(r.enabled === false ? new Date(r.end_utc) - new Date(r.start_utc) === 3600e3 : new Date(r.end_utc) > new Date(r.start_utc));
      assert.strictEqual((await win(c, flash.id)).phase, r.enabled ? 'past' : 'off');
      offSeen = r.enabled === false;
    }
    assert.ok(offSeen, 'the switched-off case was reached');

    // --- a renamed account keeps what it started; the old name owns nothing
    const mine = await quick(op1, { ...ok, scope_id: s2.id, reason: 'sensor swap' });
    await c.put(`/api/v1/admin/users/${users.op1.id}`, { login: 'op9' });
    assert.strictEqual((await pool.request().query(`SELECT created_by FROM maintenance_window WHERE id = ${mine.id}`)).recordset[0].created_by, 'op9');
    x = await win(op1, mine.id);   // (the same session, now op9)
    assert.deepStrictEqual([x.created_by, x.can_end], ['op9', true]);
    // made a viewer: nothing more to do, whatever the row says
    await c.put(`/api/v1/admin/users/${users.op1.id}`, { role: 'viewer' });
    assert.strictEqual(await st(act(op1, mine.id, 'end', { updated_utc: x.updated_utc })), 403);
    // an operator's own window that an administrator made longer than an operator's: the administrator's now
    const big = await quick(op2, { ...ok, scope_id: s1.id, reason: 'long job' });
    x = await win(c, big.id);
    for (let i = 0, u = x.updated_utc; i < 8; i++) u = new Date((await act(c, big.id, 'extend', { updated_utc: u, minutes: 60 })).updated_utc).toISOString();
    x = await win(op2, big.id);
    assert.deepStrictEqual([x.can_end, await st(act(op2, big.id, 'end', { updated_utc: x.updated_utc }))], [false, 403]);

    // the summary is what it was (no maintenance block), also for a wall account
    assert.ok(!('maintenance' in (await viewer.get('/api/v1/summary'))));
  } finally { await app.close(); await pool.close(); await fake.close(); }
});
