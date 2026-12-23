'use strict';
// T-CONTRACT (query contract v0.1), T-REPORT (monthly report) and the capacity alarm (A7).
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client } = require('./helpers');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const HOUR = 3600e3;
const st = p => p.then(() => 200, e => e.status);

async function signal(pool, name) {
  const cat = (await q(pool, "SELECT id FROM signal_category WHERE code = 'app'"))[0].id;
  const tid = (await q(pool, `INSERT target (name) OUTPUT inserted.id VALUES (N'${name}-t')`))[0].id;
  return (await q(pool, `INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'${name}', ${cat}, ${tid}, 'v')`))[0].id;
}
async function raw(res) { return { status: res.status, body: await res.json(), more: res.headers.get('x-has-more'), next: res.headers.get('x-next-before-id') }; }

test('T-CONTRACT: series, paging, roles', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('contract');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const sid = await signal(pool, 'series');
    const now = Math.floor(Date.now() / HOUR) * HOUR;
    // 3 000 raw rows in the last 30 hours (version 2) and 10 of an older meaning (version 1)
    await pool.request().input('s', sql.Int, sid).input('t0', sql.DateTime2(3), new Date(now - 30 * HOUR)).query(`
      UPDATE signal SET config_version = 2 WHERE id = @s;
      WITH n AS (SELECT TOP (3000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) SELECT @s, DATEADD(second, 36 * i, @t0), 1, 2, i % 10, CASE WHEN i % 50 = 0 THEN 1 ELSE 0 END FROM n;
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) SELECT TOP (10) @s, DATEADD(second, 5, @t0), 1, 1, 999, 0 FROM sys.all_objects;`);
    const base = `/api/v1/signals/${sid}/series`;
    const iso = ms => new Date(ms).toISOString();
    // validation
    for (const [qs, why] of [[`from=${iso(now)}&to=${iso(now)}`, 'from = to'], [`from=${iso(now - 401 * 24 * HOUR)}&to=${iso(now)}`, 'over 400 days'],
      [`from=2026-12-01&to=${iso(now)}`, 'not a UTC time'], [`from=${iso(now - HOUR)}&to=${iso(now)}&step=week`, 'bad step'],
      ['from=2026-02-30T00:00:00Z&to=2026-03-02T00:00:00Z', 'no such date'], ['from=0000-01-01T00:00:00Z&to=0000-01-02T00:00:00Z', 'year out of range']]) {
      assert.strictEqual(await st(c.get(`${base}?${qs}`)), 400, why);
    }
    await assert.rejects(c.get(`${base}?from=${iso(now - 30 * HOUR)}&to=${iso(now)}&step=raw`), e => e.status === 400 && e.body.error === 'too_many_points' && e.body.use === 'hour');
    const longHours = await c.get(`${base}?from=${iso(now - 120 * 24 * HOUR)}&to=${iso(now)}&step=hour`);
    assert.strictEqual(longHours.meta.step, 'hour', 'the limit is on the points answered, not on the span');
    assert.strictEqual(await st(c.get(`/api/v1/signals/999999/series?from=${iso(now - HOUR)}&to=${iso(now)}`)), 404);
    // automatic step: raw while it fits, else hour
    const small = await c.get(`${base}?from=${iso(now - 30 * HOUR)}&to=${iso(now - 29 * HOUR)}`);
    assert.strictEqual(small.meta.step, 'raw');
    assert.strictEqual(small.points.length, 100, '[from, to): 100 samples of the current meaning');
    assert.ok(small.points.every(p => p.v !== 999), 'not the older meaning');
    assert.ok(small.points.every((p, i) => i === 0 || p.t >= small.points[i - 1].t));
    assert.strictEqual(small.meta.config_version, 2);
    const auto = await c.get(`${base}?from=${iso(now - 30 * HOUR)}&to=${iso(now)}`);
    assert.strictEqual(auto.meta.step, 'hour', '3 000 raw points: hourly instead of a refusal');

    // hourly and daily: current meaning only, provisional from the closed boundary, days in display_tz by local start
    await pool.request().query(`UPDATE setting SET value = 'Asia/Kolkata' WHERE [key] = 'display_tz';
      UPDATE setting SET value = '2026-12-01T19:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count, is_final) VALUES
        (${sid}, '2026-12-01T18:00:00', 2, 2, 10, 4, 6, 0, 0, 1),   -- 23:30 IST on the 1st
        (${sid}, '2026-12-01T19:00:00', 2, 1, 7, 7, 7, 1, 0, 0),    -- 00:30 IST on the 2nd, not closed
        (${sid}, '2026-12-01T18:00:00', 1, 5, 500, 100, 100, 0, 0, 1),   -- older meaning
        (${sid}, '2026-12-01T17:00:00', 2, 0, NULL, NULL, NULL, 3, 0, 1)`);
    const hours = await c.get(`${base}?from=2026-12-01T17:00:00Z&to=2026-12-01T20:00:00Z&step=hour`);
    assert.deepStrictEqual(hours.points.map(p => [p.t.slice(11, 16), p.avg, p.ok, p.tf, p.provisional]), [['17:00', null, 0, 3, false], ['18:00', 5, 2, 0, false], ['19:00', 7, 1, 1, true]]);
    assert.strictEqual(hours.meta.display_tz, 'Asia/Kolkata');
    const days = await c.get(`${base}?from=2026-12-01T00:00:00Z&to=2026-12-03T00:00:00Z&step=day`);
    assert.deepStrictEqual(days.points.map(p => [p.t, p.ok, p.provisional]), [['2026-12-01', 2, false], ['2026-12-02', 1, true]], 'the hour starting 23:30 IST is the 1st');

    // transitions: shown only, newest first, keyset pages with headers
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES
      (${sid}, 'gray', 'green', '2026-12-01T00:00:00', 'shown'), (${sid}, 'green', 'red', '2026-12-01T01:00:00', 'shown'), (${sid}, 'red', 'green', '2026-12-01T02:00:00', 'raw'),
      (${sid}, 'red', 'green', '2026-12-01T03:00:00', 'shown'), (${sid}, 'green', 'amber', '2026-12-01T04:00:00', 'shown')`);
    const cookie = c.cookie ? c.cookie() : null;
    const get = async p => raw(await fetch(app.base + p, { headers: { cookie: cookie || await login(app.base) } }));
    const p1 = await get(`/api/v1/signals/${sid}/transitions?limit=3`);
    assert.deepStrictEqual([p1.body.map(x => x.to_state), p1.more], [['amber', 'green', 'red'], 'true']);
    const p2 = await get(`/api/v1/signals/${sid}/transitions?limit=3&before_id=${p1.next}`);
    assert.deepStrictEqual([p2.body.map(x => x.to_state), p2.more, p2.next], [['green'], 'false', null], 'the raw transition is never listed');
    assert.strictEqual((await get(`/api/v1/signals/${sid}/transitions?limit=0`)).status, 400);
    assert.strictEqual((await get(`/api/v1/signals/${sid}/transitions?before_id=abc`)).status, 400);
    assert.strictEqual((await get(`/api/v1/signals/${sid}/transitions?before_id=9223372036854775807`)).status, 200, 'any positive bigint');
    assert.strictEqual((await get(`/api/v1/signals/${sid}/transitions?before_id=9223372036854775808`)).status, 400);

    // alerts: an old open alert stays in the list behind 205 newer resolved ones; resolved are paged
    await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) VALUES ('old', ${sid}, 'open', 'http_5xx', '2026-01-01T00:00:00');
      WITH n AS (SELECT TOP (205) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects)
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, resolved_utc, resolved_reason) SELECT CONCAT('r', i), ${sid}, 'resolved', 'http_5xx', SYSUTCDATETIME(), SYSUTCDATETIME(), 'recovered' FROM n`);
    const a1 = await get('/api/v1/alerts');
    assert.strictEqual(a1.body[0].dedup_key, 'old', 'the active queue first, however old');
    assert.deepStrictEqual([a1.body.length, a1.more], [201, 'true']);
    assert.ok(a1.body[1].resolved_reason === 'recovered' && a1.body[1].signal_name === 'series');
    const a2 = await get(`/api/v1/alerts?before_id=${a1.next}`);
    assert.deepStrictEqual([a2.body.length, a2.body.some(x => x.dedup_key === 'old'), a2.more], [5, false, 'false'], 'next pages: resolved only');
    assert.deepStrictEqual((await get('/api/v1/alerts?status=active')).body.map(x => x.dedup_key), ['old']);
    assert.strictEqual((await get('/api/v1/alerts?status=closed')).status, 400);

    // roles: the wall account reads its board, not series or reports
    await c.post('/api/v1/admin/users', { login: 'w1', role: 'wall', password: 'wall-pass-12345' });
    await c.post('/api/v1/admin/users', { login: 'v1', role: 'viewer', password: 'view-pass-12345' });
    const w = await client(app.base, 'w1', 'wall-pass-12345'); const v = await client(app.base, 'v1', 'view-pass-12345');
    assert.strictEqual(await st(w.get(`${base}?from=${iso(now - HOUR)}&to=${iso(now)}`)), 403);
    assert.strictEqual(await st(w.get('/api/v1/reports/monthly?month=2026-11')), 403);
    assert.strictEqual(await st(v.get(`${base}?from=${iso(now - HOUR)}&to=${iso(now)}`)), 200);
  } finally { await app.close(); await pool.close(); }

  async function login(b) {
    const r = await fetch(`${b}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin', password: require('./helpers').ADMIN_PW }) });
    return r.headers.get('set-cookie').split(';')[0];
  }
});

test('T-CONTRACT v0.2: states through a range, series meta (signal, thresholds, earlier meaning)', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('contract2');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const sid = await signal(pool, 'band');
    const S = `/api/v1/signals/${sid}/states`;
    // two changes share 03:00; one raw row; hold and disabled (of rows whose times and ids disagree: t-e1)
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, reason_code, kind) VALUES
      (${sid}, 'gray', 'green', NULL, '2026-11-30T23:00:00', NULL, 'shown'),
      (${sid}, 'green', 'red', NULL, '2026-12-01T01:00:00', 'threshold', 'shown'),
      (${sid}, 'red', 'green', NULL, '2026-12-01T02:00:00', NULL, 'raw'),
      (${sid}, 'red', 'amber', NULL, '2026-12-01T03:00:00', NULL, 'shown'),
      (${sid}, 'amber', 'gray', 'hold', '2026-12-01T03:00:00', 'maintenance', 'shown'),
      (${sid}, 'gray', 'gray', 'unknown', '2026-12-01T04:00:00', 'signal_disabled', 'shown'),
      (${sid}, 'gray', 'gray', 'unknown', '2026-12-01T05:00:00', 'stale', 'shown'),
      (${sid}, 'gray', 'green', NULL, '2026-12-01T06:00:00', NULL, 'shown')`);
    const a = await c.get(`${S}?from=2026-12-01T00:00:00Z&to=2026-12-01T06:00:00Z`);
    assert.deepStrictEqual([a.start.key, a.meta.truncated], ['green', false], 'the state at from: the last shown change before it');
    assert.deepStrictEqual(a.changes.map(x => [x.at_utc.slice(11, 13), x.key]), [['01', 'red'], ['03', 'amber'], ['03', 'hold'], ['04', 'disabled'], ['05', 'unknown']],
      'by time then id, no raw row, [from, to): the 06:00 change is outside; hold and off have their own key');
    const edge = await c.get(`${S}?from=2026-12-01T01:00:00Z&to=2026-12-01T03:00:00Z`);
    assert.deepStrictEqual([edge.start.key, edge.changes.map(x => x.key)], ['green', ['red']], 'a change exactly at from is a change, one exactly at to is not');
    const none = await c.get(`${S}?from=2026-11-01T00:00:00Z&to=2026-11-02T00:00:00Z`);
    assert.deepStrictEqual([none.start, none.changes], [null, []], 'before the first record: no state, not a guess');
    // nothing after the database's now; a range wholly in the future is empty
    const dbNow = new Date((await q(pool, 'SELECT SYSUTCDATETIME() AS n'))[0].n).getTime(); const rel = ms => new Date(dbNow + ms).toISOString();
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${sid}, 'green', 'amber', '${rel(-1800e3)}', 'shown'), (${sid}, 'amber', 'red', '${rel(1800e3)}', 'shown')`);
    const fut = await c.get(`${S}?from=${rel(-3600e3)}&to=${rel(86400e3)}`);
    assert.ok(Date.parse(fut.meta.as_of_utc) >= dbNow && Date.parse(fut.meta.as_of_utc) < Date.parse(fut.meta.to));
    assert.deepStrictEqual([fut.start.key, fut.changes.map(x => x.key)], ['green', ['amber']], 'a change dated after now is not answered');
    const ahead = await c.get(`${S}?from=${rel(3600e3)}&to=${rel(7200e3)}`);
    assert.deepStrictEqual([ahead.start, ahead.changes], [null, []], 'a range wholly after now: no state, also not the one dated before its start');
    await pool.request().query(`DELETE state_transition WHERE signal_id = ${sid} AND at_utc > '2026-12-02'`);
    // 2 000 fit; 2 001: the latest 2 000, truncated, and no made-up start
    const cap = await signal(pool, 'cap');
    const fill = n => pool.request().query(`WITH n AS (SELECT TOP (${n}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) SELECT ${cap}, 'green', CASE WHEN i % 2 = 0 THEN 'green' ELSE 'red' END, DATEADD(second, i, '2026-12-02T00:00:00'), 'shown' FROM n`);
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${cap}, 'gray', 'amber', '2026-12-01T00:00:00', 'shown')`);
    await fill(2000);
    const C = `/api/v1/signals/${cap}/states?from=2026-12-02T00:00:00Z&to=2026-12-03T00:00:00Z`;
    const full = await c.get(C);
    assert.deepStrictEqual([full.changes.length, full.meta.truncated, full.start.key], [2000, false, 'amber']);
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${cap}, 'green', 'amber', '2026-12-02T12:00:00', 'shown')`);
    const cut = await c.get(C);
    assert.deepStrictEqual([cut.changes.length, cut.meta.truncated, cut.start, cut.changes[1999].key, cut.changes[0].at_utc.slice(11, 19)], [2000, true, null, 'amber', '00:00:02']);
    // validation and roles as for the series
    assert.strictEqual(await st(c.get(`${S}?from=2026-12-01&to=2026-12-02T00:00:00Z`)), 400);
    assert.strictEqual(await st(c.get(`${S}?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z`)), 400);
    assert.strictEqual(await st(c.get('/api/v1/signals/999999/states?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z')), 404);
    await c.post('/api/v1/admin/users', { login: 'w2', role: 'wall', password: 'wall-pass-12345' });
    const w = await client(app.base, 'w2', 'wall-pass-12345');
    assert.strictEqual(await st(w.get(`${S}?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`)), 403);

    // series meta: the signal (also when switched off), today's thresholds, an earlier meaning in the range
    const R = `/api/v1/signals/${sid}/series?from=2026-12-01T00:00:00Z&to=2026-12-01T06:00:00Z`;
    const m0 = (await c.get(R)).meta;
    assert.deepStrictEqual([m0.policy, m0.earlier_version_in_range, m0.signal], [null, false, { name: 'band', target: 'band-t', category: 'app', category_name: 'App', unit: null, enabled: true, stale_after_s: 300, gap_after_s: 300 }]);
    await pool.request().query(`INSERT rag_policy (signal_id, direction, amber_on, red_on, inclusive) VALUES (${sid}, 'low', 20, 5, 0);
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count, is_final) VALUES (${sid}, '2026-12-01T02:00:00', 1, 1, 1, 1, 1, 0, 0, 1);
      UPDATE signal SET config_version = 2, enabled = 0, unit = N'ms' WHERE id = ${sid}`);
    const m1 = (await c.get(R)).meta;
    assert.deepStrictEqual([m1.policy.direction, m1.policy.amber_on, m1.policy.red_on, m1.policy.inclusive, typeof m1.policy.updated_utc], ['low', 20, 5, false, 'string']);
    assert.deepStrictEqual([m1.earlier_version_in_range, m1.signal.enabled, m1.signal.unit, m1.points], [true, false, 'ms', 0]);
    assert.strictEqual((await c.get(`/api/v1/signals/${sid}/series?from=2026-12-01T03:00:00Z&to=2026-12-01T06:00:00Z`)).meta.earlier_version_in_range, false, 'only when the range holds such values');
    await pool.request().query(`UPDATE sample_hourly SET ok_count = 0, value_sum = NULL, value_min = NULL, value_max = NULL, green_s = 3600 WHERE signal_id = ${sid} AND config_version = 1`);
    assert.strictEqual((await c.get(R)).meta.earlier_version_in_range, false, 'a row that only carries state seconds is not earlier data');
  } finally { await app.close(); await pool.close(); }
});

test('T-REPORT: monthly report in the display time zone', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('report');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const a = await signal(pool, 'rep-a'); const b = await signal(pool, 'rep-b');
    // Asia/Seoul: the hour 2026-10-31T15:00Z is 1 Nov 00:00 KST (November); 2026-11-30T15:00Z is 1 Dec (December)
    await pool.request().query(`UPDATE setting SET value = '2026-12-05T00:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, red_s, hold_s, disabled_s, unknown_s, is_final) VALUES
        (${a}, '2026-10-31T14:00:00', 1, 1, 0, 0, 3600, 0, 0, 0, 0, 1),   -- October
        (${a}, '2026-10-31T15:00:00', 1, 1, 0, 0, 3600, 0, 0, 0, 0, 1),
        (${a}, '2026-11-10T00:00:00', 1, 1, 0, 0, 1800, 1800, 0, 0, 0, 1),
        (${a}, '2026-11-11T00:00:00', 1, 0, 0, 0, 0, 0, 3600, 0, 0, 1),
        (${a}, '2026-11-12T00:00:00', 1, 0, 0, 0, 0, 0, 0, 3600, 0, 1),
        (${a}, '2026-11-13T00:00:00', 1, 0, 0, 0, 0, 0, 0, 0, 3600, 1),
        (${a}, '2026-11-30T15:00:00', 1, 1, 0, 0, 0, 3600, 0, 0, 0, 1),   -- December
        (${b}, '2026-11-20T00:00:00', 1, 0, 0, 0, 0, 0, 3600, 0, 0, 1);    -- only held
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, resolved_utc, resolved_reason) VALUES
        ('a1', ${a}, 'resolved', 'http_5xx', '2026-11-10T00:30:00', '2026-11-10T01:00:00', 'recovered'),
        ('a2', ${a}, 'resolved', 'http_5xx', '2026-10-31T15:30:00', '2026-10-31T16:00:00', 'key_changed'),
        ('a3', ${a}, 'resolved', 'http_5xx', '2026-11-30T15:30:00', '2026-11-30T16:00:00', 'recovered');`);
    const r = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.deepStrictEqual([r.display_tz, r.from_utc, r.to_utc, r.provisional], ['Asia/Seoul', '2026-10-31T15:00:00.000Z', '2026-11-30T15:00:00.000Z', false]);
    const ra = r.signals.find(x => x.signal_id === a); const rb = r.signals.find(x => x.signal_id === b);
    assert.deepStrictEqual(ra.seconds, { green: 5400, amber: 0, red: 1800, unknown: 3600, hold: 3600, disabled: 3600 }, 'local month: the 15:00Z hour on 31 Oct is in, on 30 Nov is out');
    assert.strictEqual(ra.availability, 0.75, '(green + amber) / (green + amber + red): hold, off and unknown outside');
    assert.strictEqual(ra.unknown_share, 3600 / 10800);
    assert.deepStrictEqual([ra.new_alerts, ra.recovered_alerts, ra.mttr_s], [2, 1, 1800], 'opened in the local month; mean time to recover over "recovered" only');
    assert.deepStrictEqual([rb.availability, rb.unknown_share, rb.seconds.hold], [null, null, 3600], 'held all month: no ratio, not 0 or 100 %');
    assert.strictEqual(r.total.availability, 0.75);
    assert.strictEqual(r.categories.find(x => x.key === 'app').seconds.hold, 7200);
    // hours after the closed boundary are computed by the rule that closes them: the shown history, and unknown where no
    // sample was stored (A's last hour). The state at the boundary is the one written last (B's two rows disagree in time
    // and id, as after a clock that was set back: the Red of 12:00 was overruled by the Green written after it)
    await pool.request().query(`UPDATE setting SET value = '2026-11-25T00:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${b}, 'gray', 'red', '2026-11-24T12:00:00', 'shown');
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${b}, 'gray', 'green', '2026-11-24T00:00:00', 'shown');
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${a}, 'gray', 'green', '2026-11-26T00:00:00', 'shown');
      WITH h AS (SELECT TOP (135) DATEADD(hour, ROW_NUMBER() OVER (ORDER BY (SELECT 1)) - 1, '2026-11-25T00:00:00') AS h FROM sys.all_columns)
      INSERT bucket_state (signal_id, hour_utc, config_version, is_final, max_seq) SELECT s.id, h.h, 1, 0, 1 FROM h CROSS JOIN (VALUES (${a}), (${b})) s(id) WHERE s.id = ${b} OR h.h < '2026-11-30T14:00:00'`);
    const open = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.strictEqual(open.provisional, true, 'hours not closed yet');
    assert.strictEqual(open.signals.find(x => x.signal_id === a).seconds.green, 5400 + 110 * 3600, 'A: Green from 26 Nov to the last hour of the local month');
    assert.strictEqual(open.signals.find(x => x.signal_id === a).seconds.unknown, 3600 + 3600, 'A: the hour without a sample');
    assert.strictEqual(open.signals.find(x => x.signal_id === b).seconds.green, 135 * 3600, 'B: Green (written last) from the boundary');
    await pool.request().query(`UPDATE setting SET value = '2026-12-05T00:00:00Z' WHERE [key] = 'finalized_before_utc'; DELETE FROM state_transition`);
    // the current month is provisional, its open hours come from the shown history
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${a}, 'red', 'green', '2026-12-04T00:00:00', 'shown');
      INSERT bucket_state (signal_id, hour_utc, config_version, is_final, max_seq) VALUES (${a}, '2026-12-05T00:00:00', 1, 0, 1)`);
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    const cur = await c.get(`/api/v1/reports/monthly?month=${month}`);
    assert.strictEqual(cur.provisional, true);
    if (month === '2026-12') assert.ok(cur.signals.find(x => x.signal_id === a).seconds.green > 0, 'hours after the closed boundary counted from the history');
    assert.strictEqual(await st(c.get('/api/v1/reports/monthly?month=2099-01')), 400);
    assert.strictEqual(await st(c.get('/api/v1/reports/monthly?month=2026-13')), 400);
    assert.strictEqual(await st(c.get('/api/v1/reports/monthly?month=0099-01')), 400);
    // an hour of the month still being finalized: the month is provisional
    await pool.request().query("UPDATE setting SET value = '2026-11-20T00:00:00Z' WHERE [key] = 'finalize_pending_utc'");
    assert.strictEqual((await c.get('/api/v1/reports/monthly?month=2026-11')).provisional, true);
    await pool.request().query("UPDATE setting SET value = '' WHERE [key] = 'finalize_pending_utc'");
    // a site signal in the platform category is an ordinary signal: in the report and in the rollup
    const pcat = (await q(pool, "SELECT id FROM signal_category WHERE code = 'platform'"))[0].id;
    const ptg = (await q(pool, "INSERT target (name) OUTPUT inserted.id VALUES (N'site-platform')"))[0].id;
    const ps = (await q(pool, `INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'site queue', ${pcat}, ${ptg}, 'self')`))[0].id;
    await pool.request().query(`INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, is_final) VALUES (${ps}, '2026-11-15T00:00:00', 1, 1, 0, 0, 3600, 1)`);
    assert.ok((await c.get('/api/v1/reports/monthly?month=2026-11')).signals.some(x => x.signal_id === ps));
    assert.ok(!(await c.get('/api/v1/reports/monthly?month=2026-11')).signals.some(x => x.signal_id === app.engine.selfSignalId || x.signal_id === app.engine.capSignalId));
  } finally { await app.close(); await pool.close(); }
});

test('Capacity: Amber at 70 % of the Express limit, never Red; not Express or unreadable is Gray; the platform state is its own', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('capacity');
  let clock = Date.now();
  const app = await startApp(pool, { now: () => new Date(clock) });
  const query0 = sql.Request.prototype.query; let fake = null;
  sql.Request.prototype.query = function (text, ...a) {
    if (fake && /EngineEdition/.test(text)) return fake === 'fail' ? Promise.reject(Object.assign(new Error('denied'), { number: 229 })) : Promise.resolve({ recordset: [fake], rowsAffected: [1] });
    return query0.call(this, text, ...a);
  };
  try {
    const c = await client(app.base);
    const capOf = async () => (await c.get('/api/v1/summary')).platform.capacity;
    const step = async f => { fake = f; clock += HOUR; await app.engine.runCycle({ force: true }); };
    await step({ ed: 3, bytes: 1e9 });
    assert.deepStrictEqual([(await capOf()).state, (await capOf()).reason_code, (await capOf()).pct], ['gray', 'not_express', null]);
    await step({ ed: 4, bytes: 0.5 * 10 * 1024 ** 3 });
    assert.deepStrictEqual([(await capOf()).state, (await capOf()).pct], ['green', 50]);
    await step({ ed: 4, bytes: 0.7 * 10 * 1024 ** 3 });
    assert.strictEqual((await capOf()).state, 'amber', 'Amber from 70 %');
    await step({ ed: 4, bytes: 0.95 * 10 * 1024 ** 3 });
    assert.strictEqual((await capOf()).state, 'amber', 'never Red');
    const s = await c.get('/api/v1/summary');
    assert.notStrictEqual(s.platform.state, 'amber', 'the platform state is the self signal, not capacity');
    await step('fail');
    assert.ok(!(await c.get('/api/v1/signals')).some(x => x.id === app.engine.capSignalId), 'not in the signal list either');
    const s2 = await c.get('/api/v1/summary');
    assert.ok(!s2.unknown_gray.some(x => x.id === app.engine.capSignalId), 'Gray capacity is not in the site lists');
    assert.deepStrictEqual([(await capOf()).state, (await capOf()).reason_code, (await capOf()).pct], ['gray', 'capacity_query_failed', null]);
    // measured once an hour, not every cycle
    fake = { ed: 4, bytes: 0.1 * 10 * 1024 ** 3 }; clock += 60e3; await app.engine.runCycle({ force: true });
    assert.strictEqual((await capOf()).reason_code, 'capacity_query_failed');
    assert.strictEqual((await q(pool, "SELECT COUNT(*) AS n FROM alert"))[0].n, 0, 'an alarm, not an alert');
  } finally { sql.Request.prototype.query = query0; await app.close(); await pool.close(); }
});

test('Capacity: the runtime login can read the data file size it measures', { skip: skipNoDb }, async () => {
  const { runtimeLogin } = require('./helpers');
  const sa = await freshDb('cap_rt');
  const rt = await runtimeLogin('cap_rt', 'mmp_t_cap_rt');
  const pool = await rt.pool();
  try {
    const r = (await q(pool, "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS ed, (SELECT SUM(CAST(size AS bigint)) * 8192 FROM sys.database_files WHERE type_desc = 'ROWS') AS bytes"))[0];
    assert.ok(Number(r.bytes) > 0 && Number.isInteger(r.ed));
  } finally { await pool.close(); await sa.close(); }
});
