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
    // hours after the closed boundary come from the shown history; the state at the boundary is the latest transition
    // by time (B's two rows are inserted out of order: the later one has the lower id)
    await pool.request().query(`UPDATE setting SET value = '2026-11-25T00:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${b}, 'gray', 'red', '2026-11-24T12:00:00', 'shown');
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${b}, 'gray', 'green', '2026-11-24T00:00:00', 'shown');
      INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${a}, 'gray', 'green', '2026-11-26T00:00:00', 'shown');`);
    const open = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.strictEqual(open.provisional, true, 'hours not closed yet');
    assert.strictEqual(open.signals.find(x => x.signal_id === a).seconds.green, 5400 + 111 * 3600, 'A: Green from 26 Nov to the end of the local month');
    assert.strictEqual(open.signals.find(x => x.signal_id === b).seconds.red, 135 * 3600, 'B: Red (latest by time) from the boundary');
    await pool.request().query(`UPDATE setting SET value = '2026-12-05T00:00:00Z' WHERE [key] = 'finalized_before_utc'; DELETE FROM state_transition`);
    // the current month is provisional, its open hours come from the shown history
    await pool.request().query(`INSERT state_transition (signal_id, from_state, to_state, at_utc, kind) VALUES (${a}, 'red', 'green', '2026-12-04T00:00:00', 'shown')`);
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
  const rt = await runtimeLogin('cap_rt', 'ems_t_cap_rt');
  const pool = await rt.pool();
  try {
    const r = (await q(pool, "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS ed, (SELECT SUM(CAST(size AS bigint)) * 8192 FROM sys.database_files WHERE type_desc = 'ROWS') AS bytes"))[0];
    assert.ok(Number(r.bytes) > 0 && Number.isInteger(r.ed));
  } finally { await pool.close(); await sa.close(); }
});
