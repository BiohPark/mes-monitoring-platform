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
const { whole, zoneOr } = require('./settings');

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

// The shown changes that hold, oldest first (E1). Rows come in id order — the order they were written. Their times follow
// it as long as the clock runs forward; after it was set back, later rows carry earlier times, and the earlier rows then
// lie in what was still to come. The later id wins: a change written afterwards for an earlier time ends every change
// that claims to come after it. `start`: the row that holds at the beginning of the range (the highest id before it).
function inForce(rows, start = null) {
  const out = []; const from = start ? BigInt(start.id) : null;
  for (const r of rows) {
    if (from !== null && BigInt(r.id) <= from) continue;
    const at = new Date(r.at_utc).getTime();
    while (out.length && new Date(out[out.length - 1].at_utc).getTime() > at) out.pop();
    out.push(r);
  }
  return out;
}
const SHOWN_COLS = 'id, at_utc, to_state, gray_kind, reason_code, value';
const keyOfRow = t => keyOf(t.to_state, t.gray_kind, t.reason_code);
const change = t => ({ at_utc: t.at_utc, key: keyOfRow(t) });

// Seconds per key of one signal in [h, he) — a whole hour, or the part of the running one that has passed. The same rule
// for a closed hour (finalizeOne) and for one that is not closed yet (liveSeconds), so a report does not change when its
// hours close. hasRaw: any sample in the hour; last: the newest sample before it { observed_utc, quality }.
// A silent hour does not stretch the last Green: without any raw row, all but hold and disabled time is unknown — from
// the moment the sample before it became too old. A source collected every two hours leaves every other hour empty, and
// that hour is known (U6). A signal without a staleness rule gets the default patience here: "never stale" on the screen
// must not turn a stopped engine into Green hours. A failed collection (2) gets the patience only, as live.
function hourSeconds({ startKey, changes, hasRaw, last, sig, h, he }) {
  if (hasRaw) return stateSeconds(startKey, changes, h, he);
  const until = last && sig.interval_s ? new Date(last.observed_utc).getTime() + silenceLimitMs(sig.stale_after_s, last.quality === 2 ? 0 : sig.interval_s) : h.getTime();
  const cut = new Date(Math.min(he.getTime(), Math.max(h.getTime(), Math.floor(until / 1000) * 1000)));
  const secs = cut > h ? stateSeconds(startKey, changes, h, cut) : {};
  const before = changes.filter(c => new Date(c.at_utc) < cut);
  const rest = cut < he ? stateSeconds(before.length ? before[before.length - 1].key : startKey, changes, cut, he) : {};
  for (const [k, v] of Object.entries(rest)) { const to = k === 'hold' || k === 'disabled' ? k : 'unknown'; secs[to] = (secs[to] || 0) + v; }
  return secs;
}

// --- the one storage writer
// waitMs stays below the request timeout (30 s): a busy lock comes back as EWRITER_BUSY from the server, not as a request
// timeout that would read as "the database is away"
async function writerLock(req, waitMs = 20000) {
  const rc = (await req().input('w', sql.Int, waitMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'mmp_storage_writer', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @w; SELECT @rc AS rc")).recordset[0].rc;
  if (rc < 0) throw Object.assign(new Error('storage writer busy'), { code: 'EWRITER_BUSY' });
}
// administration saves one at a time (api.js). Whoever needs both takes this one first. -> false: not got in waitMs
// (below the request timeout, as above)
const adminLock = async (req, waitMs = 10000) => (await req().input('w', sql.Int, waitMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'mmp_admin_save', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @w; SELECT @rc AS rc")).recordset[0].rc >= 0;
// generation(): the engine's number (engine.js, S-29). Read again under the lock, as in the engine's own transactions: when
// another engine has started on this database meanwhile, this process closes, sums and deletes nothing more
async function inTx(pool, fn, generation = null) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const req = () => new sql.Request(tx);
  try {
    await writerLock(req);
    const mine = generation ? generation() : null;
    if (mine) {
      const g = await getSetting(req, 'engine_generation');
      if (g != null && Number(g) !== mine) throw Object.assign(new Error('another engine owns this database'), { code: 'ESUPERSEDED' });
    }
    const out = await fn(req); await tx.commit(); return out;
  } catch (e) { await tx.rollback().catch(() => {}); throw e; }
}

async function getSetting(req, key) { const r = (await req().input('k', sql.NVarChar(64), key).query('SELECT value FROM setting WHERE [key] = @k')).recordset[0]; return r ? r.value : null; }
async function setSetting(req, key, value) {
  await req().input('k', sql.NVarChar(64), key).input('v', sql.NVarChar(400), value).query(`MERGE setting AS d USING (SELECT @k AS [key]) AS x ON d.[key] = x.[key]
    WHEN MATCHED THEN UPDATE SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHEN NOT MATCHED THEN INSERT ([key], value, updated_by) VALUES (@k, @v, 'system');`);
}
const earlier = async (pool, now, req = () => pool.request()) => new Date(Math.min(now.getTime(), new Date((await req().query('SELECT SYSUTCDATETIME() AS n')).recordset[0].n).getTime()));
// where each limit cuts, at the time n (the earlier clock): for the runs below, and for what a save of the setting announces
const cutHour = (n, days) => floorHour(new Date(n.getTime() - days * DAY));
const cutBeat = (n, days) => new Date(n.getTime() - days * DAY);
const closeTo = (n, hours) => floorHour(new Date(n.getTime() - hours * HOUR));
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

async function roll(pool, { limit = 200, generation = null } = {}) {
  const cands = (await pool.request().input('n', sql.Int, limit).query(`SELECT TOP (@n) signal_id, hour_utc, config_version
    FROM bucket_state WITH (READCOMMITTEDLOCK, READPAST, FORCESEEK (ix_bucket_state_work (is_final))) WHERE is_final = 0 AND dirty = 1 ORDER BY hour_utc`)).recordset;
  let n = 0;
  for (const c of cands) n += await inTx(pool, req => rollBucket(req, c.signal_id, new Date(c.hour_utc), c.config_version), generation);
  return n;
}

// one signal's shown history in [from, to): what holds at `from` (or null: nothing yet) and the changes inside
async function shownIn(req, id, from, to) {
  const bind = () => req().input('s', sql.Int, id).input('f', sql.DateTime2(3), from).input('t', sql.DateTime2(3), to);
  const start = (await bind().query(`SELECT TOP (1) ${SHOWN_COLS} FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc < @f ORDER BY id DESC`)).recordset[0] || null;
  const rows = (await bind().query(`SELECT ${SHOWN_COLS} FROM state_transition WHERE signal_id = @s AND kind = 'shown' AND at_utc >= @f AND at_utc < @t ORDER BY id`)).recordset;
  return { start, rows: inForce(rows, start) };
}

// --- finalize: one signal's hour, inside a writer transaction
async function finalizeOne(req, sig, h) {
  const he = new Date(h.getTime() + HOUR);
  const bind = q => q.input('s', sql.Int, sig.id).input('h', sql.DateTime2(0), h).input('e', sql.DateTime2(3), he);
  const buckets = (await bind(req()).query('SELECT config_version, dirty FROM bucket_state WITH (UPDLOCK, ROWLOCK, FORCESEEK) WHERE signal_id = @s AND hour_utc = @h')).recordset;
  for (const b of buckets) if (b.dirty) await rollBucket(req, sig.id, h, b.config_version);
  // any raw row of the hour, in any version, failures included
  const raw = (await bind(req()).query('SELECT TOP (1) 1 AS x FROM sample_raw WITH (FORCESEEK) WHERE signal_id = @s AND observed_utc >= @h AND observed_utc < @e')).recordset.length > 0;
  const last = raw ? null : (await bind(req()).query('SELECT TOP (1) observed_utc, quality FROM sample_raw WITH (FORCESEEK) WHERE signal_id = @s AND observed_utc < @h ORDER BY observed_utc DESC')).recordset[0];
  const { start, rows } = await shownIn(req, sig.id, h, he);
  const secs = hourSeconds({ startKey: start ? keyOfRow(start) : 'unknown', changes: rows.map(change), hasRaw: raw, last, sig, h, he });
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

async function finalizeHour(pool, b, selfId, generation) {
  const he = new Date(b.getTime() + HOUR);
  // the signals that had a shown state by the end of the hour, or samples in it (not the platform's own signals)
  const sigs = (await pool.request().input('h', sql.DateTime2(0), b).input('e', sql.DateTime2(3), he).input('self', sql.Int, selfId ?? -1).query(`SELECT s.id, s.config_version, s.stale_after_s, src.interval_s FROM signal s
    JOIN signal_category c ON c.id = s.category_id JOIN target tg ON tg.id = s.target_id LEFT JOIN source src ON src.id = s.source_id
    WHERE s.id <> @self AND NOT ${SYSTEM_SIGNAL} AND (EXISTS (SELECT 1 FROM state_transition t WHERE t.signal_id = s.id AND t.kind = 'shown' AND t.at_utc < @e)
      OR EXISTS (SELECT 1 FROM bucket_state k WHERE k.signal_id = s.id AND k.hour_utc = @h))`)).recordset;
  for (const sig of sigs) await inTx(pool, tx => finalizeOne(tx, sig, b), generation);
  await inTx(pool, async tx => {   // done: only this hour's own mark is taken away
    const p = dateOr(await getSetting(tx, 'finalize_pending_utc'));
    if (p && p.getTime() === b.getTime()) await setSetting(tx, 'finalize_pending_utc', '');
  }, generation);
}

// the first hour there is anything of, or null: where the closing starts on a database that never closed one
async function firstHour(req) {
  const first = (await req().query("SELECT (SELECT MIN(hour_utc) FROM bucket_state) AS b, (SELECT MIN(at_utc) FROM state_transition WHERE kind = 'shown') AS t")).recordset[0];
  const at = [first.b, first.t].filter(Boolean).map(x => floorHour(new Date(x)).getTime());
  return at.length ? new Date(Math.min(...at)) : null;
}

// Close hours up to (now - accept_hours), one hour at a time, at most maxHours per call. Restartable: an hour
// is done again in full if the boundary did not move past it.
// "Now" is the earlier of the database's clock and this machine's (E1): samples are timed by this machine, so with either
// clock ahead of the other the hours would close while their samples are still to come — and a closed hour stays closed.
async function finalize(pool, { selfId = null, maxHours = 24, ready = () => true, generation = null, now = new Date() } = {}) {
  const req = () => pool.request();
  const n = await earlier(pool, now);
  // how late a sample may be is asked for again with every hour, under the lock: a save that raises it takes the same lock
  // (api.js), so once it is saved no further hour is closed by the value of before
  const upTo = async rq => closeTo(n, whole('accept_hours', await getSetting(rq, 'accept_hours')));
  let b = dateOr(await getSetting(req, 'finalized_before_utc'));
  if (!b) {
    const first = await firstHour(req);
    b = await inTx(pool, async tx => { const to = await upTo(tx); const at = first && first < to ? first : to; await setSetting(tx, 'finalized_before_utc', at.toISOString()); return at; }, generation);
  }
  // an hour closed by an earlier run that stopped before finishing it: finish it first
  const pending = dateOr(await getSetting(req, 'finalize_pending_utc'));
  if (pending) await finalizeHour(pool, pending, selfId, generation);
  let hours = 0;
  while (hours < maxHours && b < await upTo(req)) {
    const he = new Date(b.getTime() + HOUR);
    // close the hour for writers first (a sample for it from now on is late), then finalize what is in it: nothing can
    // land in it while or after it is finalized. The hour is remembered until it is done (a restart finishes it).
    const closed = await inTx(pool, async tx => {
      if (he > await upTo(tx)) return false;
      if (!ready()) return false;   // asked for every hour, under the lock: the machine can fall asleep at any time
      const cur = dateOr(await getSetting(tx, 'finalized_before_utc'));
      if (!cur || cur < he) await setSetting(tx, 'finalized_before_utc', he.toISOString());
      await setSetting(tx, 'finalize_pending_utc', b.toISOString());
      return true;
    }, generation);
    if (!closed) break;
    await finalizeHour(pool, b, selfId, generation);
    b = he; hours++;
  }
  return { hours, resumed: !!pending, boundary: b.toISOString() };
}

// The hours whose raw samples may go (of bucket_state b): closed, before @c, and not needed for an hour still open (from @b).
const RAW_DUE = `b.is_final = 1 AND b.hour_utc < @c
        AND (@b IS NULL OR b.hour_utc <= (SELECT DATEADD(second, -3600 - COALESCE(NULLIF(s.stale_after_s, 0), 300) - ISNULL(src.interval_s, 0), @b) FROM signal s LEFT JOIN source src ON src.id = s.source_id WHERE s.id = b.signal_id))`;
const HOURLY_LAST = 'SELECT MAX(y.hour_utc) AS h FROM signal s CROSS APPLY (SELECT TOP (1) hour_utc FROM sample_hourly h WHERE h.signal_id = s.id AND h.hour_utc < @c AND h.is_final = 1 ORDER BY h.hour_utc DESC) y';

// How long each kind is kept is read here, and again inside every transaction that deletes: a save that raises it takes the
// same lock (api.js), so once it is saved nothing more goes by the value of before.
async function purge(pool, now = new Date(), { generation = null } = {}) {
  const own = fn => inTx(pool, fn, generation);
  const kept = async (key, req = () => pool.request()) => whole(key, await getSetting(req, key));
  const batch = await kept('retention_batch');
  // raw: raw_days, but never a sample that an hour still open is judged by: a silent hour asks how long the sample before
  // it holds (hourSeconds). With raw_days short and accept_hours long that sample can be older than raw_days. Per signal:
  // one with a stale rule of a week must not keep everybody's samples for a week.
  const out = { sample_raw: 0, bucket_state: 0, sample_hourly: 0, late_samples: 0, heartbeat: 0, notify_outbox: 0, app_session: 0 };
  // raw: final buckets whose hour ended before the cutoff (hour < cutoff, both whole hours); all of it asked again under the
  // lock (the limit, or how long the signal's samples hold, may have been raised since). Each round goes on behind the last
  // one of the round before: what stays is passed once, not in every round
  const due = async (rq, req) => rq.input('c', sql.DateTime2(0), cutHour(now, await kept('raw_days', req))).input('b', sql.DateTime2(0), await closedFor(null, req));
  let last = null;
  for (let round = 0; round < 1000; round++) {
    const cands = (await (await due(pool.request(), () => pool.request())).input('f', sql.DateTime2(0), last && new Date(last.hour_utc)).input('fs', sql.Int, last && last.signal_id).input('fv', sql.Int, last && last.config_version).query(`SELECT TOP (50) signal_id, hour_utc, config_version
      FROM bucket_state b WITH (READCOMMITTEDLOCK, READPAST, FORCESEEK (ix_bucket_state_work (is_final, hour_utc))) WHERE ${RAW_DUE} AND b.hour_utc >= ISNULL(@f, '2000-01-01')
        AND (@f IS NULL OR b.hour_utc > @f OR b.signal_id > @fs OR (b.signal_id = @fs AND b.config_version > @fv))
      ORDER BY hour_utc, signal_id, config_version OPTION (LOOP JOIN)`)).recordset;
    if (!cands.length) break;
    last = cands[cands.length - 1];
    for (const c of cands) {
      const key = q => q.input('s', sql.Int, c.signal_id).input('h', sql.DateTime2(0), new Date(c.hour_utc)).input('v', sql.Int, c.config_version);
      for (;;) {   // one batch per transaction: the writer lock is released between batches
        const done = await own(async req => {
          const b = (await key(await due(req(), req)).query(`SELECT b.dirty, b.applied_seq, b.max_seq FROM bucket_state b WITH (UPDLOCK, ROWLOCK) WHERE b.signal_id = @s AND b.hour_utc = @h AND b.config_version = @v AND ${RAW_DUE}`)).recordset[0];
          if (!b || b.dirty || String(b.applied_seq) !== String(b.max_seq)) return true;   // not (or no longer) due, or not fully summarized: kept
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
  const hourCut = async req => cutHour(now, await kept('hourly_days', req));
  // up to when hours went is written down with them, in the same transaction: a report of a month that lost hours says so, also
  // when the purge was cut short or hourly_days is raised again later — and of a month that lost none, nothing
  const old = (await pool.request().input('c', sql.DateTime2(0), await hourCut()).query(HOURLY_LAST)).recordset[0].h;
  if (old) for (const { id } of (await pool.request().query('SELECT id FROM signal')).recordset) {
    for (;;) {
      const n = await own(async req => {
        const r = (await req().input('s', sql.Int, id).input('c', sql.DateTime2(0), await hourCut(req)).input('n', sql.Int, batch).query(`DECLARE @gone TABLE (h datetime2(0));
          DELETE TOP (@n) FROM sample_hourly OUTPUT deleted.hour_utc INTO @gone WHERE signal_id = @s AND hour_utc < @c AND is_final = 1;
          SELECT COUNT(*) AS n, MAX(h) AS h FROM @gone`)).recordset[0];
        if (!r.n) return 0;
        const gone = new Date(new Date(r.h).getTime() + HOUR); const was = dateOr(await getSetting(req, 'hourly_purged_before_utc'));
        if (!was || was < gone) await setSetting(req, 'hourly_purged_before_utc', gone.toISOString());
        return r.n;
      });
      out.sample_hourly += n;
      if (n < batch) break;
    }
  }
  for (;;) {
    const n = await own(async req => (await req().input('c', sql.DateTime2(3), new Date(now.getTime() - 30 * DAY)).input('n', sql.Int, batch)
      .query('DELETE TOP (@n) FROM late_samples WHERE received_utc < @c')).rowsAffected[0]);
    out.late_samples += n;
    if (n < batch) break;
  }
  for (;;) {
    const n = await own(async req => (await req().input('b', sql.DateTime2(3), cutBeat(now, await kept('heartbeat_days', req))).input('n', sql.Int, batch).query('DELETE TOP (@n) FROM heartbeat WHERE at_utc < @b')).rowsAffected[0]);
    out.heartbeat += n;
    if (n < batch) break;
  }
  // notifications that are done (sent, skipped or given up) for 30 days; pending ones are never purged
  for (;;) {
    const n = await own(async req => (await req().input('c', sql.DateTime2(3), new Date(now.getTime() - 30 * DAY)).input('n', sql.Int, batch)
      .query("DELETE TOP (@n) FROM notify_outbox WHERE state <> 'pending' AND done_utc < @c")).rowsAffected[0]);
    out.notify_outbox += n;
    if (n < batch) break;
  }
  // sessions that ended more than a day ago (by the database clock, as they are judged)
  for (;;) {
    const n = await own(async req => (await req().input('n', sql.Int, batch).query('DELETE TOP (@n) FROM app_session WHERE expires_utc < DATEADD(day, -1, SYSUTCDATETIME())')).rowsAffected[0]);
    out.app_session += n;
    if (n < batch) break;
  }
  return out;
}

// Called every cycle: roll and finalize at most once a minute; purge once a day at retention_hour_local (display tz).
// One run at a time: a call while the previous run is still going returns { skipped: 'busy' } and does nothing.
// generation: the engine's number; every write here asks for it (inTx).
// ready: may hours be closed (engine.settled)? After an absence (a machine that slept) the engine first writes, into hours still open, from when on nobody was looking (U7); closed before that, the hour would stay as it was.
function createMaintenance({ pool, log = () => {}, now = () => new Date(), selfId = () => null, everyMs = 60000, ready = () => true, generation = null }) {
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
    if (Math.abs(n.getTime() - lastRoll) >= everyMs) {   // (either way: a clock set back must not hold the closing up until it has caught up)
      const t0 = Date.now();
      const rolled = await roll(pool, { generation });
      if (!ready()) return { skipped: 'no_cycle' };   // the machine slept while the rows were rolled up
      const f = await finalize(pool, { selfId: selfId(), ready, generation, now: n });
      last.finalize = { at_utc: new Date().toISOString(), ms: Date.now() - t0, rows: rolled, hours: f.hours };
      lastRoll = n.getTime();
      // (rows are written every minute; only a closed hour is an event — the memory of the last 300 events would hold nothing else)
      if (f.hours || f.resumed) log({ event: 'rollup', rows: rolled, hours: f.hours });
    }
    const tz = zoneOr(s.display_tz);   // (a name that is none would throw here: never purged again)
    const lp = localParts(n, tz);
    // from retention_hour_local on, once a local day (>=, not ==: a machine that is off every day during that hour would
    // otherwise never purge)
    if (lp.hour >= whole('retention_hour_local', s.retention_hour_local) && s.last_purge_local_date !== lp.date) {
      if (!ready()) return { skipped: 'no_cycle' };
      const t0 = Date.now();
      const r = await purge(pool, await earlier(pool, n), { generation });   // by the earlier clock: nothing is deleted before its time
      last.purge = { at_utc: new Date().toISOString(), ms: Date.now() - t0, rows: Object.values(r).reduce((a, x) => a + (Number(x) || 0), 0) };
      await inTx(pool, req => setSetting(req, 'last_purge_local_date', lp.date), generation);
      log({ event: 'purge', local_date: lp.date, ...r });
    }
    return { done: true };
  }
}

// The boundary of the closed hours as a reader may use it: hours before it are final for every signal. The boundary is read
// first and the hour being closed after it: whatever the closing does in between, an hour then is read either as closed
// or as open, never both and never neither.
async function closedFor(pool, req = () => pool.request()) {
  const b = dateOr(await getSetting(req, 'finalized_before_utc'));
  const pend = dateOr(await getSetting(req, 'finalize_pending_utc'));
  return b && pend && pend < b ? pend : b;
}

// What lowering a limit does at the next run, for the person who is about to save it: by the rules the runs use. Of now —
// by the time of the run the clock has moved on a little. before_utc: the end of the last hour that goes (heartbeats: the
// cut); null: nothing is that old yet. Not everything before it has to go: raw samples an open hour is judged by stay.
async function lowering(req, key, to, now = new Date()) {
  const n = await earlier(null, now, req);
  const out = { at_utc: n.toISOString() };
  if (key === 'accept_hours') {
    const from = await closedFor(null, req) || await firstHour(req); const before = closeTo(n, to);
    const more = from && before > from;
    return { kind: 'close', ...out, from_utc: more ? from.toISOString() : null, before_utc: more ? before.toISOString() : null };
  }
  let last = null;
  if (key === 'raw_days') {
    last = (await req().input('c', sql.DateTime2(0), cutHour(n, to)).input('b', sql.DateTime2(0), await closedFor(null, req))
      .query(`SELECT TOP (1) b.hour_utc AS h FROM bucket_state b WHERE ${RAW_DUE} AND b.dirty = 0 AND b.applied_seq = b.max_seq ORDER BY b.hour_utc DESC`)).recordset[0];
  } else if (key === 'hourly_days') last = (await req().input('c', sql.DateTime2(0), cutHour(n, to)).query(HOURLY_LAST)).recordset[0];
  else if (key === 'heartbeat_days') {
    const cut = cutBeat(n, to);
    return { kind: 'delete', ...out, before_utc: (await req().input('c', sql.DateTime2(3), cut).query('SELECT TOP (1) 1 AS x FROM heartbeat WHERE at_utc < @c')).recordset.length ? cut.toISOString() : null };
  }
  return { kind: 'delete', ...out, before_utc: last && last.h ? new Date(new Date(last.h).getTime() + HOUR).toISOString() : null };
}

// Seconds per state of the hours not closed yet, [from, to) with `from` a whole hour: Map(signal id -> [{ h, secs }]), by the
// rule the closing uses (hourSeconds). Of one signal, or of all (the platform's own are the caller's to leave out). A fixed
// number of queries, however many signals and hours. A signal counts from the hour of its first shown state, as closed.
async function liveSeconds(pool, from, to, id = null) {
  const bind = () => pool.request().input('f', sql.DateTime2(3), from).input('t', sql.DateTime2(3), to).input('h', sql.DateTime2(0), from).input('s', sql.Int, id);
  const only = c => (id == null ? '' : ` AND ${c} = @s`);
  const by = rows => { const m = new Map(); for (const r of rows) { if (!m.has(r.signal_id)) m.set(r.signal_id, []); m.get(r.signal_id).push(r); } return m; };
  const sigs = (await bind().query(`SELECT s.id, s.stale_after_s, src.interval_s FROM signal s LEFT JOIN source src ON src.id = s.source_id WHERE 1 = 1${only('s.id')}`)).recordset;
  const starts = new Map((await bind().query(`SELECT s.id AS signal_id, x.* FROM signal s CROSS APPLY (
      SELECT TOP (1) ${SHOWN_COLS} FROM state_transition t WHERE t.signal_id = s.id AND t.kind = 'shown' AND t.at_utc < @f ORDER BY t.id DESC) x WHERE 1 = 1${only('s.id')}`)).recordset.map(r => [r.signal_id, r]));
  const within = by((await bind().query(`SELECT s.id AS signal_id, x.* FROM signal s CROSS APPLY (
      SELECT ${SHOWN_COLS} FROM state_transition t WHERE t.signal_id = s.id AND t.kind = 'shown' AND t.at_utc >= @f AND t.at_utc < @t) x WHERE 1 = 1${only('s.id')} ORDER BY x.id`)).recordset);
  // which hours have samples: a bucket row is written with the first one. The newest sample of an hour is needed only
  // where the hour after it is empty; what came before `from`, only where that hour is
  const buckets = by((await bind().query(`SELECT DISTINCT signal_id, hour_utc FROM bucket_state WHERE is_final IN (0, 1) AND hour_utc >= @h AND hour_utc < @t${only('signal_id')}`)).recordset);
  const lasts = by((await bind().query(`SELECT k.signal_id, l.observed_utc, l.quality FROM (SELECT DISTINCT signal_id, hour_utc FROM bucket_state WHERE is_final IN (0, 1) AND hour_utc >= @h AND hour_utc < @t${only('signal_id')}) k
      CROSS APPLY (SELECT TOP (1) observed_utc, quality FROM sample_raw r WHERE r.signal_id = k.signal_id AND r.observed_utc >= k.hour_utc AND r.observed_utc < DATEADD(hour, 1, k.hour_utc) ORDER BY r.observed_utc DESC) l
      WHERE NOT EXISTS (SELECT 1 FROM bucket_state n WHERE n.signal_id = k.signal_id AND n.hour_utc = DATEADD(hour, 1, k.hour_utc))
    UNION ALL SELECT s.id, l.observed_utc, l.quality FROM signal s
      CROSS APPLY (SELECT TOP (1) observed_utc, quality FROM sample_raw r WHERE r.signal_id = s.id AND r.observed_utc < @h ORDER BY r.observed_utc DESC) l
      WHERE NOT EXISTS (SELECT 1 FROM bucket_state n WHERE n.signal_id = s.id AND n.hour_utc = @h)${only('s.id')}`)).recordset);
  const out = new Map();
  for (const sig of sigs) {
    const start = starts.get(sig.id) || null; const all = inForce(within.get(sig.id) || [], start).map(change);
    if (!start && !all.length) continue;   // no state yet in this time
    const has = new Set((buckets.get(sig.id) || []).map(b => new Date(b.hour_utc).getTime()));
    const seen = (lasts.get(sig.id) || []).sort((a, b) => new Date(a.observed_utc) - new Date(b.observed_utc));
    let key = start ? keyOfRow(start) : 'unknown'; let i = 0; let j = 0; let last = null; const hours = [];
    for (let h = (start ? from : floorHour(new Date(all[0].at_utc))).getTime(); h < to.getTime(); h += HOUR) {
      const he = Math.min(h + HOUR, to.getTime()); const changes = [];
      while (i < all.length && new Date(all[i].at_utc).getTime() < he) changes.push(all[i++]);
      while (j < seen.length && new Date(seen[j].observed_utc).getTime() < h) last = seen[j++];
      hours.push({ h: new Date(h), secs: hourSeconds({ startKey: key, changes, hasRaw: has.has(h), last, sig, h: new Date(h), he: new Date(he) }) });
      if (changes.length) key = changes[changes.length - 1].key;
    }
    out.set(sig.id, hours);
  }
  return out;
}

// Daily aggregate by local date (display tz). Samples and value statistics only from rows of the signal's current
// meaning (config_version): a different target or unit is not mixed in (other_meaning_count says how many there were).
// Seconds per state from the closed hours; hours not closed yet are computed now (liveSeconds) and their day is marked
// provisional (days that have hourly rows already).
async function daily(pool, signalId, tzWindows = 'Korea Standard Time', tz = 'Asia/Seoul') {
  const bnd = await closedFor(pool);
  const rows = (await pool.request().input('b', sql.DateTime2(0), bnd).input('s', sql.Int, signalId).input('tz', sql.NVarChar(64), tzWindows).query(`
    DECLARE @cv int, @unit nvarchar(max); SELECT @cv = config_version, @unit = unit FROM signal WHERE id = @s;   -- (the unit goes with the values: read together)
    SELECT @unit AS unit, CONVERT(char(10), CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date), 23) AS local_date,
      MIN(CASE WHEN config_version = @cv THEN value_min END) AS min_value, MAX(CASE WHEN config_version = @cv THEN value_max END) AS max_value,
      SUM(CASE WHEN config_version = @cv THEN value_sum END) / NULLIF(SUM(CASE WHEN config_version = @cv THEN ok_count END), 0) AS avg_value,
      ISNULL(SUM(CASE WHEN config_version = @cv THEN ok_count + target_fail_count + collector_fail_count END), 0) AS [count],
      ISNULL(SUM(CASE WHEN config_version = @cv THEN target_fail_count END), 0) AS target_fail_count, ISNULL(SUM(CASE WHEN config_version = @cv THEN collector_fail_count END), 0) AS collector_fail_count,
      ISNULL(SUM(CASE WHEN config_version <> @cv THEN ok_count + target_fail_count + collector_fail_count END), 0) AS other_meaning_count,
      ${KEYS.map(k => `ISNULL(SUM(CASE WHEN is_final = 1 AND hour_utc < @b THEN ${k}_s END), 0) AS ${k}_s`).join(', ')}
    FROM sample_hourly WHERE signal_id = @s GROUP BY CAST((hour_utc AT TIME ZONE 'UTC') AT TIME ZONE @tz AS date) ORDER BY local_date`)).recordset;
  const dbNow = new Date((await pool.request().query('SELECT SYSUTCDATETIME() AS n')).recordset[0].n);
  const byDate = new Map(rows.map(r => [r.local_date, r]));
  const from = bnd || (rows.length ? new Date((await pool.request().input('s', sql.Int, signalId).query('SELECT MIN(hour_utc) AS h FROM sample_hourly WHERE signal_id = @s')).recordset[0].h) : dbNow);   // (nothing closed yet: all of it)
  for (const { h, secs } of (from < dbNow && (await liveSeconds(pool, from, dbNow, signalId)).get(signalId)) || []) {
    const date = localParts(h, tz).date;
    const r = byDate.get(date);
    if (!r) continue;   // a day without any hourly row yet is not listed (B3b: the query contract lists provisional days)
    for (const k of KEYS) r[`${k}_s`] = (r[`${k}_s`] || 0) + (secs[k] || 0);
    r.provisional = true;
  }
  return [...byDate.values()].sort((x, y) => (x.local_date < y.local_date ? -1 : 1));
}

module.exports = { SYSTEM_SIGNAL, roll, finalize, purge, createMaintenance, daily, closedFor, liveSeconds, inForce, shownIn, SHOWN_COLS, stateSeconds, keyOf, localParts, writerLock, adminLock, HOUR, lowering };
