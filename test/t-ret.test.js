'use strict';
// T-RET: synthetic raw samples over ~37 days (KST midnights and two month ends) -> retention job.
// Raw rows outside raw_days are deleted (in batches), the hourly rollup matches the raw data (min/max/avg/count/failures),
// transitions are untouched, storage stays UTC and daily aggregates use Asia/Seoul dates.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, sleep } = require('./helpers');
const { rollup, purge, createMaintenance, daily, localParts } = require('../src/server/retention');
const { settings } = require('../src/server/engine');

const HOUR = 3600e3, DAY = 24 * HOUR;
const START = new Date('2026-10-25T00:00:00Z');
const NOW = new Date('2026-11-30T18:30:00Z');          // 2026-12-01 03:30 KST: right after the month end, at retention_hour_local
const STEP_MIN = 10;
const N = Math.floor((NOW - START) / (STEP_MIN * 60e3));
const gen = i => (i % 7 === 3 ? { q: 'target_fail', v: null } : i % 11 === 5 ? { q: 'collector_fail', v: null } : { q: 'ok', v: i % 100 });

test('T-RET: purge, rollup and KST daily aggregates', { skip: skipNoDb }, async () => {
  const pool = await freshDb('ret');
  try {
    const cat = (await pool.request().query("SELECT id FROM signal_category WHERE code = 'app'")).recordset[0].id;
    const tid = (await pool.request().query("INSERT target (name) OUTPUT inserted.id VALUES (N'synthetic-ret')")).recordset[0].id;
    const sid = (await pool.request().input('c', cat).input('t', tid).query("INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'ret metric', @c, @t, 'v')")).recordset[0].id;
    await pool.request().input('s', sql.Int, sid).input('st', sql.DateTime2(3), START).input('n', sql.Int, N).query(`
      WITH n AS (SELECT TOP (@n) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
      INSERT sample_raw (signal_id, ts_utc, value, quality, reason_code)
      SELECT @s, DATEADD(minute, ${STEP_MIN} * i, @st),
        CASE WHEN i % 7 = 3 OR i % 11 = 5 THEN NULL ELSE CAST(i % 100 AS float) END,
        CASE WHEN i % 7 = 3 THEN 'target_fail' WHEN i % 11 = 5 THEN 'collector_fail' ELSE 'ok' END,
        CASE WHEN i % 7 = 3 THEN 'http_5xx' WHEN i % 11 = 5 THEN 'sql_syntax' END FROM n`);
    // transitions (one older than raw_days) and old heartbeats
    const trs = [['gray', 'green', '2026-10-25T00:00:00Z'], ['green', 'red', '2026-11-30T14:30:00Z'], ['red', 'green', '2026-11-30T15:15:00Z']];
    for (const [f, t, at] of trs) await pool.request().input('s', sid).input('f', f).input('t', t).input('a', sql.DateTime2(3), new Date(at))
      .query("INSERT state_transition (signal_id, from_state, to_state, at_utc, quality) VALUES (@s, @f, @t, @a, 'ok')");
    for (const at of [new Date(NOW - 10 * DAY), new Date(NOW - HOUR)]) await pool.request().input('a', sql.DateTime2(3), at)
      .query("INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (@a, 10, 1, 0, 0, @a, 0)");
    await pool.request().query("UPDATE setting SET value = '200' WHERE [key] = 'retention_batch'");

    // expected hourly rows from the generator (all complete hours before NOW)
    const want = new Map();
    for (let i = 0; i < N; i++) {
      const ts = START.getTime() + i * STEP_MIN * 60e3;
      const h = Math.floor(ts / HOUR) * HOUR;
      if (h >= Math.floor(NOW / HOUR) * HOUR) continue;
      const g = gen(i);
      const w = want.get(h) || { min: null, max: null, sum: 0, ok: 0, count: 0, tf: 0, cf: 0 };
      w.count++;
      if (g.q === 'target_fail') w.tf++; else if (g.q === 'collector_fail') w.cf++;
      else { w.ok++; w.sum += g.v; w.min = w.min == null ? g.v : Math.min(w.min, g.v); w.max = w.max == null ? g.v : Math.max(w.max, g.v); }
      want.set(h, w);
    }

    // retention runs from the maintenance tick at 03:xx KST, once per local date
    assert.deepStrictEqual(localParts(NOW, 'Asia/Seoul'), { date: '2026-12-01', hour: 3 });
    const events = [];
    const tick = createMaintenance({ pool, log: e => events.push(e), now: () => NOW, settleMs: 0 });
    await sleep(300);   // rows written in the last few ms wait for the next rollup
    await tick(await settings(pool));
    await tick(await settings(pool));
    assert.strictEqual(events.filter(e => e.event === 'purge').length, 1, 'purge once per local date');
    const purgeEv = events.find(e => e.event === 'purge');
    assert.strictEqual(purgeEv.local_date, '2026-12-01');

    // raw: nothing older than raw_days (30, whole hours), everything newer kept
    const cutoff = new Date(Math.floor((NOW - 30 * DAY) / HOUR) * HOUR);
    const raw = (await pool.request().input('c', sql.DateTime2(3), cutoff).query('SELECT SUM(CASE WHEN ts_utc < @c THEN 1 ELSE 0 END) AS old, COUNT(*) AS n FROM sample_raw')).recordset[0];
    assert.strictEqual(raw.old, 0);
    let keep = 0; for (let i = 0; i < N; i++) if (START.getTime() + i * STEP_MIN * 60e3 >= cutoff.getTime()) keep++;
    assert.strictEqual(raw.n, keep);
    assert.strictEqual(purgeEv.sample_raw, N - keep, 'deleted in batches of 200');
    assert.strictEqual(purgeEv.heartbeat, 1);

    // hourly rollup matches the generator for every hour (including the purged days)
    const hourly = (await pool.request().input('s', sid).query('SELECT * FROM sample_hourly WHERE signal_id = @s ORDER BY hour_utc')).recordset;
    assert.strictEqual(hourly.length, want.size);
    for (const r of hourly) {
      const w = want.get(new Date(r.hour_utc).getTime());
      assert.ok(w, `unexpected hour ${r.hour_utc.toISOString()}`);
      assert.deepStrictEqual([r.count, r.target_fail_count, r.collector_fail_count, r.min_value, r.max_value], [w.count, w.tf, w.cf, w.min, w.max], r.hour_utc.toISOString());
      assert.ok(Math.abs(r.avg_value - w.sum / w.ok) < 1e-9);
      const secs = JSON.parse(r.state_seconds_json);
      assert.strictEqual(Object.values(secs).reduce((a, b) => a + b, 0), 3600, 'state seconds cover the hour');
    }
    const h1430 = hourly.find(r => r.hour_utc.toISOString() === '2026-11-30T14:00:00.000Z');
    assert.deepStrictEqual(JSON.parse(h1430.state_seconds_json), { green: 1800, red: 1800 });
    const h1500 = hourly.find(r => r.hour_utc.toISOString() === '2026-11-30T15:00:00.000Z');
    assert.deepStrictEqual(JSON.parse(h1500.state_seconds_json), { red: 900, green: 2700 });

    // transitions untouched, including the one older than raw_days
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM state_transition')).recordset[0].n, trs.length);

    // daily by KST date: 15:00Z is local midnight
    const days = await daily(pool, sid);
    const byDate = Object.fromEntries(days.map(d => [d.local_date, d]));
    const sumHours = (fromIso, toIso) => [...want].filter(([h]) => h >= Date.parse(fromIso) && h < Date.parse(toIso)).reduce((a, [, w]) => a + w.count, 0);
    assert.strictEqual(byDate['2026-11-30'].count, sumHours('2026-11-29T15:00:00Z', '2026-11-30T15:00:00Z'));
    assert.strictEqual(byDate['2026-11-01'].count, sumHours('2026-10-31T15:00:00Z', '2026-11-01T15:00:00Z'), 'Oct/Nov month end on the KST date');
    assert.strictEqual(byDate['2026-11-01'].count, 24 * 6);
    assert.strictEqual(byDate['2026-12-01'].count, sumHours('2026-11-30T15:00:00Z', '2026-12-01T15:00:00Z'), 'Nov/Dec month end');
    assert.strictEqual(days[0].local_date, '2026-10-25');
    // storage is UTC: a known raw row keeps its UTC timestamp
    const last = (await pool.request().input('s', sid).query('SELECT TOP (1) ts_utc FROM sample_raw WHERE signal_id = @s ORDER BY ts_utc DESC')).recordset[0];
    assert.strictEqual(last.ts_utc.toISOString(), new Date(START.getTime() + (N - 1) * STEP_MIN * 60e3).toISOString());
    // running rollup again changes nothing
    assert.deepStrictEqual(await rollup(pool, NOW, { settleMs: 0 }), { hours: 0, rows: 0 });
    const again = await purge(pool, await settings(pool), NOW, { settleMs: 0 });
    assert.deepStrictEqual(again, { sample_raw: 0, sample_hourly: 0, heartbeat: 0 });
  } finally { await pool.close(); }
});

// Review fix 1: progress is per hour, late samples are never lost, raw is deleted only once it is in the rollup,
// and zero/too-small retention settings are refused.
test('T-RET: interrupted rollup, late samples, verified purge, zero settings', { skip: skipNoDb }, async () => {
  const { startApp, client } = require('./helpers');
  const pool = await freshDb('ret2');
  const app = await startApp(pool);
  try {
    const cat = (await pool.request().query("SELECT id FROM signal_category WHERE code = 'app'")).recordset[0].id;
    const tid = (await pool.request().query("INSERT target (name) OUTPUT inserted.id VALUES (N'synthetic-ret2')")).recordset[0].id;
    const sig = [];
    for (const m of ['a', 'b']) sig.push((await pool.request().input('c', cat).input('t', tid).input('m', m).query('INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (@m, @c, @t, @m)')).recordset[0].id);
    const NOW2 = new Date(Math.floor(Date.now() / HOUR) * HOUR + 10 * 60e3);
    const H = k => new Date(Math.floor(NOW2 / HOUR) * HOUR - (50 - k) * HOUR);   // H(0)..H(4): two days back
    const put = async (s, ts, v, q = 'ok') => pool.request().input('s', sql.Int, s).input('t', sql.DateTime2(3), ts).input('v', sql.Float, v).input('q', q)
      .query('INSERT sample_raw (signal_id, ts_utc, value, quality) VALUES (@s, @t, @v, @q)');
    // a late row lands well clear of the rollups around it: database sessions can differ by a few ms in SYSUTCDATETIME
    const putLate = async (...a) => { await sleep(300); await put(...a); await sleep(300); };
    const SETTLE = { settleMs: 150 };
    for (let k = 0; k < 5; k++) for (const s of sig) for (let j = 0; j < 6; j++) await put(s, new Date(H(k).getTime() + j * 10 * 60e3), k * 10 + j);
    await sleep(300);
    const hourly = async (s, h) => (await pool.request().input('s', s).input('h', sql.DateTime2(0), h).query('SELECT * FROM sample_hourly WHERE signal_id = @s AND hour_utc = @h')).recordset[0];
    const mark = async k => (await pool.request().input('k', k).query('SELECT value FROM setting WHERE [key] = @k')).recordset[0].value;

    // 1. the rollup dies while writing hour H(2) (signal a written, b fails): nothing of H(2) stays, progress stops before it
    await pool.request().batch(`CREATE TRIGGER t_fail_hourly ON sample_hourly AFTER INSERT AS
      IF EXISTS (SELECT 1 FROM inserted WHERE hour_utc = '${H(2).toISOString().slice(0, 19)}' AND signal_id = ${sig[1]}) THROW 50000, 'test: rollup interrupted', 1;`);
    await assert.rejects(rollup(pool, NOW2, SETTLE), /rollup interrupted/);
    assert.strictEqual(new Date(await mark('rollup_hour_utc')).getTime(), H(2).getTime(), 'progress stops at the failed hour');
    assert.strictEqual(await hourly(sig[0], H(2)), undefined, 'the half-written hour was rolled back');
    assert.ok(await hourly(sig[1], H(1)), 'hours before it are kept');
    assert.strictEqual(await mark('rollup_mark_utc'), '', 'ingest mark not advanced');
    await pool.request().batch('DROP TRIGGER t_fail_hourly');
    await rollup(pool, NOW2, SETTLE);
    for (let k = 0; k < 5; k++) for (const s of sig) assert.strictEqual((await hourly(s, H(k))).count, 6, `hour ${k} complete after resuming`);

    // 2. late sample for a rolled hour whose raw is still there -> that hour is recomputed
    await putLate(sig[0], new Date(H(1).getTime() + 59 * 60e3), 99);
    const r2 = await rollup(pool, NOW2, SETTLE);
    assert.strictEqual(r2.late, 1);
    const h1 = await hourly(sig[0], H(1));
    assert.deepStrictEqual([h1.count, h1.max_value], [7, 99]);

    // 3. purge deletes only raw rows that are in the rollup: a row that arrived after the mark survives
    await putLate(sig[1], new Date(H(3).getTime() + 59 * 60e3), 500);
    const p = await purge(pool, { raw_days: '1', hourly_days: '730', heartbeat_days: '7', retention_batch: '100' }, NOW2, { settleMs: 3600e3 });
    assert.strictEqual(p.sample_raw, 5 * 6 * 2 + 1, 'all rolled rows of the purged hours deleted');
    const left = (await pool.request().query('SELECT signal_id, value FROM sample_raw')).recordset;
    assert.deepStrictEqual(left.map(r => [r.signal_id, r.value]), [[sig[1], 500]], 'the row not yet in the rollup is kept');
    assert.strictEqual((await hourly(sig[1], H(3))).count, 6);

    // 4. late rows in purged hours are merged into the hourly row (not recomputed from the remaining raw) and then removed
    await putLate(sig[0], new Date(H(0).getTime() + 30 * 60e3), null, 'target_fail');
    const r4 = await rollup(pool, NOW2, SETTLE);
    assert.strictEqual(r4.late, 2);
    const h3 = await hourly(sig[1], H(3));
    assert.deepStrictEqual([h3.count, h3.min_value, h3.max_value], [7, 30, 500]);
    assert.ok(Math.abs(h3.avg_value - (30 + 31 + 32 + 33 + 34 + 35 + 500) / 7) < 1e-9, 'average weighted by ok samples');
    const h0 = await hourly(sig[0], H(0));
    assert.deepStrictEqual([h0.count, h0.target_fail_count, h0.min_value, h0.max_value], [7, 1, 0, 5]);
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM sample_raw')).recordset[0].n, 0, 'merged late rows removed with the merge');
    assert.deepStrictEqual(await rollup(pool, NOW2, SETTLE), { hours: 0, rows: 0 }, 'nothing counted twice');

    // 5. zero settings: refused by the API; a value written around the API is clamped (no loop, current hour kept)
    const c = await client(app.base);
    for (const [k, v] of [['raw_days', '0'], ['retention_batch', '0'], ['retention_batch', '50'], ['hourly_days', '0'], ['heartbeat_days', '0'], ['retention_hour_local', '24'], ['rollup_mark_utc', '2026-01-01T00:00:00Z']]) {
      await assert.rejects(c.put(`/api/v1/admin/settings/${k}`, { value: v }), e => e.status === 400, `${k}=${v} refused`);
    }
    assert.strictEqual((await c.put('/api/v1/admin/settings/raw_days', { value: '1' })).value, '1');
    await put(sig[0], new Date(NOW2.getTime() - 5 * 60e3), 1);
    const z = await purge(pool, { raw_days: '0', hourly_days: '0', heartbeat_days: '0', retention_batch: '0' }, NOW2, SETTLE);
    assert.strictEqual(z.sample_raw, 0, 'current-hour raw is not purged with raw_days=0');
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM sample_raw')).recordset[0].n, 1);
  } finally { await app.close(); await pool.close(); }
});
