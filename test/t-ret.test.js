'use strict';
// T-RET: synthetic raw samples over ~37 days (KST midnights and two month ends) -> retention job.
// Raw rows outside raw_days are deleted (in batches), the hourly rollup matches the raw data (min/max/avg/count/failures),
// transitions are untouched, storage stays UTC and daily aggregates use Asia/Seoul dates.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb } = require('./helpers');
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
    const tick = createMaintenance({ pool, log: e => events.push(e), now: () => NOW });
    await tick(await settings(pool));
    await tick(await settings(pool));
    assert.strictEqual(events.filter(e => e.event === 'purge').length, 1, 'purge once per local date');
    const purgeEv = events.find(e => e.event === 'purge');
    assert.strictEqual(purgeEv.local_date, '2026-12-01');

    // raw: nothing older than raw_days (30), everything newer kept
    const cutoff = new Date(NOW - 30 * DAY);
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
    assert.deepStrictEqual(await rollup(pool, NOW), { hours: 0, rows: 0 });
    const again = await purge(pool, await settings(pool), NOW);
    assert.deepStrictEqual(again, { sample_raw: 0, sample_hourly: 0, heartbeat: 0 });
  } finally { await pool.close(); }
});
