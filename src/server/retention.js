'use strict';
// Rollup v2 (P-3) and retention. Storage is UTC; the daily job hour and the daily table follow the display time zone.
//
// Every writer of storage rows takes the applock 'mmp_storage_writer' first (one writer at a time: the engine's
// per-signal transaction, roll, finalize, purge, and the admin save that changes a signal's meaning). Inside, the
// storage gate's order holds: bucket_state before sample_raw (docs/storage-gate.md, lock rules).
//   roll      a dirty, non-final bucket: its summary is recomputed from raw (count/sum/min/max per config_version)
//   finalize  the hour before the closed boundary moves forward (setting finalized_before_utc, never back): per signal,
//             dirty buckets rolled, seconds per shown state written, buckets and hourly rows final. A sample for a
//             closed hour goes to late_samples (engine), so a final hour never changes again
//   purge     final buckets older than raw_days: raw rows, then the bucket; hourly rows older than hourly_days;
//             late samples after 30 days; heartbeats after heartbeat_days. History tables are never purged.
const { sql } = require('./db');
const { silenceLimitMs } = require('./rag');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const floorHour = d => new Date(Math.floor(d.getTime() / HOUR) * HOUR);

// Local wall-clock parts for a time zone (no DST assumptions).
function localParts(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// shown state -> key of the hourly seconds (S-30: exclusive keys)
const KEYS = ['green', 'amber', 'red', 'unknown', 'hold', 'disabled'];
// the engine's own signals (platform/platform self and capacity_pct); a site signal in the platform category is an ordinary signal (aliases s, c, tg)
const SYSTEM_SIGNAL = "(c.code = 'platform' AND tg.name = 'platform' AND s.metric IN ('self', 'capacity_pct'))";
const DISABLED = new Set(['signal_disabled', 'target_disabled', 'source_disabled']);
const keyOf = (state, grayKind, reason) => (state !== 'gray' ? state : grayKind === 'hold' ? 'hold' : DISABLED.has(reason) ? 'disabled' : 'unknown');

// Seconds in each key inside [from, to), given the key at `from` and the transitions within. Counted in milliseconds
// and rounded once: the keys always sum to the whole span (an hour is 3600, never 3601).
function stateSeconds(startKey, transitions, from, to) {
  const ms = {}; let cur = startKey; let t = from.getTime(); const end = to.getTime();
  for (const tr of transitions) {
    const at = new Date(tr.at_utc).getTime();
    if (at < t) { cur = tr.key; continue; }
    if (at >= end) break;
    if (cur) ms[cur] = (ms[cur] || 0) + (at - t);
    cur = tr.key; t = at;
  }
  if (cur) ms[cur] = (ms[cur] || 0) + (end - t);
  const out = {}; let sum = 0;
  for (const [k, v] of Object.entries(ms)) { out[k] = Math.floor(v / 1000); sum += out[k]; }
  const total = Math.round((end - from.getTime()) / 1000);
  const rest = Object.entries(ms).map(([k, v]) => [k, v / 1000 - Math.floor(v / 1000)]).sort((a, b) => b[1] - a[1]);
  for (let i = 0; sum < total && i < rest.length; i++, sum++) out[rest[i][0]]++;
  return out;
}

// --- the one storage writer
// waitMs stays below the request timeout (30 s): a busy lock comes back as EWRITER_BUSY from the server, not as a request
// timeout that would read as "the database is away"
async function writerLock(req, waitMs = 20000) {
  const rc = (await req().input('w', sql.Int, waitMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'mmp_storage_writer', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @w; SELECT @rc AS rc")).recordset[0].rc;
  if (rc < 0) throw Object.assign(new Error('storage writer busy'), { code: 'EWRITER_BUSY' });
}
async function inTx(pool, fn) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const req = () => new sql.Request(tx);
  try { await writerLock(req); const out = await fn(req); await tx.commit(); return out; } catch (e) { await tx.rollback().catch(() => {}); throw e; }
}

async function getSetting(req, key) { const r = (await req().input('k', sql.NVarChar(64), key).query('SELECT value FROM setting WHERE [key] = @k')).recordset[0]; return r ? r.value : null; }
async function setSetting(req, key, value) {
  await req().input('k', sql.NVarChar(64), key).input('v', sql.NVarChar(400), value).query(`MERGE setting AS d USING (SELECT @k AS [key]) AS x ON d.[key] = x.[key]
    WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES (@k, @v, 'system');`);
}
const acceptHours = v => { const n = Number(v); return Number.isInteger(n) ? Math.min(72, Math.max(24, n)) : 24; };
const dateOr = v => (v ? new Date(v) : null);

// --- roll: one bucket, inside a writer transaction
async function rollBucket(req, s, h, v) {
  const he = new Date(h.getTime() + HOUR);
  const key = q => q.input('s', sql.Int, s).input('h', sql.DateTime2(0), h).input('v', sql.Int, v);
  const b = (await key(req()).query('SELECT dirty, max_seq FROM bucket_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @s AND hour_utc = @h AND config_version = @v')).recordset[0];
  if (!b || !b.dirty) return 0;
  const a = (await key(req()).input('e', sql.DateTime2(3), he).query(`SELECT
      ISNULL(SUM(CASE WHEN quality = 0 AND value IS NOT NULL THEN 1 ELSE 0 END), 0) AS ok_count, SUM(CASE WHEN quality = 0 THEN value END) AS value_sum,
      MIN(CASE WHEN quality = 0 THEN value END) AS value_min, MAX(CASE WHEN quality = 0 THEN value END) AS value_max,
      ISNULL(SUM(CASE WHEN quality = 1 THEN 1 ELSE 0 END), 0) AS tf, ISNULL(SUM(CASE WHEN quality = 2 THEN 1 ELSE 0 END), 0) AS cf
    FROM sample_raw WITH (FORCESEEK) WHERE signal_id = @s AND observed_utc >= @h AND observed_utc < @e AND config_version = @v`)).recordset[0];
  await key(req()).input('ok', sql.Int, a.ok_count).input('sum', sql.Float, a.value_sum).input('mn', sql.Float, a.value_min).input('mx', sql.Float, a.value_max)
    .input('tf', sql.Int, a.tf).input('cf', sql.Int, a.cf).query(`MERGE sample_hourly AS d USING (SELECT @s AS signal_id, @h AS hour_utc, @v AS config_version) AS x
      ON d.signal_id = x.signal_id AND d.hour_utc = x.hour_utc AND d.config_version = x.config_version
      WHEN MATCHED THEN UPDATE SET ok_count = @ok, value_sum = @sum, value_min = @mn, value_max = @mx, target_fail_count = @tf, collector_fail_count = @cf
      WHEN NOT MATCHED THEN INSERT (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count)
        VALUES (@s, @h, @v, @ok, @sum, @mn, @mx, @tf, @cf);`);
  await key(req()).input('m', sql.BigInt, b.max_seq).query('UPDATE bucket_state SET dirty = 0, applied_seq = @m WHERE signal_id = @s AND hour_utc = @h AND config_version = @v');
  return 1;
}

async function roll(pool, { limit = 200 } = {}) {
  const cands = (await pool.request().input('n', sql.Int, limit).query(`SELECT TOP (@n) signal_id, hour_utc, config_version
    FROM bucket_state WITH (READCOMMITTEDLOCK, READPAST, FORCESEEK (ix_bucket_state_work (is_final))) WHERE is_final = 0 AND dirty = 1 ORDER BY hour_utc`)).recordset;
  let n = 0;
  for (const c of cands) n += await inTx(pool, req => rollBucket(req, c.signal_id, new Date(c.hour_utc), c.config_version));
  return n;
}

// --- finalize: one signal's hour, inside a writer transaction
async function finalizeOne(req, sig, h) {
  const he = new Date(h.getTime() + HOUR);
  const bind = q => q.input('s', sql.Int, sig.id).input('h', sql.DateTime2(0), h).input('e', sql.DateTime2(3), he);
  const buckets = (await bind(req()).query('SELECT config_version, dirty FROM bucket_state WITH (UPDLOCK, ROWLOCK, FORCESEEK) WHERE signal_id = @s AND hour_utc = @h')).recordset;
  for (const b of buckets) if (b.dirty) await rollBucket(req, sig.id, h, b.config_version);
  // any raw row of the hour, in any version, failures included
  const raw = (await bind(req()).query('SELECT TOP (1) 1 AS x FROM sample_raw WITH (FORCESEEK) WHERE signal_id = @s AND observed_utc >= @h AND observed_utc < @e')).recordset.length > 0;
  const start = (await bind(req()).query("SELECT TOP (1) to_state, gray_kind, reason_code FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc < @h ORDER BY at_utc DESC, id DESC")).recordset[0];
  const within = (await bind(req()).query("SELECT to_state, gray_kind, reason_code, at_utc FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc >= @h AND at_utc < @e ORDER BY at_utc, id")).recordset;
  const startKey = start ? keyOf(start.to_state, start.gray_kind, start.reason_code) : 'unknown'; const changes = within.map(t => ({ at_utc: t.at_utc, key: keyOf(t.to_state, t.gray_kind, t.reason_code) }));
  let secs = stateSeconds(startKey, changes, h, he);
  // a silent hour does not stretch the last Green: without any raw row, all but hold and disabled time is unknown —
  // from the moment the sample before it became too old. A source collected every two hours leaves every other hour
  // empty, and that hour is known (U6). A signal without a staleness rule gets the default patience here: "never stale"
  // on the screen must not turn a stopped engine into Green hours. A failed collection (2) gets the patience only, as live
  if (!raw) {
    const last = (await bind(req()).query('SELECT TOP (1) observed_utc, quality FROM sample_raw WITH (FORCESEEK) WHERE signal_id = @s AND observed_utc < @h ORDER BY observed_utc DESC')).recordset[0];
    const until = last && sig.interval_s ? new Date(last.observed_utc).getTime() + silenceLimitMs(sig.stale_after_s, last.quality === 2 ? 0 : sig.interval_s) : h.getTime();
    const cut = new Date(Math.min(he.getTime(), Math.max(h.getTime(), Math.floor(until / 1000) * 1000)));
    const known = cut > h ? stateSeconds(startKey, changes, h, cut) : {};
    const before = changes.filter(c => new Date(c.at_utc) < cut); const rest = cut < he ? stateSeconds(before.length ? before[before.length - 1].key : startKey, changes, cut, he) : {};
    secs = known;
    for (const [k, v] of Object.entries(rest)) { const to = k === 'hold' || k === 'disabled' ? k : 'unknown'; secs[to] = (secs[to] || 0) + v; }
  }
  const top = buckets.length ? Math.max(...buckets.map(b => b.config_version)) : sig.config_version;
  const r = bind(req()).input('v', sql.Int, top);
  for (const k of KEYS) r.input(k, sql.Int, secs[k] || 0);
  await r.query(`UPDATE sample_hourly SET green_s = 0, amber_s = 0, red_s = 0, unknown_s = 0, hold_s = 0, disabled_s = 0, is_final = 1 WHERE signal_id = @s AND hour_utc = @h;
    MERGE sample_hourly AS d USING (SELECT @s AS signal_id, @h AS hour_utc, @v AS config_version) AS x
      ON d.signal_id = x.signal_id AND d.hour_utc = x.hour_utc AND d.config_version = x.config_version
      WHEN MATCHED THEN UPDATE SET green_s = @green, amber_s = @amber, red_s = @red, unknown_s = @unknown, hold_s = @hold, disabled_s = @disabled, is_final = 1
      WHEN NOT MATCHED THEN INSERT (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, amber_s, red_s, unknown_s, hold_s, disabled_s, is_final)
        VALUES (@s, @h, @v, 0, 0, 0, @green, @amber, @red, @unknown, @hold, @disabled, 1);
    UPDATE bucket_state SET is_final = 1, finalized_utc = SYSUTCDATETIME() WHERE signal_id = @s AND hour_utc = @h;`);
}

async function finalizeHour(pool, b, selfId) {
  const he = new Date(b.getTime() + HOUR);
  // the signals that had a shown state by the end of the hour, or samples in it (not the platform's own signals)
  const sigs = (await pool.request().input('h', sql.DateTime2(0), b).input('e', sql.DateTime2(3), he).input('self', sql.Int, selfId ?? -1).query(`SELECT s.id, s.config_version, s.stale_after_s, src.interval_s FROM signal s
    JOIN signal_category c ON c.id = s.category_id JOIN target tg ON tg.id = s.target_id LEFT JOIN source src ON src.id = s.source_id
    WHERE s.id <> @self AND NOT ${SYSTEM_SIGNAL} AND (EXISTS (SELECT 1 FROM state_transition t WHERE t.signal_id = s.id AND t.kind = 'shown' AND t.at_utc < @e)
      OR EXISTS (SELECT 1 FROM bucket_state k WHERE k.signal_id = s.id AND k.hour_utc = @h))`)).recordset;
  for (const sig of sigs) await inTx(pool, tx => finalizeOne(tx, sig, b));
  await inTx(pool, tx => setSetting(tx, 'finalize_pending_utc', ''));
}

// Close hours up to (database now - accept_hours), one hour at a time, at most maxHours per call. Restartable: an hour
// is done again in full if the boundary did not move past it.
async function finalize(pool, { selfId = null, maxHours = 24, ready = () => true } = {}) {
  const req = () => pool.request();
  const dbNow = new Date((await req().query('SELECT SYSUTCDATETIME() AS n')).recordset[0].n);
  const target = floorHour(new Date(dbNow.getTime() - acceptHours(await getSetting(req, 'accept_hours')) * HOUR));
  let b = dateOr(await getSetting(req, 'finalized_before_utc'));
  if (!b) {
    const first = (await req().query("SELECT (SELECT MIN(hour_utc) FROM bucket_state) AS b, (SELECT MIN(at_utc) FROM state_transition WHERE kind = 'shown') AS t")).recordset[0];
    const earliest = [first.b, first.t].filter(Boolean).map(x => floorHour(new Date(x)).getTime());
    b = new Date(Math.min(target.getTime(), ...earliest));
    await inTx(pool, tx => setSetting(tx, 'finalized_before_utc', b.toISOString()));
  }
  // an hour closed by an earlier run that stopped before finishing it: finish it first
  const pending = dateOr(await getSetting(req, 'finalize_pending_utc'));
  if (pending) await finalizeHour(pool, pending, selfId);
  let hours = 0;
  while (b < target && hours < maxHours) {
    const he = new Date(b.getTime() + HOUR);
    // close the hour for writers first (a sample for it from now on is late), then finalize what is in it: nothing can
    // land in it while or after it is finalized. The hour is remembered until it is done (a restart finishes it).
    const closed = await inTx(pool, async tx => {
      if (!ready()) return false;   // asked for every hour, under the lock: the machine can fall asleep at any time
      const cur = dateOr(await getSetting(tx, 'finalized_before_utc'));
      if (!cur || cur < he) await setSetting(tx, 'finalized_before_utc', he.toISOString());
      await setSetting(tx, 'finalize_pending_utc', b.toISOString());
      return true;
    });
    if (!closed) break;
    await finalizeHour(pool, b, selfId);
    b = he; hours++;
  }
  return { hours, resumed: !!pending, boundary: b.toISOString() };
}

// Same lower limits as the settings API, so a value written around the API cannot delete what is still needed or loop.
const LIMITS = { raw_days: [1, 3650, 30], hourly_days: [1, 36500, 730], heartbeat_days: [1, 3650, 7], retention_batch: [100, 100000, 5000] };
function limited(s, key) {
  const [lo, hi, def] = LIMITS[key];
  const v = Number(s[key]);
  return Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : def;
}

async function purge(pool, s, now = new Date()) {
  const batch = limited(s, 'retention_batch');
  const rawCut = floorHour(new Date(now.getTime() - limited(s, 'raw_days') * DAY));
  const out = { sample_raw: 0, bucket_state: 0, sample_hourly: 0, late_samples: 0, heartbeat: 0, notify_outbox: 0, app_session: 0 };
  // raw: final buckets whose hour ended before the cutoff (hour < cutoff, both whole hours); re-checked under the lock
  for (let round = 0; round < 1000; round++) {
    const cands = (await pool.request().input('c', sql.DateTime2(0), rawCut).query(`SELECT TOP (50) signal_id, hour_utc, config_version
      FROM bucket_state WITH (READCOMMITTEDLOCK, READPAST, FORCESEEK (ix_bucket_state_work (is_final, hour_utc))) WHERE is_final = 1 AND hour_utc < @c ORDER BY hour_utc`)).recordset;
    if (!cands.length) break;
    for (const c of cands) {
      const key = q => q.input('s', sql.Int, c.signal_id).input('h', sql.DateTime2(0), new Date(c.hour_utc)).input('v', sql.Int, c.config_version);
      for (;;) {   // one batch per transaction: the writer lock is released between batches
        const done = await inTx(pool, async req => {
          const b = (await key(req()).query('SELECT is_final, dirty, applied_seq, max_seq FROM bucket_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @s AND hour_utc = @h AND config_version = @v')).recordset[0];
          if (!b || !b.is_final || b.dirty || String(b.applied_seq) !== String(b.max_seq)) return true;   // not (or no longer) fully summarized: kept
          const r = await key(req()).input('e', sql.DateTime2(3), new Date(new Date(c.hour_utc).getTime() + HOUR)).input('n', sql.Int, batch)
            .query('DELETE TOP (@n) FROM sample_raw WHERE signal_id = @s AND observed_utc >= @h AND observed_utc < @e AND config_version = @v');
          out.sample_raw += r.rowsAffected[0];
          if (r.rowsAffected[0] >= batch) return false;
          out.bucket_state += (await key(req()).query('DELETE FROM bucket_state WHERE signal_id = @s AND hour_utc = @h AND config_version = @v')).rowsAffected[0];
          return true;
        });
        if (done) break;
      }
    }
  }
  // hourly: per signal (the key leads with signal_id)
  const hourCut = new Date(now.getTime() - limited(s, 'hourly_days') * DAY);
  for (const { id } of (await pool.request().query('SELECT id FROM signal')).recordset) {
    for (;;) {
      const n = await inTx(pool, async req => (await req().input('s', sql.Int, id).input('c', sql.DateTime2(0), hourCut).input('n', sql.Int, batch)
        .query('DELETE TOP (@n) FROM sample_hourly WHERE signal_id = @s AND hour_utc < @c AND is_final = 1')).rowsAffected[0]);
      out.sample_hourly += n;
      if (n < batch) break;
    }
  }
  for (;;) {
    const n = await inTx(pool, async req => (await req().input('c', sql.DateTime2(3), new Date(now.getTime() - 30 * DAY)).input('n', sql.Int, batch)
      .query('DELETE TOP (@n) FROM late_samples WHERE received_utc < @c')).rowsAffected[0]);
    out.late_samples += n;
    if (n < batch) break;
  }
  for (;;) {
    const r = await pool.request().input('b', sql.DateTime2(3), new Date(now.getTime() - limited(s, 'heartbeat_days') * DAY)).input('n', sql.Int, batch).query('DELETE TOP (@n) FROM heartbeat WHERE at_utc < @b');
    out.heartbeat += r.rowsAffected[0];
    if (r.rowsAffected[0] < batch) break;
  }
  // notifications that are done (sent, skipped or given up) for 30 days; pending ones are never purged
  for (;;) {
    const n = await inTx(pool, async req => (await req().input('c', sql.DateTime2(3), new Date(now.getTime() - 30 * DAY)).input('n', sql.Int, batch)
      .query("DELETE TOP (@n) FROM notify_outbox WHERE state <> 'pending' AND done_utc < @c")).rowsAffected[0]);
    out.notify_outbox += n;
    if (n < batch) break;
  }
  // sessions that ended more than a day ago (by the database clock, as they are judged)
  for (;;) {
    const r = await pool.request().input('n', sql.Int, batch).query('DELETE TOP (@n) FROM app_session WHERE expires_utc < DATEADD(day, -1, SYSUTCDATETIME())');
    out.app_session += r.rowsAffected[0];
    if (r.rowsAffected[0] < batch) break;
  }
  return out;
}

// Called every cycle: roll and finalize at most once a minute; purge once a day at retention_hour_local (display tz).
// One run at a time: a call while the previous run is still going returns { skipped: 'busy' } and does nothing.
// ready: may hours be closed (engine.settled)? After an absence (a machine that slept) the engine first writes, into hours still open, from when on nobody was looking (U7); closed before that, the hour would stay as it was.
function createMaintenance({ pool, log = () => {}, now = () => new Date(), selfId = () => null, everyMs = 60000, ready = () => true }) {
  let lastRoll = -Infinity;
  let busy = false;
  // the last run of each step, for diagnostics (D2): when, how long, how much
  const last = { finalize: null, purge: null };
  const tick = async function tick(s) {
    if (busy) return { skipped: 'busy' };
    if (!ready()) return { skipped: 'no_cycle' };
    busy = true;
    try { return await run(s); } finally { busy = false; }
  };
  tick.last = last;
  return tick;
  async function run(s) {
    const n = now();
    if (n.getTime() - lastRoll >= everyMs) {
      const t0 = Date.now();
      const rolled = await roll(pool);
      if (!ready()) return { skipped: 'no_cycle' };   // the machine slept while the rows were rolled up
      const f = await finalize(pool, { selfId: selfId(), ready });
      last.finalize = { at_utc: new Date().toISOString(), ms: Date.now() - t0, rows: rolled, hours: f.hours };
      lastRoll = n.getTime();
      // (rows are written every minute; only a closed hour is an event — the memory of the last 300 events would hold nothing else)
      if (f.hours || f.resumed) log({ event: 'rollup', rows: rolled, hours: f.hours });
    }
    const tz = s.display_tz || 'Asia/Seoul';
    const lp = localParts(n, tz);
    // from retention_hour_local on, once a local day (>=, not ==: a machine that is off every day during that hour would
    // otherwise never purge)
    if (lp.hour >= Number(s.retention_hour_local ?? 3) && s.last_purge_local_date !== lp.date) {
      if (!ready()) return { skipped: 'no_cycle' };
      const t0 = Date.now();
      const r = await purge(pool, s, n);
      last.purge = { at_utc: new Date().toISOString(), ms: Date.now() - t0, rows: Object.values(r).reduce((a, x) => a + (Number(x) || 0), 0) };
      await pool.request().input('v', sql.NVarChar(400), lp.date).query(`MERGE setting AS d USING (SELECT 'last_purge_local_date' AS [key]) AS x ON d.[key] = x.[key]
        WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES ('last_purge_local_date', @v, 'system');`);
      log({ event: 'purge', local_date: lp.date, ...r });
    }
    return { done: true };
  }
}

// Daily aggregate by local date (display tz). Samples and value statistics only from rows of the signal's current
// meaning (config_version): a different target or unit is not mixed in (other_meaning_count says how many there were).
// Seconds per state from final hours; hours not closed yet (the last accept_hours) are computed now from the shown
// history and the day is marked provisional (days that have hourly rows already).
async function daily(pool, signalId, tzWindows = 'Korea Standard Time', tz = 'Asia/Seoul') {
  const rows = (await pool.request().input('s', sql.Int, signalId).input('tz', sql.NVarChar(64), tzWindows).query(`
    DECLARE @cv int, @unit nvarchar(max); SELECT @cv = config_version, @unit = unit FROM signal WHERE id = @s;   -- (the unit goes with the values: read together)
    SELECT @unit AS unit, CONVERT(char(10), CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date), 23) AS local_date,
      MIN(CASE WHEN config_version = @cv THEN value_min END) AS min_value, MAX(CASE WHEN config_version = @cv THEN value_max END) AS max_value,
      SUM(CASE WHEN config_version = @cv THEN value_sum END) / NULLIF(SUM(CASE WHEN config_version = @cv THEN ok_count END), 0) AS avg_value,
      ISNULL(SUM(CASE WHEN config_version = @cv THEN ok_count + target_fail_count + collector_fail_count END), 0) AS [count],
      ISNULL(SUM(CASE WHEN config_version = @cv THEN target_fail_count END), 0) AS target_fail_count, ISNULL(SUM(CASE WHEN config_version = @cv THEN collector_fail_count END), 0) AS collector_fail_count,
      ISNULL(SUM(CASE WHEN config_version <> @cv THEN ok_count + target_fail_count + collector_fail_count END), 0) AS other_meaning_count,
      SUM(green_s) AS green_s, SUM(amber_s) AS amber_s, SUM(red_s) AS red_s, SUM(unknown_s) AS unknown_s, SUM(hold_s) AS hold_s, SUM(disabled_s) AS disabled_s
    FROM sample_hourly WHERE signal_id = @s GROUP BY CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date) ORDER BY local_date`)).recordset;
  const req = () => pool.request();
  const dbNow = new Date((await req().query('SELECT SYSUTCDATETIME() AS n')).recordset[0].n);
  const bnd = dateOr(await getSetting(req, 'finalized_before_utc'));
  const from = new Date(Math.max(bnd ? bnd.getTime() : 0, floorHour(new Date(dbNow.getTime() - 80 * HOUR)).getTime()));
  const bind = q => q.input('s', sql.Int, signalId).input('f', sql.DateTime2(3), from);
  const start = (await bind(req()).query("SELECT TOP (1) to_state, gray_kind, reason_code FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc < @f ORDER BY at_utc DESC, id DESC")).recordset[0];
  const trs = (await bind(req()).query("SELECT to_state, gray_kind, reason_code, at_utc FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc >= @f ORDER BY at_utc, id")).recordset
    .map(t => ({ at_utc: t.at_utc, key: keyOf(t.to_state, t.gray_kind, t.reason_code) }));
  if (!start && !trs.length) return rows;
  const byDate = new Map(rows.map(r => [r.local_date, r]));
  let key = start ? keyOf(start.to_state, start.gray_kind, start.reason_code) : 'unknown';
  // before the signal's first shown state there is nothing to count
  const first = start ? from : floorHour(new Date(trs[0].at_utc));
  for (let h = first; h < dbNow; h = new Date(h.getTime() + HOUR)) {
    const he = new Date(Math.min(h.getTime() + HOUR, dbNow.getTime()));
    const within = trs.filter(t => new Date(t.at_utc) >= h && new Date(t.at_utc) < he);
    const secs = stateSeconds(key, within, h, he);
    if (within.length) key = within[within.length - 1].key;
    const date = localParts(h, tz).date;
    const r = byDate.get(date);
    if (!r) continue;   // a day without any hourly row yet is not listed (B3b: the query contract lists provisional days)
    for (const k of KEYS) r[`${k}_s`] = (r[`${k}_s`] || 0) + (secs[k] || 0);
    r.provisional = true;
  }
  return [...byDate.values()].sort((x, y) => (x.local_date < y.local_date ? -1 : 1));
}

module.exports = { SYSTEM_SIGNAL, roll, finalize, purge, createMaintenance, daily, stateSeconds, keyOf, localParts, writerLock, LIMITS, HOUR };
