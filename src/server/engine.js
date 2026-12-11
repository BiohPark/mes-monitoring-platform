'use strict';
// Collection scheduler: reloads configuration every cycle (no restart), runs due sources in isolation
// (per-source concurrency 1, hard timeout, overrun skipped and recorded), turns results into samples,
// evaluates RAG, writes states/transitions/alerts, a heartbeat row and the platform's own signal.
// Every finished result is evaluated exactly once, in completion order; a signal's writes for a cycle share one transaction.
const { sql, expressLimitBytes } = require('./db');
const rag = require('./rag');
const { adapters } = require('./collectors');
const { makeClassifier } = require('./classify');
const { createAlerts } = require('./alerts');
const { activeFor, startOf } = require('./maintenance');
const { writerLock } = require('./retention');
const { createPerf } = require('./perf');

const DEFAULT_POLICY = { direction: 'high', amber_on: null, red_on: null, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900 };
const SELF = { category: 'platform', target: 'platform', metric: 'self', name: 'Platform' };
const SELF_POLICY = { direction: 'high', amber_on: null, red_on: 1, inclusive: true, enter_n: 1, exit_n: 1, target_fail_state: 'red', gray_escalate_s: 0 };
// A7: history tables are never deleted; the database's size is watched instead. Amber at 70 % of the Express data
// limit of its version (db.js expressLimitBytes), never Red (an alarm, not an outage). Fixed here: not editable like a site signal's policy.
const CAP = { category: 'platform', target: 'platform', metric: 'capacity_pct', name: 'Database capacity' };
const CAP_POLICY = { direction: 'high', amber_on: 70, red_on: null, inclusive: true, enter_n: 1, exit_n: 1, target_fail_state: 'amber', gray_escalate_s: 0 };
const CAP_EVERY_MS = 3600e3;

async function settings(pool) {
  const out = {};
  for (const r of (await pool.request().query('SELECT [key], value FROM setting')).recordset) out[r.key] = r.value;
  return out;
}

// budgetMs: how long a cycle waits for due sources before moving on (default half a cycle). A slower source's
// result is queued and evaluated by a later cycle, so it never delays the others.
function createEngine({ pool, log = () => {}, now = () => new Date(), env = process.env, logDir, graceMs = 2000, budgetMs = null }) {
  const alerts = createAlerts({ pool, logDir, log });
  const running = new Map();   // source_id -> promise still in flight
  const aborts = new Map();    // source_id -> AbortController of that call (stop() cancels them)
  const deadlines = new Map(); // source_id -> its deadline timer (stop() clears those of calls it leaves behind)
  const lastRun = new Map();   // source_id -> ms
  // a source switched off and on again starts fresh: collected at once, and a result of a call started before it was
  // switched back on (it belongs to the time it was off) is dropped
  const sourceOff = new Set(); const sourceOnAt = new Map();
  const pending = [];          // finished results in completion order, not yet evaluated (never overwritten)
  const health = { lastFullSaveMs: null, lastCycleMs: null, lastSaveFailures: 0, cycleS: 10 };   // in memory: answers even when the DB does not
  let timer = null; let stopped = true; let processStart = now(); let restartCount = 0; let selfSignalId = null; let capSignalId = null; let lastCapMs = null; let capBusy = false;
  let generation = 0; let resultSeq = 0;   // S-29: every result is (generation, seq); generation rises on every start

  async function ensureSelfSignal() {
    selfSignalId = await ensurePlatformSignal(SELF, 1);
    capSignalId = await ensurePlatformSignal(CAP, null, 70);   // the row matches CAP_POLICY (the engine evaluates with CAP_POLICY)
    return selfSignalId;
  }
  // the platform's own signals (created at start, not by the migration: a new one needs no new 001)
  async function ensurePlatformSignal(SIG, redOn, amberOn = null) {
    const r = await pool.request().input('t', sql.NVarChar(128), SIG.target).input('c', sql.NVarChar(32), SIG.category).input('m', sql.NVarChar(64), SIG.metric).input('n', sql.NVarChar(128), SIG.name).input('ro', sql.Float, redOn).input('ao', sql.Float, amberOn).batch(`
      IF NOT EXISTS (SELECT 1 FROM target WHERE name = @t) INSERT target (name, kind) VALUES (@t, 'platform');
      DECLARE @tid int = (SELECT id FROM target WHERE name = @t), @cid int = (SELECT id FROM signal_category WHERE code = @c);
      IF NOT EXISTS (SELECT 1 FROM signal WHERE category_id = @cid AND target_id = @tid AND metric = @m)
        INSERT signal (name, category_id, target_id, metric, source_id, stale_after_s) VALUES (@n, @cid, @tid, @m, NULL, 0);
      DECLARE @sid int = (SELECT id FROM signal WHERE category_id = @cid AND target_id = @tid AND metric = @m);
      IF NOT EXISTS (SELECT 1 FROM rag_policy WHERE signal_id = @sid)
        INSERT rag_policy (signal_id, direction, amber_on, red_on, inclusive, enter_n, exit_n, gray_escalate_s) VALUES (@sid, 'high', @ao, @ro, 1, 1, 1, 0);
      SELECT @sid AS id;`);
    return r.recordset[0].id;
  }

  // data files of this database against the Express limit (the same figure diagnostics shows); not Express or not
  // readable: Gray with its own reason, and the last figure is not kept
  async function measureCapacity(at) {
    try {
      const r = (await pool.request().query(`SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS ed, CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(32)) AS pv,
        (SELECT SUM(CAST(size AS bigint)) * 8192 FROM sys.database_files WHERE type_desc = 'ROWS') AS bytes`)).recordset[0];
      if (r.ed !== 4) return { ts_utc: at, value: null, quality: 'collector_fail', reason_code: 'not_express' };
      if (!(Number(r.bytes) > 0)) return { ts_utc: at, value: null, quality: 'collector_fail', reason_code: 'capacity_query_failed' };
      return { ts_utc: at, value: Number(r.bytes) / expressLimitBytes(r.pv) * 100, quality: 'ok', reason_code: null };
    } catch (e) {
      log({ event: 'capacity_query_failed', code: e.code || e.name, number: e.number });
      return { ts_utc: at, value: null, quality: 'collector_fail', reason_code: 'capacity_query_failed' };
    }
  }

  async function loadConfig() {
    // signals before sources: a source changed in between makes its signals' versions newer than the ones read here,
    // so results collected with the new source configuration fail the version check (dropped), never the other way
    const signals = await pool.request().query(`SELECT s.id, s.config_version, s.name, s.category_id, c.code AS category, s.target_id, t.name AS target_name, t.enabled AS target_enabled,
          s.metric, s.source_id, s.stale_after_s, s.hold_reason, s.enabled, src.enabled AS source_enabled, s.service_group_id,
          p.direction, p.amber_on, p.red_on, p.inclusive, p.enter_n, p.exit_n, p.target_fail_state, p.gray_escalate_s, p.id AS policy_id
        FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target t ON t.id = s.target_id LEFT JOIN rag_policy p ON p.signal_id = s.id
          LEFT JOIN source src ON src.id = s.source_id`);
    const [sources, states, fcm, windows] = await Promise.all([
      pool.request().query('SELECT * FROM source'),
      pool.request().query('SELECT * FROM signal_state'),
      pool.request().query('SELECT * FROM failure_class_map'),
      pool.request().query('SELECT id, scope, scope_id, kind, start_utc, end_utc, weekdays, local_start, duration_min, tz, enabled FROM maintenance_window WHERE enabled = 1'),
    ]);
    const st = new Map(states.recordset.map(r => [r.signal_id, r]));
    return { sources: new Map(sources.recordset.map(r => [r.id, r])), signals: signals.recordset, states: st, classify: makeClassifier(fcm.recordset), windows: windows.recordset };
  }

  const policyOf = s => (s.policy_id == null ? { ...DEFAULT_POLICY } : {
    direction: s.direction, amber_on: s.amber_on, red_on: s.red_on, inclusive: !!s.inclusive, enter_n: s.enter_n, exit_n: s.exit_n, target_fail_state: s.target_fail_state, gray_escalate_s: s.gray_escalate_s,
  });

  // switched off: the signal, its target, or the source that collects it (S-32: a switched-off source used to leave the
  // signal "on" but never collected, with its alerts open)
  const active = s => !!s.enabled && !!s.target_enabled && (s.source_id == null || !!s.source_enabled);

  // One transaction for writes that belong together (state, transition, alert, sample); notifications after commit.
  // Every transaction here writes storage or state: it takes the storage writer lock first (retention.js). Retried at
  // most twice on a lock or connection error; a commit whose acknowledgement was lost is caught by the retry cursor.
  // write-path timings for diagnostics (D2): lock wait and begin -> commit per attempt, notifications and back-off excluded
  const perf = createPerf();
  const RETRY = new Set([1205, 1222]); const RETRY_CODES = new Set(['ETIMEOUT', 'ESOCKET', 'ECONNRESET', 'EWRITER_BUSY']);
  async function inTx(fn) {
    for (let attempt = 0; ; attempt++) {
      const tx = new sql.Transaction(pool);
      const notes = [];
      let out;
      const t0 = performance.now(); let tl = null; let tLock = null;
      try {
        await tx.begin();
        const req = () => new sql.Request(tx);
        tl = performance.now();
        await writerLock(req);
        tLock = performance.now() - tl;
        out = await fn(req, notes);
        await tx.commit();
        perf.add({ lock_ms: tLock, tx_ms: performance.now() - t0 });
      } catch (e) {
        await tx.rollback().catch(() => {});
        const retry = attempt < 2 && (RETRY.has(e.number) || RETRY_CODES.has(e.code));
        // a lock that was not got: how long it was waited for (a 30 s wait that failed is the number that matters)
        perf.add({ lock_ms: tLock ?? (tl != null ? performance.now() - tl : null), tx_ms: null, failed: e.number || e.code || e.name || 'error', gave_up: !retry });
        if (!retry) throw e;
        await new Promise(r => setTimeout(r, 100 + Math.random() * 200));
        continue;
      }
      for (const n of notes) await alerts.deliver(n).catch(e => log({ event: 'alert_delivery_failed', alert_id: String(n.id), code: e.code || e.name }));
      return out;
    }
  }

  // Run one source with a hard deadline. Never throws. A still-running previous call -> overrun skip.
  // At the deadline the adapter is told to stop (ctx.signal): HTTP aborts the request, SQL cancels the query.
  // per-source collection statistics for diagnostics (memory only, from this process start)
  const sourceStats = new Map();
  function noteRun(id, r, ms) {
    const st = sourceStats.get(id) || { runs: 0, fails: 0, overrun_skips: 0, abandoned: 0, last_utc: null, last_ms: null, last_quality: null, last_reason: null, last_ok_utc: null };
    const at = new Date().toISOString();
    if (r.skipped) { st.overrun_skips++; sourceStats.set(id, st); return; }
    const bad = (r.samples || []).find(x => x.quality !== 'ok');
    st.runs++; st.last_utc = at; st.last_ms = ms;
    st.last_quality = bad ? bad.quality : 'ok'; st.last_reason = bad ? bad.reason_code || null : null;
    if (bad) st.fails++; else st.last_ok_utc = at;
    if (r.timedOut) st.abandoned++;
    sourceStats.set(id, st);
  }

  function runSource(src) {
    const t0 = Date.now();
    return runSourceRaw(src).then(r => { noteRun(src.id, r, Date.now() - t0); return r; });
  }
  function runSourceRaw(src) {
    if (running.has(src.id)) return Promise.resolve({ skipped: true, samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_skipped_overrun' }] });
    const adapter = adapters.get(src.source_type);
    if (!adapter) return Promise.resolve({ samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }] });
    let cfg;
    try { cfg = JSON.parse(src.config_json || '{}'); } catch { return Promise.resolve({ samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_internal' }] }); }
    const ac = new AbortController();
    aborts.set(src.id, ac);
    const ctx = { env, timeout_ms: src.timeout_ms, max_rows: src.max_rows, max_bytes: src.max_bytes, signal: ac.signal };
    const p = Promise.resolve().then(() => adapter.collect(cfg, ctx));
    running.set(src.id, p);
    p.catch(() => {}).finally(() => { running.delete(src.id); aborts.delete(src.id); deadlines.delete(src.id); });
    let t;
    const deadline = new Promise(res => { t = setTimeout(() => { ac.abort(); res({ timedOut: true }); }, src.timeout_ms + graceMs); });
    deadlines.set(src.id, t);
    return Promise.race([p.then(samples => ({ samples }), () => ({ samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }] })), deadline])
      .then(r => (r.timedOut ? { samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }], timedOut: true } : r))
      .then(r => {
        if (!Array.isArray(r.samples)) r.samples = [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }];
        return r;
      })
      .finally(() => clearTimeout(t));
  }

  async function saveState(req, signalId, next) {
    const r = req().input('id', sql.Int, signalId);
    r.input('st', sql.NVarChar(8), next.state).input('gk', sql.NVarChar(8), next.state === 'gray' ? next.gray_kind : null)
      .input('since', sql.DateTime2(3), next.since_utc).input('ps', sql.NVarChar(8), next.pending_state || null).input('pc', sql.Int, next.pending_count || 0)
      .input('lq', sql.NVarChar(16), next.last_quality || null).input('lr', sql.NVarChar(64), next.last_reason_code || null).input('lv', sql.Float, next.last_value ?? null)
      .input('ls', sql.DateTime2(3), next.last_sample_utc || null).input('lo', sql.DateTime2(3), next.last_ok_utc || null).input('ek', sql.NVarChar(200), next.eval_key || null);
    // raw_*: under a hold, what the samples say; otherwise the shown state itself (so a hold can start from it)
    const held = !!next.hold_kind;
    r.input('rs', sql.NVarChar(8), held ? next.raw_state : next.state).input('rsi', sql.DateTime2(3), held ? next.raw_since_utc : next.since_utc)
      .input('rps', sql.NVarChar(8), (held ? next.raw_pending_state : next.pending_state) || null).input('rpc', sql.Int, (held ? next.raw_pending_count : next.pending_count) || 0)
      .input('rr', sql.NVarChar(64), (held ? next.raw_reason_code : next.last_reason_code) || null).input('hk', sql.NVarChar(12), held ? next.hold_kind : null).input('hw', sql.Int, held ? next.hold_window_id ?? null : null)
      .input('lg', sql.Int, next.last_gen ?? null).input('lsq', sql.BigInt, next.last_seq ?? null);
    await r.query(`MERGE signal_state AS d USING (SELECT @id AS signal_id) AS s ON d.signal_id = s.signal_id
        WHEN MATCHED THEN UPDATE SET state = @st, gray_kind = @gk, since_utc = @since, pending_state = @ps, pending_count = @pc, last_quality = @lq, last_reason_code = @lr, last_value = @lv, last_sample_utc = @ls, last_ok_utc = @lo, eval_key = @ek,
          raw_state = @rs, raw_since_utc = @rsi, raw_pending_state = @rps, raw_pending_count = @rpc, raw_reason_code = @rr, hold_kind = @hk, hold_window_id = @hw, last_gen = @lg, last_seq = @lsq
        WHEN NOT MATCHED THEN INSERT (signal_id, state, gray_kind, since_utc, pending_state, pending_count, last_quality, last_reason_code, last_value, last_sample_utc, last_ok_utc, eval_key,
          raw_state, raw_since_utc, raw_pending_state, raw_pending_count, raw_reason_code, hold_kind, hold_window_id, last_gen, last_seq)
          VALUES (@id, @st, @gk, @since, @ps, @pc, @lq, @lr, @lv, @ls, @lo, @ek, @rs, @rsi, @rps, @rpc, @rr, @hk, @hw, @lg, @lsq);`);
  }

  // kind 'shown' drives alerts; 'raw' (under a hold) is history only. alerting false: the caller handles the alert itself
  async function saveTransition(req, notes, signal, tr, kind = 'shown', alerting = true) {
    await req().input('s', sql.Int, signal.id).input('k', sql.NVarChar(5), kind).input('f', sql.NVarChar(8), tr.from_state).input('t', sql.NVarChar(8), tr.to_state).input('gk', sql.NVarChar(8), tr.gray_kind)
      .input('at', sql.DateTime2(3), tr.at_utc).input('v', sql.Float, tr.value).input('q', sql.NVarChar(16), tr.quality).input('r', sql.NVarChar(64), tr.reason_code)
      .query('INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, value, quality, reason_code, kind) VALUES (@s, @f, @t, @gk, @at, @v, @q, @r, @k)');
    if (alerting) await alerts.onTransition(req, signal, tr, notes);
  }

  const evalKeyOf = signal => `${alerts.dedupKey(signal)}#v${signal.config_version ?? 1}`;   // what the state was built on
  async function apply(req, notes, signal, prev, result) {
    let next = result.next;
    const key = evalKeyOf(signal);
    if (next.eval_key !== key) next = { ...next, eval_key: key };
    if (next !== prev) await saveState(req, signal.id, next);
    if (result.transition) await saveTransition(req, notes, signal, result.transition);
    return next;
  }

  // the raw state of a stored row: under a hold the raw_* columns (raw Gray is unknown), otherwise the row itself
  const rawOf = st => (!st ? null : !st.hold_kind ? (st.state === 'gray' && st.gray_kind === 'hold' ? { ...st, gray_kind: 'unknown' } : st) : { ...st, state: st.raw_state || 'gray', gray_kind: (st.raw_state || 'gray') === 'gray' ? 'unknown' : null,
    since_utc: st.raw_since_utc || st.since_utc, pending_state: st.raw_pending_state || null, pending_count: st.raw_pending_count || 0, last_reason_code: st.raw_reason_code || null, hold_kind: null, hold_window_id: null });

  // Target or metric changed: the old state and its consecutive counts belong to something else. Start over as unknown.
  async function restart(req, notes, signal, prev, at) {
    const r = rag.forceGray(prev, 'unknown', 'key_changed', at);
    const next = { ...r.next, pending_state: null, pending_count: 0, last_value: null, eval_key: evalKeyOf(signal) };
    await saveState(req, signal.id, next);
    if (r.transition) await saveTransition(req, notes, signal, r.transition);
    return next;
  }

  const STATE_COLS = ['state', 'gray_kind', 'since_utc', 'pending_state', 'pending_count', 'last_quality', 'last_reason_code', 'last_value', 'last_sample_utc', 'last_ok_utc', 'eval_key', 'last_gen', 'last_seq', 'hold_kind'];
  const norm = v => (v instanceof Date ? v.getTime() : v == null ? null : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : typeof v === 'bigint' ? Number(v) : v);
  const sameState = (a, b) => !!a && STATE_COLS.every(k => String(norm(a[k]) ?? '') === String(norm(b[k]) ?? ''));
  const QUALITY = { ok: 0, target_fail: 1, collector_fail: 2 };
  const HOUR = 3600000;
  async function insertSample(req, signal, sample, closedBefore) {
    const at = new Date(sample.ts_utc); const h = new Date(Math.floor(at.getTime() / HOUR) * HOUR);
    const r = req().input('s', sql.Int, signal.id).input('o', sql.DateTime2(3), at).input('g', sql.Int, generation).input('v', sql.Int, signal.config_version ?? 1)
      .input('val', sql.Float, sample.value).input('q', sql.TinyInt, QUALITY[sample.quality]).input('r', sql.VarChar(64), sample.reason_code || null).input('h', sql.DateTime2(0), h);
    const late = () => r.query('INSERT late_samples (signal_id, observed_utc, generation, config_version, value, quality, reason_code) VALUES (@s, @o, @g, @v, @val, @q, @r)').then(() => 'late');
    if (closedBefore && h < closedBefore) return late();   // the hour is closed: kept 30 days, never summarized
    // a bucket already final (finalize moved past the hour while this result waited) is closed too
    const fin = (await req().input('s', sql.Int, signal.id).input('h', sql.DateTime2(0), h).input('v', sql.Int, signal.config_version ?? 1)
      .query('SELECT is_final FROM bucket_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @s AND hour_utc = @h AND config_version = @v')).recordset[0];
    if (fin && fin.is_final) return late();
    // storage gate lock rules: the bucket row first (UPDLOCK, ROWLOCK, no HOLDLOCK: new keys come from the one writer),
    // then the raw row, then the bucket's max_seq
    await r.query(`MERGE bucket_state WITH (UPDLOCK, ROWLOCK) AS d USING (SELECT @s AS signal_id, @h AS hour_utc, @v AS config_version) AS x
        ON d.signal_id = x.signal_id AND d.hour_utc = x.hour_utc AND d.config_version = x.config_version
        WHEN MATCHED THEN UPDATE SET dirty = 1 WHEN NOT MATCHED THEN INSERT (signal_id, hour_utc, config_version, dirty, max_seq) VALUES (@s, @h, @v, 1, 0);
      DECLARE @seq TABLE (n bigint);
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality, reason_code) OUTPUT inserted.ingest_seq INTO @seq VALUES (@s, @o, @g, @v, @val, @q, @r);
      UPDATE bucket_state SET max_seq = (SELECT MAX(n) FROM @seq) WHERE signal_id = @s AND hour_utc = @h AND config_version = @v;`);
    return 'raw';
  }

  // A cycle that throws (database gone, configuration unreadable) is a failed save for health, not "nothing happened".
  async function runCycle(opts) {
    try { return await cycle(opts); } catch (e) {
      health.lastCycleMs = Date.now(); health.lastSaveFailures = Math.max(1, health.lastSaveFailures);
      throw e;
    }
  }

  let cutBudget = null; let stopRequested = false;   // stop() ends the budget wait at once: the cycle evaluates what has finished and saves it
  async function cycle({ force = false } = {}) {   // force: run every source now (tests)
    const started = now();
    const t0 = Date.now();
    const cfg = await loadConfig();
    if (stopRequested && !force) return { stopped: true };   // a stop came while configuration loaded: read and start nothing more
    if (selfSignalId == null) await ensureSelfSignal();
    const nowMs = started.getTime();

    // 1. which sources are due (only for enabled signals on enabled targets)
    const used = new Set(cfg.signals.filter(s => active(s) && s.source_id != null).map(s => s.source_id));
    for (const s of cfg.sources.values()) {
      if (!s.enabled) { sourceOff.add(s.id); lastRun.delete(s.id); } else if (sourceOff.delete(s.id)) sourceOnAt.set(s.id, nowMs);
    }
    const setting = await settings(pool);
    if (stopRequested && !force) return { stopped: true };   // ... or while settings loaded
    const budget = budgetMs ?? Math.max(200, Number(setting.cycle_s || 10) * 500);
    // a source being tested from diagnostics waits for the next cycle (one call per source at a time; no sample for the
    // wait). Decided here, with no await between this check and runSource: a test cannot start in between
    const due = [...cfg.sources.values()].filter(s => s.enabled && used.has(s.id) && !probing.has(s.id) && (force || nowMs - (lastRun.get(s.id) ?? -Infinity) >= s.interval_s * 1000));
    // what each signal meant when these calls started: a result is applied only to the same target and metric
    const keysAtStart = new Map(cfg.signals.map(x => [x.id, evalKeyOf(x)]));
    const all = due.map(src => {
      if (!running.has(src.id)) lastRun.set(src.id, nowMs);
      return runSource(src).then(r => { pending.push({ ...r, source_id: src.id, started_ms: nowMs, keys: keysAtStart, gen: generation, seq: ++resultSeq, ts_utc: now() }); });
    });
    let bt;
    if (!stopRequested) await Promise.race([Promise.all(all), new Promise(r => { bt = setTimeout(r, budget); cutBudget = r; })]);
    clearTimeout(bt); cutBudget = null;
    const batch = pending.splice(0);   // everything finished so far, in completion order (late ones from earlier cycles first)
    const bySource = new Map();
    for (const r of batch) {
      if (r.started_ms < (sourceOnAt.get(r.source_id) ?? -Infinity)) continue;   // started before the source was switched back on
      if (r.skipped && r.started_ms === sourceOnAt.get(r.source_id)) continue;   // an old call still running when it came back: not a failure of the new one
      if (!bySource.has(r.source_id)) bySource.set(r.source_id, []); bySource.get(r.source_id).push(r);
    }
    const ts = now();
    let targetFail = 0, collectorFail = 0, saveFailed = 0, discarded = 0;   // discarded: signals whose meaning changed since this cycle read it
    const skipped = batch.filter(r => r.skipped).length;
    const openKeys = await alerts.openKeys();

    // 2. every signal: disabled / key changed / hold / not collectable / samples / stale
    const evalStates = [];
    for (const s of cfg.signals) {
      if (s.id === selfSignalId || s.id === capSignalId) continue;   // the platform's own signals: evaluated below, never held
      const prev = cfg.states.get(s.id) || null;
      // S-30: held by its hold_reason, else by a maintenance window active at the cycle time (the earliest-started one,
      // then the lowest id, is recorded)
      const wins = s.hold_reason ? [] : activeFor(cfg.windows, s, ts.getTime()).map(w => ({ id: w.id, start: startOf(w, ts.getTime()) })).sort((a, b) => a.start - b.start || a.id - b.id);
      const heldBy = s.hold_reason ? 'hold' : wins.length ? 'maintenance' : null;
      const windowId = heldBy === 'maintenance' ? wins[0].id : null;
      if (!active(s)) {   // switched off: no collection, no notification; open alerts close and the state starts over when back on
        const why = !s.enabled ? 'signal_disabled' : !s.target_enabled ? 'target_disabled' : 'source_disabled';
        const toGray = prev && !(prev.state === 'gray' && prev.gray_kind === 'unknown' && prev.last_reason_code === why && !prev.hold_kind);
        if (!toGray && !openKeys.has(s.id)) continue;
        try {
          await inTx(async (req, notes) => {
            // decided again under the lock: switched back on while this cycle waited -> nothing to do here
            const now2 = (await req().input('id', sql.Int, s.id).query(`SELECT s.enabled, t.enabled AS te, src.enabled AS se, s.source_id FROM signal s JOIN target t ON t.id = s.target_id
              LEFT JOIN source src ON src.id = s.source_id WHERE s.id = @id`)).recordset[0];
            if (now2 && now2.enabled && now2.te && (now2.source_id == null || now2.se)) return;
            const cur = (await req().input('id', sql.Int, s.id).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null;
            if (cur && !(cur.state === 'gray' && cur.gray_kind === 'unknown' && cur.last_reason_code === why && !cur.hold_kind)) {
              const r = rag.forceGray(cur, 'unknown', why, ts); await apply(req, notes, s, cur, { ...r, next: { ...r.next, hold_kind: null, hold_window_id: null } });
            }
            await alerts.closeFor(req, s, why, ts, (cur && cur.hold_kind) || heldBy ? null : notes);   // off wins over a hold; silent when held
          });
        } catch (e) { saveFailed++; log({ event: 'signal_eval_failed', signal_id: s.id, code: e.code || e.name }); }
        continue;
      }
      const policy = policyOf(s);
      try {
        const att = {};   // counted by the attempt that commits
        const next = await inTx(async (req, notes) => {
          att.tf = 0; att.cf = 0; att.disc = 0;
          // S-29, under the storage writer lock: the signal still means what this cycle read (else its results are
          // dropped and it waits for the next cycle), and the state is read again (a retried transaction sees what an
          // earlier attempt committed)
          const ver = (await req().input('id', sql.Int, s.id).query('SELECT config_version FROM signal WHERE id = @id')).recordset[0];
          if (!ver || ver.config_version !== (s.config_version ?? 1)) { att.disc++; return null; }
          let base = (await req().input('id', sql.Int, s.id).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null;
          const wasHeld = !!(base && base.hold_kind);
          const quiet = wasHeld || heldBy ? null : notes;   // no notification while held (before or now)
          const key = alerts.dedupKey(s); const evalKey = evalKeyOf(s);
          const openNow = (await req().input('s', sql.Int, s.id).query("SELECT dedup_key FROM alert WHERE signal_id = @s AND status <> 'resolved'")).recordset.map(r => r.dedup_key);
          const openOld = openNow.some(k => k !== key);   // an open alert under the old target or metric
          if (openOld) await alerts.closeFor(req, s, 'key_changed', ts, quiet);
          const keyChanged = base && (openOld || (base.eval_key != null && base.eval_key !== evalKey));
          // same target and metric, new meaning (unit, source configuration): the alert of the old meaning ends too
          if (keyChanged && !openOld && openNow.length) await alerts.closeFor(req, s, 'config_changed', ts, quiet);
          // raw: what the samples say. Outside a hold it is the shown state; under one, the raw_* columns
          let raw = rawOf(base);
          const rawTr = [];
          let cursor = null;
          if (keyChanged) {
            if (!wasHeld && !heldBy) { base = await restart(req, notes, s, base, ts); raw = base; }
            else {   // held: the raw state starts over (recorded as a raw transition), shown stays held
              const r = rag.forceGray(raw, 'unknown', 'key_changed', ts);
              raw = { ...r.next, pending_state: null, pending_count: 0, last_value: null, eval_key: evalKey };
              if (r.transition) rawTr.push(r.transition);
            }
          }
          const step = r => { raw = r.next; if (r.transition) rawTr.push(r.transition); };
          let notBefore = keyChanged ? ts.getTime() : -Infinity;   // transitions stay in time order
          if (raw && rag.isOff(raw)) { step(rag.forceGray(raw, 'unknown', 'switched_on', ts)); notBefore = ts.getTime(); }   // back on: the off time ends here
          const src = s.source_id != null ? cfg.sources.get(s.source_id) : null;
          if (!src || !src.enabled || !adapters.has(src.source_type)) step(rag.forceGray(raw, 'unknown', 'not_collectable', ts));
          else {
            const list = bySource.get(src.id);
            if (list && list.length) {
              let overrides = null;
              try { overrides = src.failure_overrides_json ? JSON.parse(src.failure_overrides_json) : null; } catch { overrides = null; }
              const closedBefore = (await req().query("SELECT value FROM setting WHERE [key] = 'finalized_before_utc'")).recordset.map(x => (x.value ? new Date(x.value) : null))[0] || null;
              for (const r of list) {   // each finished result once, oldest first, at the time it finished
                // retry cursor: a result already applied (by an attempt whose acknowledgement was lost) is not applied again
                if (base && base.last_gen != null && (r.gen < base.last_gen || (r.gen === base.last_gen && r.seq <= Number(base.last_seq)))) continue;
                cursor = { last_gen: r.gen, last_seq: r.seq };
                if (r.keys && r.keys.get(s.id) !== evalKey) { att.disc++; continue; }   // collected for another target, metric or meaning
                const out = r.samples;
                let one = out.find(x => x.metric === '*') || out.find(x => x.metric === s.metric);
                if (!one) one = { value: null, quality: 'collector_fail', reason_code: src.source_type === 'sql_scan' ? 'sql_result_shape' : 'http_body_parse' };
                const at = r.ts_utc || ts;
                let sample = { ts_utc: at, value: one.quality === 'ok' ? one.value : null, quality: 'ok', reason_code: null };
                if (one.quality !== 'ok') {
                  const c = cfg.classify(src.source_type, one.reason_code, s.category, overrides);
                  sample = { ...sample, quality: c.quality, reason_code: c.reason_code };
                  if (c.quality === 'target_fail') att.tf++; else att.cf++;
                }
                // recorded under a hold too (C13: a hold stops only what is shown); a late sample is kept, not evaluated:
                // its time is in a closed hour whose shown history is final
                if (await insertSample(req, s, sample, closedBefore) === 'late') continue;
                const atEval = at.getTime() < notBefore ? new Date(notBefore) : at;
                step(rag.evaluate(policy, raw, { ...sample, ts_utc: atEval }, atEval));
              }
            }
            // stale after the results too: a result that finished long ago does not count as fresh
            const last = raw && raw.last_sample_utc ? new Date(raw.last_sample_utc).getTime() : null;
            const age = last == null ? Infinity : ts.getTime() - last;
            if (s.stale_after_s > 0 && age > s.stale_after_s * 1000 && !(raw && raw.state === 'gray' && raw.last_reason_code === 'stale')) step(rag.forceGray(raw, 'unknown', 'stale', ts));
          }
          if (!raw) { if (!heldBy) return base; raw = rag.initialState(ts); }   // held before its first result: shown held all the same
          raw = { ...raw, eval_key: evalKey, ...(cursor || {}) };
          if (!base && !rawTr.length) rawTr.push({ from_state: 'gray', to_state: raw.state, gray_kind: raw.state === 'gray' ? 'unknown' : null, at_utc: ts, value: null, quality: null, reason_code: raw.last_reason_code || null });
          if (!wasHeld && !heldBy) {   // not held: the raw state is what is shown (as before S-30)
            for (const tr of rawTr) await saveTransition(req, notes, s, tr);
            if (!sameState(base, raw)) await saveState(req, s.id, raw);
            return raw;
          }
          // under a hold (now, or until this cycle): raw transitions are history; a recovery closes the alert, silently
          for (const tr of rawTr) {
            await saveTransition(req, null, s, tr, 'raw', false);
            if (tr.to_state === 'green') await alerts.closeFor(req, s, 'recovered', tr.at_utc, null);
          }
          if (heldBy) {
            let shown;
            if (!wasHeld) {   // the hold starts: shown Gray/hold, one shown transition, no alert change
              const r = rag.forceGray(base, 'hold', heldBy, ts);
              if (r.transition) await saveTransition(req, null, s, r.transition, 'shown', false);
              shown = r.next;
            } else shown = { ...base, last_reason_code: heldBy };   // still held (hold <-> maintenance keeps since_utc)
            const row = { ...shown, eval_key: evalKey, last_gen: raw.last_gen ?? null, last_seq: raw.last_seq ?? null, last_quality: raw.last_quality, last_value: raw.last_value, last_sample_utc: raw.last_sample_utc, last_ok_utc: raw.last_ok_utc,
              raw_state: raw.state, raw_since_utc: raw.since_utc, raw_pending_state: raw.pending_state || null, raw_pending_count: raw.pending_count || 0, raw_reason_code: raw.last_reason_code || null,
              hold_kind: heldBy, hold_window_id: windowId };
            await saveState(req, s.id, row);
            return row;
          }
          // the hold ends: shown becomes the raw state at once (it already counted its N), one transition at release time
          const shown = { ...raw, gray_kind: raw.state === 'gray' ? 'unknown' : null, since_utc: ts, hold_kind: null, hold_window_id: null };
          const tr = { from_state: base.state, to_state: shown.state, gray_kind: shown.gray_kind, at_utc: ts, value: raw.last_value ?? null, quality: raw.last_quality || null, reason_code: 'hold_released' };
          await saveTransition(req, null, s, tr, 'shown', false);
          if (shown.state === 'red') {   // still Red: the alert from before the hold ends, a new one opens (new id, notified)
            await alerts.closeFor(req, s, 'hold_ended', ts, null);
            await alerts.onTransition(req, s, { ...tr, reason_code: raw.last_reason_code || tr.reason_code }, notes);
          } else if (shown.state === 'green') await alerts.closeFor(req, s, 'recovered', ts, null);
          await saveState(req, s.id, shown);
          return shown;
        });
        targetFail += att.tf; collectorFail += att.cf; discarded += att.disc;
        if (next) evalStates.push({ signal: s, policy, state: next });
      } catch (e) {
        saveFailed++;
        log({ event: 'signal_eval_failed', signal_id: s.id, code: e.code || e.name });
      }
    }

    // an open alert never sent (its transaction committed, the send did not happen): send it now, once
    try {
      const unsent = (await pool.request().query(`SELECT a.id, a.dedup_key, a.reason_code, a.opened_utc, s.name AS signal, t.name AS target, s.metric FROM alert a
        JOIN signal s ON s.id = a.signal_id JOIN target t ON t.id = s.target_id WHERE a.status = 'open' AND a.notify_count = 0 AND a.last_channel_result IS NULL`)).recordset;
      for (const a of unsent) await alerts.deliver({ id: a.id, payload: { kind: 'alert_open', at_utc: a.opened_utc, alert_id: String(a.id), dedup_key: a.dedup_key, signal: a.signal, target: a.target, metric: a.metric, state: 'red', reason_code: a.reason_code, late: true } });
    } catch (e) { log({ event: 'alert_resend_failed', code: e.code || e.name }); }

    // 3. heartbeat (before the self signal, so a heartbeat that cannot be written also turns the platform Red)
    const cycleMs = Date.now() - t0;
    const ran = batch.filter(r => !r.skipped).length;
    await pool.request().input('at', sql.DateTime2(3), now()).input('ms', sql.Int, cycleMs).input('n', sql.Int, ran).input('tf', sql.Int, targetFail).input('cf', sql.Int, collectorFail)
      .input('sk', sql.Int, skipped).input('ps', sql.DateTime2(3), processStart).input('rc', sql.Int, restartCount)
      .query('INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count) VALUES (@at, @ms, @n, @tf, @cf, @sk, @ps, @rc)')
      .catch(e => { saveFailed++; log({ event: 'heartbeat_save_failed', code: e.code || e.name }); });

    // 4. platform self signal: unknown Gray older than gray_escalate_s -> Red (monitoring failure)
    const escalated = evalStates.filter(x => x.state.state === 'gray' && x.state.gray_kind === 'unknown' && x.policy.gray_escalate_s > 0
      && ts.getTime() - new Date(x.state.since_utc).getTime() >= x.policy.gray_escalate_s * 1000).length;
    const selfSig = cfg.signals.find(s => s.id === selfSignalId) || { id: selfSignalId, target_id: null, metric: SELF.metric, name: SELF.name, target_name: SELF.target };
    const selfPrev = cfg.states.get(selfSignalId) || null;
    // a cycle that could not save every signal is a platform failure too (S-28): Red with the number of failed saves
    const selfSample = saveFailed ? { ts_utc: ts, value: saveFailed, quality: 'ok', reason_code: 'plat_save_failed' }
      : { ts_utc: ts, value: escalated, quality: 'ok', reason_code: escalated ? 'gray_escalated' : null };
    try { await inTx(async (req, notes) => { const sp = (await req().input('id', sql.Int, selfSignalId).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null; return apply(req, notes, selfSig, sp, rag.evaluate(SELF_POLICY, sp, selfSample, ts)); }); } catch (e) { saveFailed++; log({ event: 'self_save_failed', code: e.code || e.name }); }
    // health: a cycle counts as saved only when every signal, the self signal and the heartbeat were written
    health.lastCycleMs = Date.now(); health.lastSaveFailures = saveFailed;
    if (!saveFailed) health.lastFullSaveMs = health.lastCycleMs;
    // capacity: at the first cycle, then once an hour — after health is recorded, at most 5 s: a slow size query never
    // makes a cycle that saved everything look stale. Not part of the platform's health (an alarm, not a failure)
    if (capSignalId != null && !capBusy && (lastCapMs == null || ts.getTime() - lastCapMs >= CAP_EVERY_MS)) {
      capBusy = true;
      const capSig = cfg.signals.find(x => x.id === capSignalId) || { id: capSignalId, target_id: null, metric: CAP.metric, name: CAP.name, target_name: CAP.target };
      const run = (async () => {
        const sample = await measureCapacity(ts);
        await inTx(async (req, notes) => {
          const cp = (await req().input('id', sql.Int, capSignalId).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null;
          const r = rag.evaluate(CAP_POLICY, cp, sample, ts);
          if (sample.quality !== 'ok') r.next = { ...r.next, last_value: null };
          return apply(req, notes, capSig, cp, r);
        });
        lastCapMs = ts.getTime();
      })().catch(e => log({ event: 'capacity_save_failed', code: e.code || e.name })).finally(() => { capBusy = false; });
      let ct; await Promise.race([run, new Promise(r => { ct = setTimeout(r, 5000); })]); clearTimeout(ct);
    }
    if (skipped) log({ event: 'sources_skipped_overrun', count: skipped });
    if (discarded) log({ event: 'results_discarded', count: discarded, reason: 'config_changed' });
    return { cycle_ms: cycleMs, save_failed: saveFailed, due: due.length, sources_run: ran, target_fail: targetFail, collector_fail: collectorFail, skipped, escalated, discarded };
  }

  // On start: count restarts and, if the heartbeat stopped longer than self_stale_s, record it on the platform signal.
  async function startup() {
    processStart = now();
    await ensureSelfSignal();
    const s = await settings(pool);
    const last = (await pool.request().query('SELECT TOP (1) at_utc, restart_count FROM heartbeat ORDER BY id DESC')).recordset[0];
    restartCount = last ? last.restart_count + 1 : 0;
    // generation: one atomic step per start, never reused (a start that dies before its first heartbeat still used one)
    const g = (await pool.request().query("UPDATE setting SET value = CAST(ISNULL(TRY_CAST(value AS int), 0) + 1 AS nvarchar(400)), updated_utc = SYSUTCDATETIME(), updated_by = 'system' OUTPUT inserted.value WHERE [key] = 'engine_generation'")).recordset[0];
    generation = g ? Number(g.value) : restartCount + 1;
    const staleS = Number(s.self_stale_s || 30);
    if (last && processStart.getTime() - new Date(last.at_utc).getTime() > staleS * 1000) {
      const prev = (await pool.request().input('id', sql.Int, selfSignalId).query('SELECT * FROM signal_state WHERE signal_id = @id')).recordset[0] || null;
      const sig = (await pool.request().input('id', sql.Int, selfSignalId).query('SELECT s.id, s.target_id, s.metric, s.name, t.name AS target_name FROM signal s JOIN target t ON t.id = s.target_id WHERE s.id = @id')).recordset[0];
      const gapS = Math.round((processStart.getTime() - new Date(last.at_utc).getTime()) / 1000);
      const p = prev || rag.initialState(processStart);
      const next = { ...p, state: 'red', gray_kind: null, since_utc: processStart, pending_state: null, pending_count: 0, last_quality: 'ok', last_reason_code: 'plat_heartbeat_gap', last_value: gapS };
      await inTx(async (req, notes) => {
        await saveState(req, selfSignalId, next);
        if (p.state !== 'red') await saveTransition(req, notes, sig, { from_state: p.state, to_state: 'red', gray_kind: null, at_utc: processStart, value: gapS, quality: 'ok', reason_code: 'plat_heartbeat_gap' });
      });
    }
    log({ event: 'engine_start', restart_count: restartCount });
    return { restart_count: restartCount };
  }

  let current = null;   // the cycle in progress, so stop() can wait for its writes to finish
  function start() {
    stopped = false; stopRequested = false;
    const loop = async () => {
      if (stopped) return;
      let cycleS = 10;
      try { cycleS = Math.max(1, Number((await settings(pool)).cycle_s) || 10); health.cycleS = cycleS; if (!stopped) await runCycle(); } catch (e) {
        health.lastCycleMs = Date.now(); health.lastSaveFailures = Math.max(1, health.lastSaveFailures);   // settings unreadable: a failed cycle too
        log({ event: 'cycle_failed', code: e.code || e.name });
      }
      if (!stopped) timer = setTimeout(() => { current = loop(); }, cycleS * 1000);
    };
    current = loop();
  }
  // Stops scheduling, lets the cycle in progress finish its writes (its budget wait ends at once), then cancels collections
  // still in flight (HTTP aborts, SQL cancels) and waits for them to return (at most graceMs). Cancelling only after the cycle keeps a stop
  // from being recorded as collection failures. Results not yet evaluated are dropped and counted.
  async function stop() {
    stopped = true; stopRequested = true; clearTimeout(timer);
    if (cutBudget) cutBudget();
    await current;
    for (const ac of aborts.values()) ac.abort();
    for (const ac of probing.values()) ac.abort();   // a diagnostics test never holds up a stop
    current = null;
    // an adapter that ignores the cancel gets graceMs, then is left behind (counted) — a stop never hangs on it
    let gt;
    await Promise.race([Promise.allSettled([...running.values()]), new Promise(r => { gt = setTimeout(r, graceMs); })]);
    clearTimeout(gt);
    for (const id of running.keys()) clearTimeout(deadlines.get(id));   // nothing waits for an abandoned call: its timer must not keep the process up
    return { pending_dropped: pending.length, abandoned: running.size };
  }

  // diagnostics: collect one source now with its saved settings, outside the cycle — nothing is saved. The same adapter,
  // deadline and cancel as a cycle; not counted in the statistics and not registered as running.
  const probing = new Map();   // source id -> AbortController of a diagnostics test, until its adapter call has settled
  async function probe(src, { signal } = {}) {
    if (probing.has(src.id) || running.has(src.id)) return { busy: true };
    const adapter = adapters.get(src.source_type);
    if (!adapter) return { ms: 0, samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }] };
    let cfg;
    try { cfg = JSON.parse(src.config_json || '{}'); } catch { return { ms: 0, samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_internal' }] }; }
    const ac = new AbortController();
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
    if (stopRequested) ac.abort();   // a stop is under way (not merely a never-started engine)
    const t0 = Date.now(); let t;
    const deadline = new Promise(res => { t = setTimeout(() => { ac.abort(); res(null); }, src.timeout_ms + graceMs); });
    const call = Promise.resolve().then(() => adapter.collect(cfg, { env, timeout_ms: src.timeout_ms, max_rows: src.max_rows, max_bytes: src.max_bytes, signal: ac.signal })).catch(() => 'error');
    probing.set(src.id, ac);
    call.finally(() => { if (probing.get(src.id) === ac) probing.delete(src.id); });   // held until the call ends, even past the deadline
    const stopWait = new Promise(res => ac.signal.addEventListener('abort', () => setTimeout(() => res(null), graceMs).unref(), { once: true }));
    const got = await Promise.race([call, deadline, stopWait]);
    clearTimeout(t);
    const samples = got === null || got === 'error' || !Array.isArray(got) ? [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }] : got;
    return { ms: Date.now() - t0, timed_out: got === null, samples };
  }

  return { startup, start, stop, runCycle, health, sourceStats, perf, probe, get generation() { return generation; }, get probingCount() { return probing.size; }, get pendingCount() { return pending.length; }, get stopped() { return stopped; }, ensureSelfSignal, alerts, get selfSignalId() { return selfSignalId; }, get capSignalId() { return capSignalId; }, get restartCount() { return restartCount; }, get processStart() { return processStart; }, running };
}

module.exports = { createEngine, settings, DEFAULT_POLICY };
