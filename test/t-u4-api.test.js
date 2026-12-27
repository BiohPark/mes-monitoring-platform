'use strict';
// U4 (API): the monthly report's added numbers (observed and watched time, coverage, alert outcomes as of the report,
// carried-in alerts, what is kept of the month, the default month), the summary's problem rows and verdict, and what a
// wall account gets of them.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const st = p => p.then(() => 200, e => e.status);

test('Report numbers (unit): two decimals cut, 100 %, nothing to divide by, under a minute', async () => {
  const R = await import('../src/web/report.mjs');
  assert.deepStrictEqual([R.pct(1), R.pct(0.99999), R.pct(0.5), R.pct(0), R.pct(null), R.pct(1044 / 3600), R.pct(2088 / 3600), R.pct(57 / 100)], ['100 %', '99.99 %', '50.00 %', '0.00 %', null, '29.00 %', '58.00 %', '57.00 %']);
  assert.deepStrictEqual([R.span(0), R.span(30), R.span(60), R.span(3600 + 120), R.span(null)], [{ zero: true }, { lt: true }, { h: 0, m: 1 }, { h: 1, m: 2 }, null]);
  assert.deepStrictEqual(R.availRange([{ availability: null }, { availability: 0.5 }, { availability: 1 }]), { n: 2, lo: 0.5, hi: 1 });
  assert.deepStrictEqual(R.availRange([{ availability: null }]), { n: 0, lo: null, hi: null });
});

test('U4: report coverage and alert outcomes as of; kept history; default month; summary problem rows and verdict; wall projection', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u4');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
    const mk = async name => (await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: name })).id;
    const a = await mk('a'); const b = await mk('b');

    await c.put('/api/v1/admin/settings/hourly_days', { value: '36500' });   // (the fixtures are of 2026: kept, whenever this runs)
    // --- November 2026 in Seoul: 2026-10-31T15:00Z .. 2026-11-30T15:00Z
    await pool.request().query(`UPDATE setting SET value = '2026-12-05T00:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, amber_s, red_s, hold_s, disabled_s, unknown_s, is_final) VALUES
        (${a}, '2026-11-10T00:00:00', 1, 1, 0, 0, 1800, 0, 1800, 0, 0, 0, 1),
        (${a}, '2026-11-11T00:00:00', 1, 0, 0, 0, 0, 0, 0, 0, 0, 3600, 1),
        (${a}, '2026-11-12T00:00:00', 1, 0, 0, 0, 0, 0, 0, 3600, 0, 0, 1),
        (${a}, '2026-11-13T00:00:00', 1, 0, 0, 0, 0, 0, 0, 0, 3600, 0, 1),
        (${b}, '2026-11-20T00:00:00', 1, 1, 0, 0, 3600, 0, 0, 0, 0, 0, 1);
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, resolved_utc, resolved_reason) VALUES
        ('k1', ${a}, 'resolved', 'x', '2026-11-10T00:30:00', '2026-11-10T01:00:00', 'recovered'),
        ('k2', ${a}, 'resolved', 'x', '2026-11-12T00:00:00', '2026-11-12T00:10:00', 'hold_ended'),
        ('k3', ${a}, 'resolved', 'x', '2026-11-29T00:00:00', '2026-12-02T00:00:00', 'recovered'),     -- opened in November, recovered in December (before now)
        ('k4', ${a}, 'resolved', 'x', '2026-10-20T00:00:00', '2026-11-03T00:00:00', 'recovered'),     -- carried in from October
        ('k5', ${b}, 'resolved', 'x', '2026-11-25T00:00:00', DATEADD(day, 30, SYSUTCDATETIME()), 'recovered');   -- "resolved" after the report's time: open as of it`);
    let r = await c.get('/api/v1/reports/monthly?month=2026-11');
    const ra = r.signals.find(x => x.signal_id === a); const rb = r.signals.find(x => x.signal_id === b);
    assert.deepStrictEqual([ra.observed_s, ra.watched_s, ra.coverage, ra.availability], [3600, 7200, 0.5, 0.5], 'hold and off are outside both');
    assert.deepStrictEqual([ra.new_alerts, ra.recovered_alerts, ra.ended_other, ra.still_open, ra.carried_open, ra.mttr_s], [3, 2, 1, 0, 1, (1800 + 3 * 86400) / 2]);
    assert.deepStrictEqual([rb.new_alerts, rb.recovered_alerts, rb.still_open, rb.coverage], [1, 0, 1, 1], 'outcomes as of the report, not by a status written later');
    assert.deepStrictEqual([r.total.new_alerts, r.total.carried_open, r.total.observed_s], [4, 1, 7200]);
    assert.deepStrictEqual([r.history, r.prev, r.next], ['complete', '2026-10', '2026-12']);
    // a signal that was only held or switched off in the month: nothing watched, no ratio — null, not 0, not 100
    const h = await mk('h');
    await q(pool, `INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, hold_s, disabled_s, is_final) VALUES (${h}, '2026-11-15T00:00:00', 1, 0, 0, 0, 0, 1800, 1800, 1)`);
    const rh = (await c.get('/api/v1/reports/monthly?month=2026-11')).signals.find(x => x.signal_id === h);
    assert.deepStrictEqual([rh.watched_s, rh.coverage, rh.availability], [0, null, null]);
    // a resolved alert without a reason is an outcome too ("ended otherwise"): the outcomes add up to the alerts opened
    await q(pool, `INSERT alert (dedup_key, signal_id, status, opened_utc, resolved_utc, resolved_reason) VALUES ('k6', ${h}, 'resolved', '2026-11-16T00:00:00', '2026-11-16T01:00:00', NULL)`);
    r = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.ok(r.signals.every(x => x.new_alerts === x.recovered_alerts + x.ended_other + x.still_open), 'opened = recovered + other + open');
    // what is kept: hourly rows older than hourly_days are purged — a month before that boundary may have lost hours
    await c.put('/api/v1/admin/settings/hourly_days', { value: '1', expected_value: '36500', confirm: { kind: 'delete', before_utc: new Date().toISOString() } });
    r = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.strictEqual(r.history, 'partial', 'before the boundary, but its hours are still there (the purge has not run): not "gone"');
    await q(pool, "DELETE FROM sample_hourly WHERE hour_utc < '2026-12-01'");   // (what the daily purge does)
    assert.strictEqual((await c.get('/api/v1/reports/monthly?month=2026-11')).history, Date.parse('2026-11-30T15:00:00Z') <= Date.now() - 86400e3 ? 'gone' : 'partial');
    await c.put('/api/v1/admin/settings/hourly_days', { value: '36500' });
    // no month asked: the last whole month in the display zone, by the server's clock
    const cur = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    const [cy, cm] = cur.split('-').map(Number); const last = cm === 1 ? `${cy - 1}-12` : `${cy}-${String(cm - 1).padStart(2, '0')}`;
    r = await c.get('/api/v1/reports/monthly');
    assert.deepStrictEqual([r.month, r.next], [last, cur]);
    assert.strictEqual((await c.get(`/api/v1/reports/monthly?month=${cur}`)).next, null, 'nothing after the current month');
    assert.strictEqual(await st(c.get('/api/v1/reports/monthly?month=11-2026')), 400);

    // --- the summary: Amber listed, each problem row with its open alert (who acknowledged it: people only), the verdict
    const t0 = Date.now();
    const state = (id, s, agoMs) => q(pool, `INSERT signal_state (signal_id, state, gray_kind, since_utc) VALUES (${id}, '${s}', ${s === 'gray' ? "'unknown'" : 'NULL'}, DATEADD(millisecond, -${agoMs}, SYSUTCDATETIME()))`);
    const g = await mk('g'); const u = await mk('u');
    await state(h, 'green', 1000); await state(a, 'red', 3 * 3600e3); await state(b, 'amber', 60e3); await state(g, 'green', 1000); await state(u, 'gray', 5000);
    const al = (await q(pool, `INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES ('${a}:${tg.id}:a', ${a}, 'open', SYSUTCDATETIME())`))[0].id;
    await c.post(`/api/v1/alerts/${al}/ack`, {});
    // and the Amber and the unknown one acknowledged too: no list path a wall reads may carry who
    for (const [sid, key] of [[b, 'b'], [u, 'u']]) {
      const x = (await q(pool, `INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES ('${sid}:${tg.id}:${key}', ${sid}, 'open', SYSUTCDATETIME())`))[0].id;
      await c.post(`/api/v1/alerts/${x}/ack`, {});
    }
    const s = await c.get('/api/v1/summary');
    assert.deepStrictEqual([s.red.map(x => x.id), s.amber.map(x => x.id), s.unknown_gray.map(x => x.id)], [[a], [b], [u]]);
    assert.deepStrictEqual(s.red[0].alert, { id: al, severity: 'red', acked: true, ack_by: 'admin' });
    assert.deepStrictEqual([s.amber[0].alert.acked, s.amber[0].alert.ack_by, s.unknown_gray[0].alert.ack_by], [true, 'admin', 'admin']);
    assert.deepStrictEqual([s.verdict.red, s.verdict.amber, s.verdict.unknown, s.verdict.hold, s.verdict.total], [1, 1, 1, 0, 5]);
    assert.ok(Math.abs(Date.parse(s.verdict.oldest_red_since_utc) - (t0 - 3 * 3600e3)) < 60e3);

    // --- a wall account: what its boards show, and never who acknowledged or the alert's number
    const PW = 'wall-password-1234';
    await c.post('/api/v1/admin/boards', { uid: 'w-red', kind: 'board', title: 'red', definition_json: { widgets: [{ id: 'a', kind: 'red_list' }] } });
    await c.post('/api/v1/admin/boards', { uid: 'w-prob', kind: 'board', title: 'problems', definition_json: { widgets: [{ id: 'a', kind: 'problem_list', options: { max: 5 } }] } });
    await c.post('/api/v1/admin/boards', { uid: 'w-table', kind: 'board', title: 'table', definition_json: { widgets: [{ id: 'a', kind: 'signal_table' }] } });
    const user = await c.post('/api/v1/admin/users', { login: 'wall1', role: 'wall', password: PW, wall_board_uid: 'w-red' });
    const wall = await client(app.base, 'wall1', PW);
    let w = await wall.get('/api/v1/summary');
    assert.deepStrictEqual(Object.keys(w).sort(), ['generated_utc', 'platform', 'red', 'verdict']);
    assert.deepStrictEqual(w.red[0].alert, { acked: true }, 'acknowledged — not by whom, no number');
    assert.ok(!JSON.stringify(w).includes('admin'));
    assert.deepStrictEqual(Object.keys(w.verdict).sort(), ['oldest_red_since_utc', 'red'], 'a Red list: the Red count and since when, not the others');
    await c.put(`/api/v1/admin/users/${user.id}`, { wall_board_uid: 'w-prob' });
    w = await wall.get('/api/v1/summary');
    assert.deepStrictEqual(Object.keys(w).sort(), ['amber', 'generated_utc', 'platform', 'red', 'unknown_gray', 'verdict']);
    assert.deepStrictEqual(Object.keys(w.red[0]).sort(), ['alert', 'duration_s', 'id', 'metric', 'name', 'reason_code', 'since_utc', 'target', 'value'], 'the fields a row shows, nothing else (no unit without a value)');
    assert.deepStrictEqual([...w.red, ...w.amber, ...w.unknown_gray].map(x => x.alert), [{ acked: true }, { acked: true }, { acked: true }], 'acknowledged, every one — never by whom');
    await c.post('/api/v1/admin/boards', { uid: 'w-tiles', kind: 'board', title: 'tiles', definition_json: { widgets: [{ id: 'a', kind: 'category_tiles' }] } });
    await c.put(`/api/v1/admin/users/${user.id}`, { wall_board_uid: 'w-tiles' });
    assert.deepStrictEqual(Object.keys((await wall.get('/api/v1/summary')).verdict).sort(), ['amber', 'red', 'unknown'], 'tiles only: the counts it shows, not since when');
    await c.post('/api/v1/admin/boards', { uid: 'w-gray', kind: 'board', title: 'gray', definition_json: { widgets: [{ id: 'a', kind: 'unknown_gray_list' }] } });
    await c.put(`/api/v1/admin/users/${user.id}`, { wall_board_uid: 'w-gray' });
    w = await wall.get('/api/v1/summary');
    assert.deepStrictEqual([Object.keys(w.verdict), w.unknown_gray.map(x => x.alert)], [['unknown'], [{ acked: true }]], 'a list of unknowns: their count only, and no names');
    await c.put(`/api/v1/admin/users/${user.id}`, { wall_board_uid: 'w-table' });
    w = await wall.get('/api/v1/summary');
    assert.deepStrictEqual(Object.keys(w).sort(), ['generated_utc', 'platform', 'verdict'], 'a table of every signal: no lists, the counts it shows anyway (the problem line)');

    // --- the board check: problem_list's options
    for (const options of [{ max: 0 }, { max: 51 }, { max: 'ten' }, { max: null }, [1]]) {
      assert.strictEqual(await st(c.post('/api/v1/admin/boards', { uid: 'w-bad', kind: 'board', title: 'x', definition_json: { widgets: [{ id: 'a', kind: 'problem_list', options }] } })), 400, JSON.stringify(options));
    }
    // a new database's summary board shows the problem list
    const pre = (await c.get('/api/v1/boards/t1-summary')).definition.widgets.map(x => x.kind);
    assert.deepStrictEqual(pre, ['category_tiles', 'problem_list', 'platform_status']);
  } finally { await app.close(); await pool.close(); }
});
