'use strict';
// Hourly rollup (sample_raw -> sample_hourly incl. seconds per state from state_transition) and retention deletes
// in small batches. Storage is UTC; the daily job hour and daily aggregates follow the display time zone (Asia/Seoul).
const { sql } = require('./db');

const HOUR = 3600 * 1000;
const floorHour = d => new Date(Math.floor(d.getTime() / HOUR) * HOUR);

// Local wall-clock parts for a time zone (no DST assumptions).
function localParts(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// Seconds spent in each state inside [from, to) given the state at `from` and the transitions within.
function stateSeconds(startState, transitions, from, to) {
  const out = {};
  let cur = startState; let t = from.getTime();
  for (const tr of transitions) {
    const at = new Date(tr.at_utc).getTime();
    if (at < t) { cur = tr.key; continue; }
    if (at >= to.getTime()) break;
    if (cur) out[cur] = (out[cur] || 0) + Math.round((at - t) / 1000);
    cur = tr.key; t = at;
  }
  if (cur) out[cur] = (out[cur] || 0) + Math.round((to.getTime() - t) / 1000);
  return out;
}
const keyOf = (state, grayKind) => (state === 'gray' ? `gray_${grayKind || 'unknown'}` : state);

// Roll up every complete hour after the last rolled one, up to (not including) the current hour.
async function rollup(pool, now = new Date()) {
  const end = floorHour(now);
  const lastRolled = (await pool.request().query('SELECT MAX(hour_utc) AS h FROM sample_hourly')).recordset[0].h;
  const firstRaw = (await pool.request().query('SELECT MIN(ts_utc) AS t FROM sample_raw')).recordset[0].t;
  let from = lastRolled ? new Date(new Date(lastRolled).getTime() + HOUR) : (firstRaw ? floorHour(new Date(firstRaw)) : null);
  if (!from || from >= end) return { hours: 0, rows: 0 };
  const agg = (await pool.request().input('f', sql.DateTime2(3), from).input('e', sql.DateTime2(3), end).query(`
    SELECT signal_id, DATEADD(hour, DATEDIFF(hour, '2000-01-01', ts_utc), '2000-01-01') AS hour_utc,
      MIN(CASE WHEN quality = 'ok' THEN value END) AS min_value, MAX(CASE WHEN quality = 'ok' THEN value END) AS max_value,
      AVG(CASE WHEN quality = 'ok' THEN value END) AS avg_value, COUNT(*) AS [count],
      SUM(CASE WHEN quality = 'target_fail' THEN 1 ELSE 0 END) AS target_fail_count, SUM(CASE WHEN quality = 'collector_fail' THEN 1 ELSE 0 END) AS collector_fail_count
    FROM sample_raw WHERE ts_utc >= @f AND ts_utc < @e GROUP BY signal_id, DATEDIFF(hour, '2000-01-01', ts_utc)`)).recordset;
  const sigs = [...new Set(agg.map(r => r.signal_id))];
  const trs = new Map();
  for (const id of sigs) {
    const before = (await pool.request().input('s', sql.Int, id).input('f', sql.DateTime2(3), from)
      .query('SELECT TOP (1) to_state, gray_kind, at_utc FROM state_transition WHERE signal_id = @s AND at_utc < @f ORDER BY at_utc DESC, id DESC')).recordset[0];
    const within = (await pool.request().input('s', sql.Int, id).input('f', sql.DateTime2(3), from).input('e', sql.DateTime2(3), end)
      .query('SELECT to_state, gray_kind, at_utc FROM state_transition WHERE signal_id = @s AND at_utc >= @f AND at_utc < @e ORDER BY at_utc, id')).recordset;
    trs.set(id, { start: before ? keyOf(before.to_state, before.gray_kind) : 'gray_unknown', list: within.map(t => ({ at_utc: t.at_utc, key: keyOf(t.to_state, t.gray_kind) })) });
  }
  let rows = 0;
  for (const r of agg) {
    const h = new Date(r.hour_utc); const he = new Date(h.getTime() + HOUR);
    const tr = trs.get(r.signal_id);
    const startKey = [...tr.list].reverse().find(t => new Date(t.at_utc) < h)?.key || tr.start;
    const secs = stateSeconds(startKey, tr.list.filter(t => new Date(t.at_utc) >= h && new Date(t.at_utc) < he), h, he);
    await pool.request().input('s', sql.Int, r.signal_id).input('h', sql.DateTime2(0), h).input('mn', sql.Float, r.min_value).input('mx', sql.Float, r.max_value).input('av', sql.Float, r.avg_value)
      .input('c', sql.Int, r.count).input('tf', sql.Int, r.target_fail_count).input('cf', sql.Int, r.collector_fail_count).input('j', sql.NVarChar(400), JSON.stringify(secs))
      .query(`MERGE sample_hourly AS d USING (SELECT @s AS signal_id, @h AS hour_utc) AS s ON d.signal_id = s.signal_id AND d.hour_utc = s.hour_utc
        WHEN MATCHED THEN UPDATE SET min_value = @mn, max_value = @mx, avg_value = @av, [count] = @c, target_fail_count = @tf, collector_fail_count = @cf, state_seconds_json = @j
        WHEN NOT MATCHED THEN INSERT (signal_id, hour_utc, min_value, max_value, avg_value, [count], target_fail_count, collector_fail_count, state_seconds_json)
          VALUES (@s, @h, @mn, @mx, @av, @c, @tf, @cf, @j);`);
    rows++;
  }
  return { hours: Math.round((end - from) / HOUR), rows };
}

async function deleteBatched(pool, table, col, before, batch) {
  let total = 0;
  for (;;) {
    const r = await pool.request().input('b', sql.DateTime2(3), before).input('n', sql.Int, batch).query(`DELETE TOP (@n) FROM ${table} WHERE ${col} < @b`);
    total += r.rowsAffected[0];
    if (r.rowsAffected[0] < batch) return total;
  }
}

// Purge: never touches state_transition, alert, audit_log. Raw rows are rolled up before they are deleted.
async function purge(pool, s, now = new Date()) {
  const batch = Number(s.retention_batch || 5000);
  const day = 24 * HOUR;
  await rollup(pool, now);
  return {
    sample_raw: await deleteBatched(pool, 'sample_raw', 'ts_utc', new Date(now - Number(s.raw_days || 30) * day), batch),
    sample_hourly: await deleteBatched(pool, 'sample_hourly', 'hour_utc', new Date(now - Number(s.hourly_days || 730) * day), batch),
    heartbeat: await deleteBatched(pool, 'heartbeat', 'at_utc', new Date(now - Number(s.heartbeat_days || 7) * day), batch),
  };
}

// Called every cycle: rollup when a new hour completed; purge once a day at retention_hour_local (display tz).
function createMaintenance({ pool, log = () => {}, now = () => new Date() }) {
  let lastRollHour = null;
  return async function tick(s) {
    const n = now();
    const h = floorHour(n).getTime();
    if (lastRollHour !== h) { const r = await rollup(pool, n); lastRollHour = h; if (r.rows) log({ event: 'rollup', ...r }); }
    const tz = s.display_tz || 'Asia/Seoul';
    const lp = localParts(n, tz);
    if (lp.hour === Number(s.retention_hour_local ?? 3) && s.last_purge_local_date !== lp.date) {
      const r = await purge(pool, s, n);
      await pool.request().input('v', sql.NVarChar(400), lp.date).query(`MERGE setting AS d USING (SELECT 'last_purge_local_date' AS [key]) AS x ON d.[key] = x.[key]
        WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES ('last_purge_local_date', @v, 'system');`);
      log({ event: 'purge', local_date: lp.date, ...r });
    }
  };
}

// Daily aggregate by local date (display tz), from the hourly rollup.
async function daily(pool, signalId, tzWindows = 'Korea Standard Time') {
  return (await pool.request().input('s', sql.Int, signalId).input('tz', sql.NVarChar(64), tzWindows).query(`
    SELECT CONVERT(char(10), CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date), 23) AS local_date,
      MIN(min_value) AS min_value, MAX(max_value) AS max_value, SUM(avg_value * ([count] - target_fail_count - collector_fail_count)) / NULLIF(SUM([count] - target_fail_count - collector_fail_count), 0) AS avg_value,
      SUM([count]) AS [count], SUM(target_fail_count) AS target_fail_count, SUM(collector_fail_count) AS collector_fail_count
    FROM sample_hourly WHERE signal_id = @s GROUP BY CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date) ORDER BY local_date`)).recordset;
}

module.exports = { rollup, purge, createMaintenance, daily, stateSeconds, localParts };
