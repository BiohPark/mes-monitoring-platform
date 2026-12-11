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

// Progress is kept in settings so an interrupted run resumes exactly:
//   rollup_hour_utc        every hour before this one has been rolled up (advanced in the same transaction as each hour)
//   rollup_mark_utc        every raw row with ingested_utc <= mark is reflected in sample_hourly
//   raw_purged_before_utc  raw rows of hours before this may already be deleted (those hours are never recomputed from raw)
const MIN_SETTLE_MS = 5;
const MARKS = ['rollup_hour_utc', 'rollup_mark_utc', 'raw_purged_before_utc'];
const HOUR_EXPR = "DATEADD(hour, DATEDIFF(hour, '2000-01-01', ts_utc), '2000-01-01')";
const AGG = `MIN(CASE WHEN quality = 'ok' THEN value END) AS min_value, MAX(CASE WHEN quality = 'ok' THEN value END) AS max_value,
      AVG(CASE WHEN quality = 'ok' THEN value END) AS avg_value, SUM(CASE WHEN quality = 'ok' THEN value END) AS sum_ok,
      SUM(CASE WHEN quality = 'ok' AND value IS NOT NULL THEN 1 ELSE 0 END) AS ok_count, COUNT(*) AS [count],
      SUM(CASE WHEN quality = 'target_fail' THEN 1 ELSE 0 END) AS target_fail_count, SUM(CASE WHEN quality = 'collector_fail' THEN 1 ELSE 0 END) AS collector_fail_count`;

async function readMarks(req) {
  const out = {};
  for (const r of (await req().query(`SELECT [key], value FROM setting WHERE [key] IN (${MARKS.map(k => `'${k}'`).join(', ')})`)).recordset) out[r.key] = r.value ? new Date(r.value) : null;
  return out;
}
async function setMark(req, key, d) {
  await req().input('k', sql.NVarChar(64), key).input('v', sql.NVarChar(400), d.toISOString()).query(`MERGE setting AS d USING (SELECT @k AS [key]) AS x ON d.[key] = x.[key]
    WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES (@k, @v, 'system');`);
}

async function inTx(pool, fn) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try { const out = await fn(() => new sql.Request(tx)); await tx.commit(); return out; } catch (e) { await tx.rollback().catch(() => {}); throw e; }
}

async function hourStateSeconds(req, signalId, h) {
  const he = new Date(h.getTime() + HOUR);
  const before = (await req().input('s', sql.Int, signalId).input('f', sql.DateTime2(3), h)
    .query("SELECT TOP (1) to_state, gray_kind FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc < @f ORDER BY at_utc DESC, id DESC")).recordset[0];
  const within = (await req().input('s', sql.Int, signalId).input('f', sql.DateTime2(3), h).input('e', sql.DateTime2(3), he)
    .query("SELECT to_state, gray_kind, at_utc FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc >= @f AND at_utc < @e ORDER BY at_utc, id")).recordset;
  return stateSeconds(before ? keyOf(before.to_state, before.gray_kind) : 'gray_unknown', within.map(t => ({ at_utc: t.at_utc, key: keyOf(t.to_state, t.gray_kind) })), h, he);
}

async function writeHourly(req, r, h, secs) {
  await req().input('s', sql.Int, r.signal_id).input('h', sql.DateTime2(0), h).input('mn', sql.Float, r.min_value).input('mx', sql.Float, r.max_value).input('av', sql.Float, r.avg_value)
    .input('c', sql.Int, r.count).input('tf', sql.Int, r.target_fail_count).input('cf', sql.Int, r.collector_fail_count).input('j', sql.NVarChar(400), JSON.stringify(secs))
    .query(`INSERT sample_hourly (signal_id, hour_utc, min_value, max_value, avg_value, [count], target_fail_count, collector_fail_count, state_seconds_json)
      VALUES (@s, @h, @mn, @mx, @av, @c, @tf, @cf, @j)`);
}

// Hour h rebuilt from raw (only valid while none of its raw rows were purged). signalId null = every signal.
async function recompute(req, h, signalId, upTo) {
  const he = new Date(h.getTime() + HOUR);
  const one = signalId == null ? '' : ' AND signal_id = @s';
  const bind = q => { q.input('h', sql.DateTime2(3), h).input('e', sql.DateTime2(3), he).input('u', sql.DateTime2(3), upTo); if (signalId != null) q.input('s', sql.Int, signalId); return q; };
  await bind(req()).query(`DELETE FROM sample_hourly WHERE hour_utc = @h${one}`);
  const agg = (await bind(req()).query(`SELECT signal_id, ${AGG} FROM sample_raw WHERE ts_utc >= @h AND ts_utc < @e AND ingested_utc <= @u${one} GROUP BY signal_id`)).recordset;
  for (const r of agg) await writeHourly(req, r, h, await hourStateSeconds(req, r.signal_id, h));
  return agg.length;
}

// Late rows for an hour whose raw data is (partly) purged: add them to the hourly row and delete them in the same transaction.
async function mergeLate(req, h, signalId, after, upTo) {
  const he = new Date(h.getTime() + HOUR);
  const bind = q => q.input('h', sql.DateTime2(3), h).input('e', sql.DateTime2(3), he).input('s', sql.Int, signalId).input('a', sql.DateTime2(3), after).input('u', sql.DateTime2(3), upTo);
  const where = 'signal_id = @s AND ts_utc >= @h AND ts_utc < @e AND ingested_utc > @a AND ingested_utc <= @u';
  const n = (await bind(req()).query(`SELECT signal_id, ${AGG} FROM sample_raw WHERE ${where} GROUP BY signal_id`)).recordset[0];
  if (!n) return 0;
  const old = (await bind(req()).query('SELECT * FROM sample_hourly WITH (UPDLOCK) WHERE signal_id = @s AND hour_utc = @h')).recordset[0];
  if (!old) await writeHourly(req, n, h, await hourStateSeconds(req, signalId, h));
  else {
    const okOld = old.count - old.target_fail_count - old.collector_fail_count;
    const okAll = okOld + n.ok_count;
    const avg = okAll ? ((old.avg_value || 0) * okOld + (n.sum_ok || 0)) / okAll : null;
    const pickMin = (x, y) => (x == null ? y : y == null ? x : Math.min(x, y));
    const pickMax = (x, y) => (x == null ? y : y == null ? x : Math.max(x, y));
    await bind(req()).input('mn', sql.Float, pickMin(old.min_value, n.min_value)).input('mx', sql.Float, pickMax(old.max_value, n.max_value)).input('av', sql.Float, avg)
      .input('c', sql.Int, n.count).input('tf', sql.Int, n.target_fail_count).input('cf', sql.Int, n.collector_fail_count)
      .query(`UPDATE sample_hourly SET min_value = @mn, max_value = @mx, avg_value = @av, [count] = [count] + @c,
        target_fail_count = target_fail_count + @tf, collector_fail_count = collector_fail_count + @cf WHERE signal_id = @s AND hour_utc = @h`);
  }
  await bind(req()).query(`DELETE FROM sample_raw WHERE ${where}`);
  return 1;
}

// Roll up every complete hour before now, plus hours that received late rows since the last run.
// settleMs: rows written in the last few seconds wait for the next run (a transaction may commit after its row time).
async function rollup(pool, now = new Date(), { settleMs = 5000 } = {}) {
  const end = floorHour(now);
  const req = () => pool.request();
  const m = await readMarks(req);
  const dbNow = new Date((await req().query('SELECT SYSUTCDATETIME() AS n')).recordset[0].n);
  const mark = m.rollup_mark_utc || new Date(0);
  // strictly before the database clock: a row written after this query can never carry a time <= upTo
  const upTo = new Date(Math.max(mark.getTime(), dbNow.getTime() - Math.max(MIN_SETTLE_MS, settleMs)));
  const purgedBefore = m.raw_purged_before_utc || new Date(0);
  let next = m.rollup_hour_utc;
  if (!next) {
    const first = (await req().input('u', sql.DateTime2(3), upTo).query('SELECT MIN(ts_utc) AS t FROM sample_raw WHERE ingested_utc <= @u')).recordset[0].t;
    if (!first) return { hours: 0, rows: 0 };
    next = floorHour(new Date(first));
  }
  let rows = 0, hours = 0, late = 0;

  // 1. late rows in hours already rolled up
  const dirty = (await req().input('a', sql.DateTime2(3), mark).input('u', sql.DateTime2(3), upTo).input('r', sql.DateTime2(3), next)
    .query(`SELECT DISTINCT signal_id, ${HOUR_EXPR} AS hour_utc FROM sample_raw WHERE ingested_utc > @a AND ingested_utc <= @u AND ts_utc < @r`)).recordset;
  for (const d of dirty) {
    const h = new Date(d.hour_utc);
    rows += await inTx(pool, tx => (h >= purgedBefore ? recompute(tx, h, d.signal_id, upTo) : mergeLate(tx, h, d.signal_id, mark, upTo)));
    late++;
  }

  // 2. new complete hours, each in its own transaction together with the progress mark
  while (next < end) {
    const t = (await req().input('h', sql.DateTime2(3), next).input('e', sql.DateTime2(3), end).input('u', sql.DateTime2(3), upTo)
      .query('SELECT MIN(ts_utc) AS t FROM sample_raw WHERE ts_utc >= @h AND ts_utc < @e AND ingested_utc <= @u')).recordset[0].t;
    const h = t ? floorHour(new Date(t)) : end;
    if (h >= end) { await setMark(req, 'rollup_hour_utc', end); break; }
    const after = new Date(h.getTime() + HOUR);
    rows += await inTx(pool, async tx => { const n = await recompute(tx, h, null, upTo); await setMark(tx, 'rollup_hour_utc', after); return n; });
    hours++;
    next = after;
  }

  // 3. everything ingested up to upTo is now reflected
  if (upTo > mark) await setMark(req, 'rollup_mark_utc', upTo);
  return late ? { hours, rows, late } : { hours, rows };
}

async function deleteBatched(pool, table, col, before, batch) {
  let total = 0;
  for (;;) {
    const r = await pool.request().input('b', sql.DateTime2(3), before).input('n', sql.Int, batch).query(`DELETE TOP (@n) FROM ${table} WHERE ${col} < @b`);
    total += r.rowsAffected[0];
    if (r.rowsAffected[0] < batch) return total;
  }
}

// Same lower limits as the settings API, so a value written around the API cannot delete unrolled data or loop.
const LIMITS = { raw_days: [1, 3650, 30], hourly_days: [1, 36500, 730], heartbeat_days: [1, 3650, 7], retention_batch: [100, 100000, 5000] };
function limited(s, key) {
  const [lo, hi, def] = LIMITS[key];
  const v = Number(s[key]);
  return Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : def;
}

// Purge: never touches state_transition, alert, audit_log. A raw row is deleted only when its hour is rolled up and
// it was ingested before the rollup mark — both marks say it is in the rollup. This does not depend on the hourly row
// still existing: hourly may be kept for a shorter time than raw (hourly_days < raw_days) and is purged on its own.
async function purge(pool, s, now = new Date(), opts = {}) {
  const batch = limited(s, 'retention_batch');
  const day = 24 * HOUR;
  await rollup(pool, now, opts);
  const req = () => pool.request();
  const m = await readMarks(req);
  let raw = 0;
  if (m.rollup_hour_utc && m.rollup_mark_utc) {
    const cutoff = new Date(Math.min(floorHour(new Date(now - limited(s, 'raw_days') * day)).getTime(), m.rollup_hour_utc.getTime()));
    // first record that these hours are no longer complete in raw, so a late row is merged instead of recomputed
    if (!m.raw_purged_before_utc || cutoff > m.raw_purged_before_utc) await setMark(req, 'raw_purged_before_utc', cutoff);
    for (;;) {
      const r = await req().input('c', sql.DateTime2(3), cutoff).input('m', sql.DateTime2(3), m.rollup_mark_utc).input('n', sql.Int, batch).query(`
        DELETE TOP (@n) FROM sample_raw WHERE ts_utc < @c AND ingested_utc <= @m`);
      raw += r.rowsAffected[0];
      if (r.rowsAffected[0] < batch) break;
    }
  }
  return {
    sample_raw: raw,
    sample_hourly: await deleteBatched(pool, 'sample_hourly', 'hour_utc', new Date(now - limited(s, 'hourly_days') * day), batch),
    heartbeat: await deleteBatched(pool, 'heartbeat', 'at_utc', new Date(now - limited(s, 'heartbeat_days') * day), batch),
  };
}

// Called every cycle: rollup when a new hour completed; purge once a day at retention_hour_local (display tz).
// One run at a time: a call while the previous run is still going returns { skipped: 'busy' } and does nothing.
function createMaintenance({ pool, log = () => {}, now = () => new Date(), settleMs = 5000 }) {
  let lastRollHour = null;
  let busy = false;
  return async function tick(s) {
    if (busy) return { skipped: 'busy' };
    busy = true;
    try { return await run(s); } finally { busy = false; }
  };
  async function run(s) {
    const n = now();
    const h = floorHour(n).getTime();
    if (lastRollHour !== h) { const r = await rollup(pool, n, { settleMs }); lastRollHour = h; if (r.rows) log({ event: 'rollup', ...r }); }
    const tz = s.display_tz || 'Asia/Seoul';
    const lp = localParts(n, tz);
    if (lp.hour === Number(s.retention_hour_local ?? 3) && s.last_purge_local_date !== lp.date) {
      const r = await purge(pool, s, n, { settleMs });
      await pool.request().input('v', sql.NVarChar(400), lp.date).query(`MERGE setting AS d USING (SELECT 'last_purge_local_date' AS [key]) AS x ON d.[key] = x.[key]
        WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES ('last_purge_local_date', @v, 'system');`);
      log({ event: 'purge', local_date: lp.date, ...r });
    }
    return { done: true };
  }
}

// Daily aggregate by local date (display tz), from the hourly rollup.
async function daily(pool, signalId, tzWindows = 'Korea Standard Time') {
  return (await pool.request().input('s', sql.Int, signalId).input('tz', sql.NVarChar(64), tzWindows).query(`
    SELECT CONVERT(char(10), CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date), 23) AS local_date,
      MIN(min_value) AS min_value, MAX(max_value) AS max_value, SUM(avg_value * ([count] - target_fail_count - collector_fail_count)) / NULLIF(SUM([count] - target_fail_count - collector_fail_count), 0) AS avg_value,
      SUM([count]) AS [count], SUM(target_fail_count) AS target_fail_count, SUM(collector_fail_count) AS collector_fail_count
    FROM sample_hourly WHERE signal_id = @s GROUP BY CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date) ORDER BY local_date`)).recordset;
}

module.exports = { rollup, purge, createMaintenance, daily, stateSeconds, localParts, LIMITS };
