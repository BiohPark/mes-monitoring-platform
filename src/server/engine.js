'use strict';
// Collection scheduler: reloads configuration every cycle (no restart), runs due sources in isolation
// (per-source concurrency 1, hard timeout, overrun skipped and recorded), turns results into samples,
// evaluates RAG, writes states/transitions/alerts, a heartbeat row and the platform's own signal.
// Every finished result is evaluated exactly once, in completion order; a signal's writes for a cycle share one transaction.
const { sql, expressLimitBytes, storeDown } = require('./db');
const rag = require('./rag');
const { adapters } = require('./collectors');
const { makeClassifier } = require('./classify');
const { createAlerts, evalKeyOf, ofBefore } = require('./alerts');
const { activeFor, startOf } = require('./maintenance');
const { byTarget, servicesOf, pickSample } = require('./services');
const { LINKS } = require('./maint-view');
const { writerLock, adminLock } = require('./retention');
const { whole } = require('./settings');
const { createPerf } = require('./perf');
const { createOutbox } = require('./outbox');
const { createGate } = require('./gate');

const DEFAULT_POLICY = { direction: 'high', amber_on: null, red_on: null, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900 };
const SELF = { category: 'platform', target: 'platform', metric: 'self', name: 'Platform' };
const SELF_POLICY = { direction: 'high', amber_on: null, red_on: 1, inclusive: true, enter_n: 1, exit_n: 1, target_fail_state: 'red', gray_escalate_s: 0 };
// A7: history tables are never deleted; the database's size is watched instead. Amber at 70 % of the Express data
// limit of its version (db.js expressLimitBytes), never Red (an alarm, not an outage). Fixed here: not editable like a site signal's policy.
const CAP = { category: 'platform', target: 'platform', metric: 'capacity_pct', name: 'Database capacity' };
const CAP_POLICY = { direction: 'high', amber_on: 70, red_on: null, inclusive: true, enter_n: 1, exit_n: 1, target_fail_state: 'amber', gray_escalate_s: 0 };
const CAP_EVERY_MS = 3600e3;
// how long without a heartbeat is an absence, not a slow cycle (2 min at the least: a restart is none)
const awayMs = cycleS => Math.max(2 * (cycleS || 10) + 10, 120) * 1000;
const REPLAY_MAX = 500;   // results one signal applies in one transaction; the rest waits for the next cycle

async function settings(pool) {
  const out = {};
  for (const r of (await pool.request().query('SELECT [key], value FROM setting')).recordset) out[r.key] = r.value;
  return out;
}

// budgetMs: how long a cycle waits for due sources before moving on (default half a cycle). A slower source's
// result is queued and evaluated by a later cycle, so it never delays the others.
// fence: asked at the start, under the locks it waited for, and once before the first write after a storage outage — the
// runtime locks are still ours and the schema is the one we checked (main.js). onSuperseded: another engine started on this database (its generation is newer).
function createEngine({ pool, log = () => {}, now = () => new Date(), env = process.env, logDir, graceMs = 2000, budgetMs = null, fence = null, onSuperseded = null, aliveMs = 3000, stopping = () => false }) {
  const alerts = createAlerts({ pool, logDir, log });
  const running = new Map();   // source_id -> promise still in flight
  const aborts = new Map();    // source_id -> AbortController of that call (stop() cancels them)
  const deadlines = new Map(); // source_id -> its deadline timer, while the call may still answer in time (stop() clears those of calls it leaves behind)
  const lastRun = new Map();   // source_id -> ms
  // a source switched off and on again starts fresh: collected at once, and a result of a call started before it was
  // switched back on (it belongs to the time it was off) is dropped
  // ("before" by the number of the cycle, not by the clock: that one can be set back — E1)
  let turnNo = 0;
  const sourceOff = new Set(); const sourceOnAt = new Map();   // source -> the cycle that saw it switched back on
  // finished results in completion order (never overwritten). A result leaves the queue when every signal of its source
  // has applied it; one kept past its cycle is `deferred` (S-02: the storage database was unreachable, or a signal's
  // transaction did not go through) and counts against buffer_max
  const pending = [];
  const lookedAt = new Map();   // signal -> the time its last sample ran out, once found that nothing is to be said about it (see ranOutUnseen)
  // since when the engine has been (back) at work without having written every signal once; null = it has (see settled)
  let backMs = null;
  // the store is away: from when on "back" counts (each cycle of one outage again; not a single lost cycle now and then,
  // which would put it off for good)
  const storeAway = t0 => { if (backMs == null || downSince != null) backMs = t0; };
  // the last heartbeat before an absence of this process (started again, or asleep), until every signal has been written
  // once; null = there was none, undefined = to be read. A slow cycle or an outage of the store is not one.
  let leftMs = null;
  let lastNowMs = null;
  const seenFrom = new Map();   // signal id -> { since, at }: unknown since `since`, and an engine has been looking from `at` on (see lookedFrom)
  const sigOff = new Set(); const sigOnAt = new Map();   // as sourceOff / sourceOnAt, for a signal or its target switched off and on: { turn, ms }
  // a signal that is new, switched on or given another meaning does not wait for its source's next turn (up to a day):
  // the source is collected in the next cycle in which it is free. One request per source, however many signals or saves.
  const needRun = new Set(); const meaning = new Map();   // source ids; signal id -> what it read when it was last seen active
  const unsupportedSaid = new Set();   // source ids whose type has no collector here: said once
  // signal id -> { gen, seq }: how far the signal has gone through the queue — what its last committed transaction
  // applied, or let go for good. In memory: the stored cursor (signal_state.last_gen/last_seq) guards a retried commit,
  // this one says which kept results a signal still needs (also for a signal with no state row yet).
  const passed = new Map();
  const after = (r, c) => !c || r.gen > c.gen || (r.gen === c.gen && r.seq > c.seq);
  // whether a result is still to be judged for this signal: not one from before its source, or it, was switched back on,
  // nor one it is past. The same for what is judged, what is kept for the next cycle and what a notification waits for
  const dueFor = (r, id) => r.turn >= (sourceOnAt.get(r.source_id) ?? 0) && r.turn >= (sigOnAt.get(id) || { turn: 0 }).turn && after(r, passed.get(id));
  const lateDone = new Map();     // signal id -> Map(ms -> late rows this engine knows it committed), so a retry counts only rows of the attempt in doubt
  const uncertain = new Set();    // signals whose last transaction ended on a lost connection: its commit may or may not have happened
  const offPending = new Set();   // signals seen switched off whose reset (state, alerts) has not been committed yet
  let lastGood = null;         // the last configuration, settings and open alert keys read: what collection runs on while the store is down
  let downSince = null;        // ms of the first cycle that could not reach the store
  let superseded = false;
  let lastBufferMax = 10000;   // buffer_max as last read
  let reachable = true;        // whether this cycle read the store (a result that finishes while it could not is deferred from birth)
  // what an outage cost, for the audit trail: opened by the first failed cycle or the first loss, frozen when everything
  // kept has been applied, written once (its id makes a second write a no-op), cleared when the write is known
  let incident = null; const closed = [];
  const openIncident = at => (incident ||= { since_ms: at, down: false, replayed: 0, dropped_results: 0, rejected: 0 });
  const health = { lastFullSaveMs: null, lastCycleMs: null, lastSaveFailures: 0, cycleS: 10, get gate() { return { max: gate.max, running: gate.running, queued: gate.queued, abandoned }; }, get buffer() { return { held: pending.filter(r => r.deferred).length, down_since_utc: downSince == null ? null : new Date(downSince).toISOString(), dropped_results: (incident ? incident.dropped_results : 0) + closed.reduce((a, c) => a + c.dropped_results, 0), rejected: (incident ? incident.rejected : 0) + closed.reduce((a, c) => a + c.rejected, 0) }; } };   // in memory: answers even when the DB does not
  let timer = null; let stopped = true; let processStart = now(); let restartCount = 0; let selfSignalId = null; let capSignalId = null; let lastCapMs = null; let capBusy = false;
  let generation = 0; let resultSeq = 0;   // S-29: every result is (generation, seq); generation rises on every start

  async function ensureSelfSignal(req = () => pool.request()) {
    selfSignalId = await ensurePlatformSignal(req, SELF, SELF_POLICY);   // (the rows say what the engine evaluates with)
    capSignalId = await ensurePlatformSignal(req, CAP, CAP_POLICY);
    return selfSignalId;
  }
  // the platform's own signals (created at start, not by the migration: a new one needs no new 001)
  async function ensurePlatformSignal(req, SIG, P) {
    const r = await req().input('t', sql.NVarChar(128), SIG.target).input('c', sql.NVarChar(32), SIG.category).input('m', sql.NVarChar(64), SIG.metric).input('n', sql.NVarChar(128), SIG.name).input('ro', sql.Float, P.red_on).input('ao', sql.Float, P.amber_on).input('tf', sql.NVarChar(8), P.target_fail_state).batch(`
      IF NOT EXISTS (SELECT 1 FROM target WHERE name = @t) INSERT target (name, kind) VALUES (@t, 'platform');
      DECLARE @tid int = (SELECT id FROM target WHERE name = @t), @cid int = (SELECT id FROM signal_category WHERE code = @c);
      IF NOT EXISTS (SELECT 1 FROM signal WHERE category_id = @cid AND target_id = @tid AND metric = @m)
        INSERT signal (name, category_id, target_id, metric, source_id, stale_after_s) VALUES (@n, @cid, @tid, @m, NULL, 0);
      DECLARE @sid int = (SELECT id FROM signal WHERE category_id = @cid AND target_id = @tid AND metric = @m);
      IF NOT EXISTS (SELECT 1 FROM rag_policy WHERE signal_id = @sid)
        INSERT rag_policy (signal_id, direction, amber_on, red_on, inclusive, enter_n, exit_n, target_fail_state, gray_escalate_s) VALUES (@sid, 'high', @ao, @ro, 1, 1, 1, @tf, 0);
      SELECT @sid AS id;`);
    return r.recordset[0].id;
  }

  // An installation of before the forms refused it may have them switched off, held, given a source or written with other
  // letters: put back, at every start, each with its row in the trail. A target that was renamed is left alone — a new
  // one has been made above (docs/operations.md says how to tidy up). Site signals on a target that was switched off
  // stay as they were, not working: they are switched off themselves before the target comes back.
  // A signal of the site that was given the free name of one of ours is ours from here on: what a source collected under it
  // meant something else (a new version), and its state starts over — ours are never held, so nothing would end a hold.
  // Inside the caller's transaction (administration lock, then storage writer lock: the rows are the ones just looked
  // up by their fixed names, and no save comes in between). -> what was put back, for the log after the commit
  async function restoreOwnRows(req, notes) {
    const done = [];
    const put = async (table, before, set) => {
      const after = (await req().input('id', sql.Int, before.id).query(`UPDATE ${table} SET ${set}, updated_utc = SYSUTCDATETIME() OUTPUT inserted.* WHERE id = @id`)).recordset[0];
      await req().input('e', sql.NVarChar(32), table).input('id', sql.NVarChar(64), String(before.id)).input('b', sql.NVarChar(sql.MAX), JSON.stringify(before)).input('a', sql.NVarChar(sql.MAX), JSON.stringify(after))
        .query("INSERT audit_log (actor, action, entity, entity_id, before_json, after_json) VALUES ('system', 'update', @e, @id, @b, @a)");
      done.push({ entity: table, id: before.id });
    };
    const row = async (table, id) => (await req().input('id', sql.Int, id).query(`SELECT * FROM ${table} WITH (UPDLOCK) WHERE id = @id`)).recordset[0];
    const own = [[SELF, await row('signal', selfSignalId)], [CAP, await row('signal', capSignalId)]];
    const target = await row('target', own[0][1].target_id);
    if (!target.enabled) {
      for (const s of (await req().input('t', sql.Int, target.id).query('SELECT * FROM signal WITH (UPDLOCK) WHERE target_id = @t AND enabled = 1')).recordset) if (!own.some(([, o]) => o.id === s.id)) await put('signal', s, 'enabled = 0');
    }
    // (the exact spelling too: the screens compare it as text)
    if (!target.enabled || target.name !== SELF.target) await put('target', target, `enabled = 1, name = N'${SELF.target}'`);
    for (const [SIG, s] of own) {
      // (its thresholds are the engine's: the row is what the chart draws its lines from)
      const P = SIG === CAP ? CAP_POLICY : SELF_POLICY; const lit = v => (v == null ? 'NULL' : typeof v === 'string' ? `'${v}'` : Number(v));
      const pol = (await req().input('id', sql.Int, s.id).query('SELECT * FROM rag_policy WITH (UPDLOCK) WHERE signal_id = @id')).recordset[0];
      if (pol && Object.keys(P).some(k => pol[k] !== P[k])) await put('rag_policy', pol, `${Object.keys(P).map(k => `${k} = ${lit(P[k])}`).join(', ')}, version = version + 1`);
      const fed = s.source_id != null;
      if (!s.enabled || fed || s.stale_after_s !== 0 || s.hold_reason != null || s.metric !== SIG.metric) await put('signal', s, `enabled = 1, source_id = NULL, stale_after_s = 0, hold_reason = NULL, metric = N'${SIG.metric}'${fed ? ', config_version = config_version + 1' : ''}`);
      const st = (await req().input('id', sql.Int, s.id).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0];
      const held = !!st && (!!st.hold_kind || st.gray_kind === 'hold');
      const sig = { id: s.id, target_id: s.target_id, metric: SIG.metric, name: s.name, target_name: SIG.target, config_version: s.config_version + (fed ? 1 : 0) };
      // (or its state was built on something else: a source that was taken off again before this start)
      const other = !!st && st.eval_key != null && st.eval_key !== evalKeyOf(sig);
      const at = processStart; const said = held ? null : notes;
      // an alert of what it was before is over. Ours of the capacity never turns Red: whatever is open there is not of ours
      if (fed || held || other || SIG === CAP) await alerts.closeFor(req, sig, 'config_changed', at, said);
      if (st && (fed || held || other)) await restart(req, said, sig, held ? { ...st, hold_kind: null, hold_window_id: null } : st, at);
    }
    return done;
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
          s.metric, s.instance, s.unit, s.source_id, s.stale_after_s, s.hold_reason, s.enabled, src.enabled AS source_enabled, s.service_group_id,
          p.direction, p.amber_on, p.red_on, p.inclusive, p.enter_n, p.exit_n, p.target_fail_state, p.gray_escalate_s, p.id AS policy_id
        FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target t ON t.id = s.target_id LEFT JOIN rag_policy p ON p.signal_id = s.id
          LEFT JOIN source src ON src.id = s.source_id`);
    const [sources, states, fcm, holds] = await Promise.all([
      pool.request().query('SELECT * FROM source'),
      pool.request().query('SELECT * FROM signal_state'),
      pool.request().query('SELECT * FROM failure_class_map'),
      readHolds(pool.request()),
    ]);
    const st = new Map(states.recordset.map(r => [r.signal_id, r]));
    for (const x of signals.recordset) x.policy = policyOf(x);
    return { sources: new Map(sources.recordset.map(r => [r.id, r])), signals: placed(signals.recordset, holds), states: st, classify: makeClassifier(fcm.recordset), holds };
  }

  // The maintenance windows, and which service every system belongs to (what a service's window applies to). Read with the
  // configuration, and asked for once more under the storage writer lock, which the saves of both take: a window that was
  // saved, or a system that got its own service, while the sources were being waited for must not come too late to keep an
  // alert from opening. HOLDS_AT is what tells that something was saved: no row is deleted, and every save moves its
  // updated_utc on (it is read before the rows: a save in between is found at the next look). READPAST: rows that are being
  // written and are not saved yet — an import that only creates runs without the storage lock — do not hold up the engine.
  // Windows that are over are left out: they are kept for good, and this is asked for every signal in every cycle.
  const HOLDS_AT = [['maintenance_window', "WHERE enabled = 1 AND (kind = 'weekly' OR end_utc > DATEADD(day, -1, SYSUTCDATETIME()))"], ['service_target', '']]
    .map(([x, where]) => `(SELECT CONCAT(COUNT_BIG(*), ':', SUM(DATEDIFF_BIG(millisecond, '2020-01-01', updated_utc))) FROM ${x} WITH (READPAST) ${where})`).join(" + '/' + ");
  // locked: asked under the storage lock, where such an import must not be waited for (it waits for that lock to commit)
  // names: the services' (an alert keeps the names of the moment it opens)
  async function readHolds(req, { locked = false } = {}) {
    const [at, windows, links, services] = (await req.query(`SELECT ${HOLDS_AT} AS holds_at;
      SELECT id, scope, scope_id, kind, start_utc, end_utc, weekdays, local_start, duration_min, tz, enabled FROM maintenance_window WHERE enabled = 1; ${locked ? LINKS.replace('FROM service_target', 'FROM service_target WITH (READPAST)') : LINKS};
      SELECT id, name FROM service_group${locked ? ' WITH (READPAST)' : ''}`)).recordsets;
    return { at: at[0].holds_at, windows, index: byTarget(links), names: new Map(services.map(g => [g.id, g.name])) };
  }
  const placed = (signals, holds) => { for (const x of signals) { x.services = servicesOf(x, holds.index); x.belongs = x.services.map(id => ({ id, name: holds.names.get(id) ?? null })); } return signals; };
  // S-30: held by its hold_reason, else by a maintenance window active at the cycle time (the earliest-started one, then
  // the lowest id, is recorded)
  const holdOf = (cfg, s, ts) => {
    if (s.hold_reason) return { by: 'hold', windowId: null };
    const wins = activeFor(cfg.holds.windows, s, ts.getTime()).map(w => ({ id: w.id, start: startOf(w, ts.getTime()) })).sort((a, b) => a.start - b.start || a.id - b.id);
    return wins.length ? { by: 'maintenance', windowId: wins[0].id } : { by: null, windowId: null };
  };
  // a signal as it is saved now, asked under the lock: what it means, whether it is on, how long it may be unknown, and
  // what holdNow goes by. (Its rule is not waited for — a save of it takes no storage lock: NULL while it is being
  // written, and then the one the cycle read counts, as it does for a signal without a rule.)
  const savedNow = async (req, id) => (await req().input('id', sql.Int, id).query(`SELECT s.id, s.target_id, s.metric, s.instance, s.config_version, (SELECT p.gray_escalate_s FROM rag_policy p WITH (READPAST) WHERE p.signal_id = s.id) AS gray_escalate_s, s.hold_reason, s.service_group_id, s.enabled, t.enabled AS target_enabled, s.source_id, src.enabled AS source_enabled, SYSUTCDATETIME() AS now_utc, ${HOLDS_AT} AS holds_at
    FROM signal s JOIN target t ON t.id = s.target_id LEFT JOIN source src ON src.id = s.source_id WHERE s.id = @id`)).recordset[0] || null;
  const laterOf = row => new Date(Math.max(now().getTime(), row.now_utc.getTime()));   // a window started "now" begins by the database's clock, which may be ahead of ours
  // the hold as it is saved now. row: savedNow's (with the database's time then). ts is when the cycle began to write; with
  // many signals this one's turn comes later, and a window that somebody started in between begins after ts: it holds as
  // well (one that ran at ts and is over holds this once more)
  async function holdNow(req, cfg, s, ts, row) {
    if (row.holds_at !== cfg.holds.at) {
      const was = cfg.holds; cfg.holds = await readHolds(req(), { locked: true });
      for (const [id, name] of was.names) if (!cfg.holds.names.has(id)) cfg.holds.names.set(id, name);   // (a row that is being written is not read here)
      placed(cfg.signals, cfg.holds);
    }
    s.hold_reason = row.hold_reason;
    if (s.service_group_id !== row.service_group_id) { s.service_group_id = row.service_group_id; placed([s], cfg.holds); }
    const h = holdOf(cfg, s, ts); const at = laterOf(row);
    return h.by || at <= ts ? h : holdOf(cfg, s, at);
  }
  // whether an "opened" has to wait, asked right before it is sent — which may be before the engine's next cycle has seen
  // what was saved: the signal is held or switched off as it is saved now, it means something else than what its state was
  // judged by (the next cycle closes the alert), or results an outage left are still waiting for it (they may close it)
  let sendHolds = null;
  async function quietNow(req, id, key) {
    if (id === selfSignalId || id === capSignalId) return false;   // never held, never off
    const row = await savedNow(req, id);
    if (!row || !active(row)) return true;
    if (pending.some(r => r.deferred && r.source_id === row.source_id && dueFor(r, id))) return true;
    if (key !== alerts.dedupKey(row)) return true;   // (a state written before there was an eval_key says nothing of it)
    const st = (await req().input('id', sql.Int, id).query('SELECT eval_key FROM signal_state WHERE signal_id = @id')).recordset[0];
    if (st && ofBefore(row, st.eval_key)) return true;
    if (!sendHolds || sendHolds.at !== row.holds_at) sendHolds = await readHolds(req(), { locked: true });
    return !!holdOf({ holds: sendHolds }, placed([row], sendHolds)[0], laterOf(row)).by;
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
  const lockish = e => RETRY.has(e.number) || e.code === 'EWRITER_BUSY';
  // quick(): true -> no second try for a lock (a stop is waiting for this write)
  async function inTx(fn, { quick = null } = {}) {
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
        // under the writer lock (a start raises the generation under it too): another engine has started on this database
        // -> this one writes nothing more. No retry.
        if (generation) {
          const g = (await req().query("SELECT value FROM setting WHERE [key] = 'engine_generation'")).recordset[0];
          if (g && Number(g.value) !== generation) { superseded = true; throw Object.assign(new Error('another engine owns this database'), { code: 'ESUPERSEDED' }); }
        }
        out = await fn(req, notes, attempt);
        // S-34: what is left to notify is written with the change it tells about — both commit or neither does
        if (notes.length) await alerts.enqueue(req, notes, now());
        await tx.commit();
        perf.add({ lock_ms: tLock, tx_ms: performance.now() - t0 });
      } catch (e) {
        await tx.rollback().catch(() => {});
        // a lock is tried three times; a connection that is gone once more (the pool may still hand out a dead one), then the
        // store counts as down and the cycle stops trying (S-02)
        const retry = e.code !== 'ESUPERSEDED' && !(quick && quick()) && (RETRY.has(e.number) || e.code === 'EWRITER_BUSY' ? attempt < 2 : storeDown(e) || RETRY_CODES.has(e.code) ? attempt < 1 : false);
        // a lock that was not got: how long it was waited for (a 30 s wait that failed is the number that matters)
        perf.add({ lock_ms: tLock ?? (tl != null ? performance.now() - tl : null), tx_ms: null, failed: e.number || e.code || e.name || 'error', gave_up: !retry });
        if (!retry) throw e;
        await new Promise(r => setTimeout(r, 100 + Math.random() * 200));
        continue;
      }
      return out;
    }
  }

  const outbox = createOutbox({ pool, send: (ch, p) => alerts.send(ch, p), channels: () => alerts.channels(), inTx: fn => inTx(fn, { quick: () => stopRequested || stopping() }), log, now, usable: () => !superseded && !stopRequested && !stopping() && downSince == null, quiet: quietNow });   // stopping(): the process is asked to stop (also while it is still starting)

  // Run one source with a hard deadline. Never throws. A still-running previous call -> overrun skip.
  // At the deadline the adapter is told to stop (ctx.signal): HTTP aborts the request, SQL cancels the query.
  // per-source collection statistics for diagnostics (memory only, from this process start)
  const sourceStats = new Map();
  function noteRun(id, r, ms) {
    const st = sourceStats.get(id) || { runs: 0, fails: 0, overrun_skips: 0, queue_skips: 0, abandoned: 0, last_utc: null, last_ms: null, last_quality: null, last_reason: null, last_ok_utc: null };
    const at = new Date().toISOString();
    if (r.waiting) { st.queue_skips++; sourceStats.set(id, st); return; }
    if (r.skipped) { st.overrun_skips++; sourceStats.set(id, st); return; }
    const bad = (r.samples || []).find(x => x.quality !== 'ok');
    st.runs++; st.last_utc = at; st.last_ms = ms;
    st.last_quality = bad ? bad.quality : 'ok'; st.last_reason = bad ? bad.reason_code || null : null;
    if (bad) st.fails++; else st.last_ok_utc = at;
    if (r.timedOut) st.abandoned++;
    sourceStats.set(id, st);
  }

  // S-34: at most collect_max adapter calls at a time (gate.js). A source waiting in line is not collected a
  // second time; due again while it still waits is counted (queue_skips) but is no failure sample — no call of it has
  // started. Its deadline starts when it gets its place. When its turn comes and
  // the source was switched off or changed in the meantime, or a stop closed the gate, it is not started at all:
  // { notStarted: true } — no result, no failure sample; the next cycle collects it with what is saved then.
  const gate = createGate(8);
  let sourcesNow = new Map(); let usedNow = new Set();   // sources as last read, and those an active signal uses (what a waiting call is checked against)
  // an administrator saved a source, signal or target (api.js): what was read before is not known to be current, so a
  // waiting call is not started on it; the next cycle reads again. While the store is away the last read stands.
  let cfgEpoch = 0; let loadedEpoch = 0;
  const started = new Set();   // sources whose adapter call has begun (the others in `running` wait in line)
  const sameSource = src => { const cur = sourcesNow.get(src.id); return cfgEpoch === loadedEpoch && !!cur && !!cur.enabled && usedNow.has(src.id) && new Date(cur.updated_utc).getTime() === new Date(src.updated_utc).getTime(); };
  let allowNow = '';            // http_allow as last read ('' — nothing — before the first read and when the row is missing)
  let abandoned = 0;            // calls the engine stopped waiting for whose adapter has not returned (they keep their place)
  let starvedAt = -Infinity;
  const FAIL = code => [{ metric: '*', value: null, quality: 'collector_fail', reason_code: code }];
  function runSource(src) {
    return runSourceRaw(src).then(r => { if (!r.notStarted || r.waiting) noteRun(src.id, r, r.ms ?? 0); return r; });
  }
  function runSourceRaw(src) {
    if (running.has(src.id)) return Promise.resolve(started.has(src.id) ? { skipped: true, samples: FAIL('plat_skipped_overrun') } : { notStarted: true, waiting: true, samples: [] });
    const adapter = adapters.get(src.source_type);
    if (!adapter) return Promise.resolve({ samples: FAIL('plat_adapter_error') });
    let cfg;
    try { cfg = JSON.parse(src.config_json || '{}'); } catch { return Promise.resolve({ samples: FAIL('plat_internal') }); }
    const ac = new AbortController();
    aborts.set(src.id, ac);
    const ctx = { env, timeout_ms: src.timeout_ms, max_rows: src.max_rows, max_bytes: src.max_bytes, signal: ac.signal };
    // (a place given in the instant a stop begins is handed straight back)
    const place = gate.acquire(() => !stopRequested && !ac.signal.aborted && sameSource(src)).then(release => { if (release && stopRequested) { release(); return null; } return release; });
    let t0 = null;
    // the adapter call itself: started with the place, which goes back when the call has really ended
    const p = place.then(release => {
      if (!release) return null;
      t0 = Date.now(); started.add(src.id);
      ctx.http_allow = allowNow;   // the destination policy as read last — now, not when the call joined the line
      return Promise.resolve().then(() => adapter.collect(cfg, ctx)).finally(release);
    });
    running.set(src.id, p);
    p.catch(() => {}).finally(() => { running.delete(src.id); started.delete(src.id); aborts.delete(src.id); deadlines.delete(src.id); });
    return place.then(release => {
      if (!release) return { notStarted: true, samples: [] };
      let t;
      const deadline = new Promise(res => { t = setTimeout(() => { deadlines.delete(src.id); ac.abort(); res({ timedOut: true }); }, src.timeout_ms + graceMs); });
      deadlines.set(src.id, t);
      return Promise.race([p.then(samples => ({ samples }), () => ({ samples: FAIL('plat_adapter_error') })), deadline])
        .then(r => { if (r.timedOut) { abandoned++; p.catch(() => {}).finally(() => { abandoned--; }); return { samples: FAIL('plat_adapter_error'), timedOut: true }; } return r; })
        .then(r => {
          if (!Array.isArray(r.samples)) r.samples = FAIL('plat_adapter_error');
          r.ms = Date.now() - t0;
          return r;
        })
        .finally(() => clearTimeout(t));
    });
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

  async function apply(req, notes, signal, prev, result) {
    let next = result.next;
    const key = evalKeyOf(signal);
    if (next.eval_key !== key) next = { ...next, eval_key: key };
    if (next !== prev) await saveState(req, signal.id, next);
    if (result.transition) await saveTransition(req, notes, signal, seenAs(result.transition, next));
    return next;
  }
  // a change with what was last known of the signal when it came (an alert it opens says so)
  const seenAs = (tr, st) => Object.assign(tr, { last_value: st.last_value ?? null, last_ok_utc: st.last_ok_utc ?? null });

  // A stored state that begins after now: it was written before the clock was set back (E1). It holds from now on, and that is
  // written down as a change to the same state — else the time until its old beginning would read as what held before it
  // (the wrong clock saw the end of a failure: Red until then, although Green is shown). No alert, no notification.
  // Its newest sample likewise: an age measured from a time still to come would stay below every limit until the clock has
  // caught up — a Green nobody measures.
  // `results`: those still to be judged. Kept while the store was away, they were brought by the corrected clock: the
  // state holds from the first of them, and each is judged at its own time (one of a closed hour is not judged).
  const beginsAfter = (t, ts) => !!t && new Date(t).getTime() > ts.getTime();
  const ahead = (st, ts) => ['since_utc', 'raw_since_utc', 'last_sample_utc', 'last_ok_utc'].filter(k => st && beginsAfter(st[k], ts));
  async function restate(req, signal, st, now0, results = []) {
    const times = ahead(st, now0);
    if (!times.length) return st;
    let ts = now0;
    if (results.length) {
      const closed = Date.parse(((await req().query("SELECT value FROM setting WHERE [key] = 'finalized_before_utc'")).recordset[0] || {}).value || '') || 0;
      const first = results.find(r => r.ts_utc && r.ts_utc.getTime() >= closed);
      if (first && first.ts_utc < now0) ts = first.ts_utc;
    }
    const next = { ...st, ...Object.fromEntries(times.map(k => [k, ts])) };
    // (a Gray keeps its reason: it says which kind of Gray the time counts as)
    if (next.since_utc === ts) await saveTransition(req, null, signal, { from_state: st.state, to_state: st.state, gray_kind: st.gray_kind, at_utc: ts, value: st.last_value ?? null, quality: st.last_quality || null, reason_code: st.state === 'gray' ? st.last_reason_code : 'clock_set_back' }, 'shown', false);
    await saveState(req, signal.id, next);
    return next;
  }

  // the raw state of a stored row: under a hold the raw_* columns (raw Gray is unknown), otherwise the row itself
  const rawOf = st => (!st ? null : !st.hold_kind ? (st.state === 'gray' && st.gray_kind === 'hold' ? { ...st, gray_kind: 'unknown' } : st) : { ...st, state: st.raw_state || 'gray', gray_kind: (st.raw_state || 'gray') === 'gray' ? 'unknown' : null,
    since_utc: st.raw_since_utc || st.since_utc, pending_state: st.raw_pending_state || null, pending_count: st.raw_pending_count || 0, last_reason_code: st.raw_reason_code || null, hold_kind: null, hold_window_id: null });

  // Target or metric changed: the old state and its consecutive counts belong to something else. Start over as unknown.
  async function restart(req, notes, signal, prev, at) {
    const r = rag.forceGray(prev, 'unknown', 'key_changed', at);
    // a new identity: nothing of the old one's age or samples carries over (its Gray time would escalate at once)
    const next = { ...r.next, since_utc: at, pending_state: null, pending_count: 0, last_value: null, last_sample_utc: null, last_ok_utc: null, eval_key: evalKeyOf(signal) };
    await saveState(req, signal.id, next);
    if (r.transition) await saveTransition(req, notes, signal, r.transition);
    return next;
  }

  const STATE_COLS = ['state', 'gray_kind', 'since_utc', 'pending_state', 'pending_count', 'last_quality', 'last_reason_code', 'last_value', 'last_sample_utc', 'last_ok_utc', 'eval_key', 'last_gen', 'last_seq', 'hold_kind'];
  const norm = v => (v instanceof Date ? v.getTime() : v == null ? null : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : typeof v === 'bigint' ? Number(v) : v);
  const sameState = (a, b) => !!a && STATE_COLS.every(k => String(norm(a[k]) ?? '') === String(norm(b[k]) ?? ''));
  const QUALITY = { ok: 0, target_fail: 1, collector_fail: 2 };
  const HOUR = 3600000;
  // lateSeen (a retried transaction only): late rows an earlier attempt may have committed before its answer was lost,
  // as a count per time — each one found there is taken as written instead of written again. (A late-only batch moves
  // no cursor when the signal has no state yet, so the rows themselves are the mark.)
  async function lateSeenOf(req, signal, from) {
    const m = new Map();
    for (const r of (await req().input('s', sql.Int, signal.id).input('g', sql.Int, generation).input('f', sql.DateTime2(3), from)
      .query('SELECT observed_utc, COUNT(*) AS n FROM late_samples WHERE signal_id = @s AND generation = @g AND observed_utc >= @f GROUP BY observed_utc')).recordset) m.set(r.observed_utc.getTime(), r.n);
    const mine = lateDone.get(signal.id);
    if (mine) for (const [ms, n] of mine) { if (ms < new Date(from).getTime()) mine.delete(ms); else if (m.has(ms)) m.set(ms, Math.max(0, m.get(ms) - n)); }
    return m;
  }
  async function insertSample(req, signal, sample, closedBefore, lateSeen = null, onLate = null) {
    const at = new Date(sample.ts_utc); const h = new Date(Math.floor(at.getTime() / HOUR) * HOUR);
    const r = req().input('s', sql.Int, signal.id).input('o', sql.DateTime2(3), at).input('g', sql.Int, generation).input('v', sql.Int, signal.config_version ?? 1)
      .input('val', sql.Float, sample.value).input('q', sql.TinyInt, QUALITY[sample.quality]).input('r', sql.VarChar(64), sample.reason_code || null).input('h', sql.DateTime2(0), h);
    const late = async () => {
      if (onLate) onLate(at.getTime());
      const seen = lateSeen ? lateSeen.get(at.getTime()) || 0 : 0;
      if (seen > 0) { lateSeen.set(at.getTime(), seen - 1); return 'late'; }
      await r.query('INSERT late_samples (signal_id, observed_utc, generation, config_version, value, quality, reason_code) VALUES (@s, @o, @g, @v, @val, @q, @r)');
      return 'late';
    };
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

  // is the store back? One cheap statement, waited for at most aliveMs (a dead route answers nothing for the whole
  // request timeout; the cycle must not wait that long before it collects)
  let ping = null;   // one probe at a time: a dead route must not fill the pool with waiting probes
  async function alive() {
    if (!ping) {
      const req = pool.request();
      const p = req.query('SELECT 1 AS x').then(() => true, () => false);
      ping = { p, req };
      p.finally(() => { if (ping && ping.p === p) ping = null; });
    }
    const cur = ping; let t;
    const ok = await Promise.race([cur.p, new Promise(r => { t = setTimeout(() => { try { cur.req.cancel(); } catch { /* not started yet */ } r(false); }, aliveMs); })]);
    clearTimeout(t);
    return ok;
  }
  // one audit row per closed incident. The row's id is fixed when the incident closes, so a write whose answer was lost
  // is not written twice; an incident is forgotten only when its row is known to be there.
  async function recordIncidents() {
    while (closed.length) {
      const c = closed[0];
      const id = `${generation}:${c.since_ms}`;
      const after = JSON.stringify({ from_utc: new Date(c.since_ms).toISOString(), to_utc: new Date(c.to_ms).toISOString(), store_down: c.down, replayed_results: c.replayed, dropped_results: c.dropped_results, rejected: c.rejected });
      try {
        await inTx(req => req().input('id', sql.NVarChar(64), id).input('a', sql.NVarChar(sql.MAX), after)
          .query("IF NOT EXISTS (SELECT 1 FROM audit_log WHERE entity = 'engine' AND action = 'store_outage' AND entity_id = @id) INSERT audit_log (actor, action, entity, entity_id, after_json) VALUES ('system', 'store_outage', 'engine', @id, @a)"));
        closed.shift();
        log({ event: 'store_outage_recorded', store_down: c.down, replayed: c.replayed, dropped: c.dropped_results, rejected: c.rejected });
      } catch (e) { if (e.code === 'ESUPERSEDED') throw e; log({ event: 'store_outage_record_failed', code: e.code || e.name }); return; }
    }
  }

  // A cycle that throws (database gone, configuration unreadable) is a failed save for health, not "nothing happened".
  async function runCycle(opts) {
    try { return await cycle(opts); } catch (e) {
      health.lastCycleMs = Date.now(); health.lastSaveFailures = Math.max(1, health.lastSaveFailures);
      throw e;
    }
  }

  let cutBudget = null; let stopRequested = false;   // stop() ends the budget wait at once: the cycle evaluates what has finished and saves it
  // force: run every source now (tests). awaitSend false (the engine's own loop): the notifications go out beside the
  // cycles — a channel that hangs must not hold up the collection
  async function cycle({ force = false, awaitSend = true } = {}) {
    const started = now();
    const t0 = Date.now();
    const nowMs = started.getTime();
    if (superseded) return { superseded: true };
    const turn = ++turnNo;
    if (lastNowMs != null && lastNowMs - nowMs >= 1000) log({ event: 'clock_set_back', seconds: Math.round((lastNowMs - nowMs) / 1000) });
    lastNowMs = nowMs;
    if (health.lastCycleMs == null ? backMs == null : t0 - health.lastCycleMs > awayMs(health.cycleS)) { backMs = t0; leftMs = undefined; }
    else if (backMs != null && t0 < backMs) backMs = t0;   // the clock was set back
    // S-02: everything that can fail for want of the store is read first, before a result leaves the queue. When the
    // store cannot be reached and a configuration was read before, this cycle only collects, on that configuration.
    let got = null;
    const epoch0 = cfgEpoch;   // a save that lands while the configuration is being read is not covered by this read
    if (downSince != null && !(await alive())) got = null;   // still down: do not wait for a request timeout every cycle
    else {
      try {
        const c = await loadConfig();
        if (selfSignalId == null) await ensureSelfSignal();
        const st = await settings(pool);
        // at once: a policy that was read counts even when the rest of this read fails (a withdrawn destination is not
        // dialled on the snapshot from before)
        allowNow = typeof st.http_allow === 'string' ? st.http_allow : '';
        const open = await alerts.openKeys();
        if (leftMs === undefined) {   // read here: a cycle that cannot know it judges nothing and leaves no heartbeat of its own
          const last = (await pool.request().input('t', sql.DateTime2(3), started).query('SELECT TOP (1) at_utc AS at FROM heartbeat WHERE at_utc < @t ORDER BY id DESC')).recordset[0];   // the last one written: a time of today that a wrong clock wrote days ago is nobody's presence (E1)
          leftMs = last && nowMs - new Date(last.at).getTime() > awayMs(health.cycleS) ? new Date(last.at).getTime() : null;
        }
        got = { cfg: c, setting: st, openKeys: open };
      } catch (e) { if (!storeDown(e) || !lastGood) throw e; }
    }
    // back after an outage: the locks may have been lost meanwhile (a migration, another platform) — nothing is written
    // until main says they are ours again
    if (!got && !lastGood) throw Object.assign(new Error('the store is unreachable and no configuration was read yet'), { code: 'ESTOREDOWN' });
    if (got) lastGood = got;
    reachable = !!got;
    loadedEpoch = got ? epoch0 : cfgEpoch;
    const { cfg, setting } = got || lastGood;
    health.cycleS = whole('cycle_s', setting.cycle_s);
    if (got) { sourcesNow = cfg.sources; usedNow = new Set(cfg.signals.filter(x => active(x) && x.source_id != null).map(x => x.source_id)); gate.setMax(whole('collect_max', setting.collect_max)); }
    // every place taken by calls that do not end (an adapter ignoring its cancel) while others wait: say so
    if (gate.queued > 0 && abandoned > 0 && gate.running >= gate.max && Date.now() - starvedAt > 60000) { starvedAt = Date.now(); log({ event: 'collect_gate_starved', max: gate.max, running: gate.running, queued: gate.queued, abandoned }); }
    if (stopRequested && !force) return { stopped: true };   // a stop came while configuration loaded: read and start nothing more

    // 1. which sources are due (only for enabled signals on enabled targets)
    const used = new Set(cfg.signals.filter(s => active(s) && s.source_id != null).map(s => s.source_id));
    if (got) {
      for (const s of cfg.sources.values()) {
        if (!s.enabled) { sourceOff.add(s.id); lastRun.delete(s.id); } else if (sourceOff.delete(s.id)) sourceOnAt.set(s.id, turn);
      }
      // the same for a signal or its target: a result from before it was switched back on is not its result (one kept
      // for another signal of the source would otherwise reach it later)
      for (const s of cfg.signals) { if (!s.enabled || !s.target_enabled) sigOff.add(s.id); else if (sigOff.delete(s.id)) sigOnAt.set(s.id, { turn, ms: nowMs }); }
      const here = new Set();
      for (const s of cfg.signals) {
        if (!active(s) || s.source_id == null) continue;
        here.add(s.id);
        const o = cfg.sources.get(s.source_id) || {};   // (its limits too: whoever raises a timeout wants to see whether it helped)
        const m = [s.source_id, evalKeyOf(s), o.timeout_ms, o.max_rows, o.max_bytes, o.failure_overrides_json].join('|');
        if (meaning.get(s.id) === m) continue;
        meaning.set(s.id, m); needRun.add(s.source_id);   // (a result from before it was there is not its own: r.keys)
      }
      for (const id of meaning.keys()) if (!here.has(id)) meaning.delete(id);   // off: asked for again when it is back
      for (const id of needRun) if (!used.has(id)) needRun.delete(id);
      for (const s of cfg.sources.values()) if (s.enabled && used.has(s.id) && !adapters.has(s.source_type) && !unsupportedSaid.has(s.id)) { unsupportedSaid.add(s.id); log({ event: 'source_unsupported', source_id: s.id }); }
    }
    const budget = budgetMs ?? whole('cycle_s', setting.cycle_s) * 500;
    // a source being tested from diagnostics waits for the next cycle (one call per source at a time; no sample for the
    // wait). Decided here, with no await between this check and runSource: a test cannot start in between
    const due = [...cfg.sources.values()].filter(s => s.enabled && used.has(s.id) && adapters.has(s.source_type) && !probing.has(s.id)
      && (force || (needRun.has(s.id) && !running.has(s.id)) || nowMs - (lastRun.get(s.id) ?? -Infinity) >= s.interval_s * 1000 || nowMs < lastRun.get(s.id)));   // (the last: the clock was set back)
    // what each signal meant when these calls started: a result is applied only to the same target and metric
    // (per source: a kept result holds only its own signals' keys, not a map of every signal of the cycle)
    const keysAtStart = new Map();
    for (const x of cfg.signals) { if (x.source_id == null) continue; if (!keysAtStart.has(x.source_id)) keysAtStart.set(x.source_id, new Map()); keysAtStart.get(x.source_id).set(x.id, evalKeyOf(x)); }
    const all = due.map(src => {
      if (!running.has(src.id)) { lastRun.set(src.id, nowMs); needRun.delete(src.id); }   // (not started after all: lastRun goes, so it is due next cycle)
      // deferred from birth when it finishes while the store is down (whichever cycle picks it up)
      return runSource(src).then(r => { if (r.notStarted) { if (lastRun.get(src.id) === nowMs) lastRun.delete(src.id); return; } pending.push({ ...r, source_id: src.id, turn, keys: keysAtStart.get(src.id) || new Map(), gen: generation, seq: ++resultSeq, ts_utc: now(), deferred: !reachable }); if (!reachable && lastBufferMax === 0) { pending.pop(); openIncident(Date.now()).dropped_results++; log({ event: 'buffer_dropped', count: 1, reason: 'overflow' }); } });
    });
    let bt;
    if (!stopRequested) await Promise.race([Promise.all(all), new Promise(r => { bt = setTimeout(r, budget); cutBudget = r; })]);
    clearTimeout(bt); cutBudget = null;
    // the snapshot: everything finished so far, in completion order (kept ones from earlier cycles first). A result that
    // finishes after this line belongs to the next cycle — nothing below looks at it, removes it or counts it.
    const batch = pending.slice();
    const answering = new Set(deadlines.keys());   // called when they were due, and still within their time: the next sample is on its way
    const bufferMax = whole('buffer_max', setting.buffer_max); lastBufferMax = bufferMax;
    // settle(needed): the results of the snapshot some signal still needs stay for the next cycle (deferred), the others
    // leave the queue; what is kept beyond buffer_max goes, oldest first, and is counted
    const settle = needed => {
      const snap = new Set(batch); let replayed = 0; let kept = 0;
      const rest = [];
      for (const r of pending) {
        if (!snap.has(r)) { rest.push(r); continue; }           // finished after the snapshot: the next cycle's
        if (needed(r)) { r.deferred = true; kept++; rest.push(r); } else if (r.deferred && !r.rejected) replayed++;
      }
      let over = Math.max(0, kept - bufferMax);
      const dropped = over;
      pending.length = 0;
      for (const r of rest) { if (over > 0 && snap.has(r)) { over--; continue; } pending.push(r); }   // one pass, oldest first
      if (incident) incident.replayed += replayed;
      if (dropped) { openIncident(nowMs).dropped_results += dropped; log({ event: 'buffer_dropped', count: dropped, reason: 'overflow' }); }
      return dropped;
    };
    // back after an outage: the locks may have been lost meanwhile (a migration, another platform). Asked here, right
    // before the first write, not before the collection — nothing is written until main says they are ours again
    if (got && downSince != null && fence && !(await Promise.resolve().then(fence).catch(() => false))) { got = null; log({ event: 'store_back_fenced' }); }
    if (!got) {   // collection only: nothing is evaluated or saved; health says so, the results wait
      storeAway(t0);   // what waits is applied before hours are closed
      if (downSince == null) { downSince = nowMs; openIncident(nowMs).down = true; log({ event: 'store_down', held: batch.length }); }
      settle(() => true);
      health.lastCycleMs = Date.now(); health.lastSaveFailures = Math.max(1, health.lastSaveFailures);
      return { store_down: true, due: due.length, held: pending.length, cycle_ms: Date.now() - t0 };
    }
    const openKeys = got.openKeys;
    let down = false;                 // a transaction found the store gone: the signals after it are not tried this cycle
    const unfinished = new Set();     // signals whose results stay for the next cycle
    // how a signal's transaction ended when it did not commit: tried = the results it went through (at most REPLAY_MAX)
    const noteFail = (s, e, tried, more) => {
      if (e.code === 'ESUPERSEDED') throw e;
      if (storeDown(e)) { down = true; unfinished.add(s.id); uncertain.add(s.id); return; }
      if (lockish(e)) { unfinished.add(s.id); return; }   // retries used up on a lock: not lost, tried again next cycle
      // anything else will fail the same way again: this signal lets the results it tried go (counted); others still get
      // them, and what it did not reach yet stays
      const last = tried && tried[tried.length - 1];
      if (last) { for (const r of tried) r.rejected = true; passed.set(s.id, { gen: last.gen, seq: last.seq }); openIncident(nowMs).rejected += tried.length; log({ event: 'buffer_dropped', count: tried.length, reason: 'rejected', signal_id: s.id }); }
      if (more) unfinished.add(s.id);
    };
    const bySource = new Map();
    for (const r of batch) {
      if (r.turn < (sourceOnAt.get(r.source_id) ?? 0)) continue;   // started before the source was switched back on
      if (r.skipped && r.turn === sourceOnAt.get(r.source_id)) continue;   // an old call still running when it came back: not a failure of the new one
      if (!bySource.has(r.source_id)) bySource.set(r.source_id, []); bySource.get(r.source_id).push(r);
    }
    const ts = now();
    // finished before the clock was set back: nothing is written ahead of now, nor ahead of what the same source brought
    // after it (kept while the store was away, they are judged together: an alert must not end before it began)
    for (const rs of bySource.values()) {
      let top = ts;
      for (let i = rs.length - 1; i >= 0; i--) { if (!rs[i].ts_utc) continue; if (rs[i].ts_utc > top) rs[i].ts_utc = top; else top = rs[i].ts_utc; }
    }
    let targetFail = 0, collectorFail = 0, saveFailed = 0, discarded = 0;   // discarded: signals whose meaning changed since this cycle read it
    const skipped = batch.filter(r => r.skipped && !r.deferred).length;

    // 2. every signal: disabled / key changed / hold / not collectable / samples / stale
    let unseen = 0; let escalated = 0;   // escalated: signals that are unknown for too long now, whatever has been said of it
    const missMs = awayMs(health.cycleS);
    // Unknown since a time nobody looked in (U7): "for too long" counts from the first heartbeat after it, the return, or
    // every signal collected once an hour would raise an alert each time a machine is switched on after a weekend. Read from
    // the heartbeats, so that a second restart soon after does not forget it; asked once per Gray, and only for one that
    // would count now. The return may be this very cycle, whose heartbeat is not written yet: from now on. The answer is
    // kept while the process runs: where heartbeats cannot be written, every cycle would find a later "now". (By id: one a
    // wrong clock wrote ahead, before it was corrected, is not the return. Of the ten minutes before it, a seek; the whole
    // table only when nobody looked then.) What was unknown before the absence had a heartbeat near its beginning and keeps
    // its time. None before it: the platform's first cycle never wrote one, and the next one is the return as well — unless
    // that one is as old as heartbeats are kept: then those before it were purged, and nothing says that nobody was there.
    // -> { since, at }
    const beatsFrom = ts.getTime() - whole('heartbeat_days', setting.heartbeat_days) * 24 * HOUR;
    const lookedFrom = async (req, s, st, own) => {
      const since = +new Date(st.since_utc); const k = own || seenFrom.get(s.id);
      if (k && k.since === since) return k;
      const r = (await req().input('t', sql.DateTime2(3), new Date(since)).query('DECLARE @b bigint = (SELECT MAX(id) FROM heartbeat WHERE at_utc < @t AND at_utc >= DATEADD(minute, -10, @t)); IF @b IS NULL SET @b = (SELECT TOP (1) id FROM heartbeat WHERE at_utc < @t ORDER BY id DESC); SELECT @b AS before, (SELECT MIN(at_utc) FROM heartbeat WHERE at_utc >= @t AND id > ISNULL(@b, 0)) AS after')).recordset[0];
      const back = r.after ? +new Date(r.after) : ts.getTime();
      return { since, at: back - since > missMs && (r.before || back - beatsFrom > missMs) ? back : since };
    };
    for (const s of cfg.signals) {
      if (s.id === selfSignalId || s.id === capSignalId) continue;   // the platform's own signals: evaluated below, never held
      const prev = cfg.states.get(s.id) || null;
      if (down) { unfinished.add(s.id); if (!active(s)) offPending.add(s.id); continue; }
      if (!active(s)) {   // switched off: no collection, no notification; open alerts close and the state starts over when back on
        const why = !s.enabled ? 'signal_disabled' : !s.target_enabled ? 'target_disabled' : 'source_disabled';
        const toGray = prev && !(prev.state === 'gray' && prev.gray_kind === 'unknown' && prev.last_reason_code === why && !prev.hold_kind);
        if (!toGray && !openKeys.has(s.id) && !ahead(prev, ts).length) continue;
        offPending.add(s.id);   // until its reset is committed
        try {
          await inTx(async (req, notes) => {
            // decided again under the lock: switched back on while this cycle waited -> nothing to do here
            const now2 = await savedNow(req, s.id);
            if (now2 && active(now2)) return;
            const cur = await restate(req, s, (await req().input('id', sql.Int, s.id).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null, ts);
            if (cur && !(cur.state === 'gray' && cur.gray_kind === 'unknown' && cur.last_reason_code === why && !cur.hold_kind)) {
              const r = rag.forceGray(cur, 'unknown', why, ts); await apply(req, notes, s, cur, { ...r, next: { ...r.next, hold_kind: null, hold_window_id: null } });
            }
            const held = now2 ? (await holdNow(req, cfg, s, ts, now2)).by : null;
            await alerts.closeFor(req, s, why, ts, (cur && cur.hold_kind) || held ? null : notes);   // off wins over a hold; silent when held
          });
          offPending.delete(s.id);
        } catch (e) { saveFailed++; offPending.add(s.id); log({ event: 'signal_eval_failed', signal_id: s.id, code: e.code || e.name }); noteFail(s, e, null, false); }
        continue;
      }
      const policy = s.policy;
      // this signal's results of the snapshot: not those from before it was switched back on, not those it refused
      const onAt = sigOnAt.get(s.id) || null;
      const all = (s.source_id != null && bySource.get(s.source_id) || []).filter(r => dueFor(r, s.id));
      const mine = all.slice(0, REPLAY_MAX);   // a long backlog goes in parts; collection goes on between them
      const att = { cut: all.length > mine.length };   // counted by the attempt that commits
      // a stop has begun: a backlog is not worked through now (it could take longer than the stop may) — it is counted
      // as dropped by the stop, like everything else still waiting
      if (stopRequested && !force && all.some(r => r.deferred)) { unfinished.add(s.id); continue; }
      try {
        const state = await inTx(async (req, notes, attempt) => {
          att.tf = 0; att.cf = 0; att.disc = 0; att.late = []; att.unseen = false; att.ownAt = null; att.own = null; att.seen = null; att.long = false;
          const lateSeen = (attempt > 0 || uncertain.has(s.id)) && mine.length ? await lateSeenOf(req, s, mine[0].ts_utc) : null;
          // S-29, under the storage writer lock: the signal still means what this cycle read (else its results are
          // dropped and it waits for the next cycle), and the state is read again (a retried transaction sees what an
          // earlier attempt committed)
          // (switched off meanwhile, itself, its system or its source: nothing opens for it any more; the next cycle closes what is open)
          const ver = await savedNow(req, s.id);
          if (!ver || ver.config_version !== (s.config_version ?? 1) || !active(ver)) { att.disc++; return null; }
          if (ver.gray_escalate_s != null && ver.gray_escalate_s !== s.policy.gray_escalate_s) s.policy = { ...s.policy, gray_escalate_s: ver.gray_escalate_s };   // switched off, or given longer, while this cycle collected
          const { by: heldBy, windowId } = await holdNow(req, cfg, s, ts, ver);
          const row = (await req().input('id', sql.Int, s.id).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null;
          let base = await restate(req, s, row, ts, mine);
          const wasHeld = !!(base && base.hold_kind);
          const quiet = wasHeld || heldBy ? null : notes;   // no notification while held (before or now)
          const key = alerts.dedupKey(s); const evalKey = evalKeyOf(s);
          const openNow = (await req().input('s', sql.Int, s.id).query("SELECT dedup_key FROM alert WHERE signal_id = @s AND status <> 'resolved'")).recordset.map(r => r.dedup_key);
          let judged = false;   // a result was judged in this attempt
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
              raw = { ...r.next, since_utc: ts, pending_state: null, pending_count: 0, last_value: null, last_sample_utc: null, last_ok_utc: null, eval_key: evalKey };
              if (r.transition) rawTr.push(r.transition);
            }
          }
          const step = r => { raw = r.next; if (r.transition) rawTr.push(seenAs(r.transition, raw)); };
          // transitions stay in time order: a result that finished while the cycle before this one was writing is older than
          // a hold released there, and counts from the release. (Never after now: restate.)
          const since = raw && raw.since_utc ? new Date(raw.since_utc).getTime() : -Infinity;
          let notBefore = keyChanged ? ts.getTime() : since;
          // (back on, it waits for its first sample like a new one: the age of the last one from before is not its age)
          const again = { last_value: null, last_sample_utc: null, last_ok_utc: null };
          if (raw && rag.isOff(raw)) { const r = rag.forceGray(raw, 'unknown', 'switched_on', ts); step({ ...r, next: { ...r.next, ...again } }); notBefore = ts.getTime(); }   // back on: the off time ends here
          // seen switched off, but that reset never committed, and it is on again: what the committed reset and the
          // switch back on would have done — the old alerts end, the state starts over as unknown from now
          // (not once more over a sample taken since: this is then the retry of a commit whose answer was lost)
          else if (offPending.has(s.id) && raw && !(onAt && row.last_sample_utc && new Date(row.last_sample_utc).getTime() >= Math.min(onAt.ms, ts.getTime()) && new Date(row.last_sample_utc) <= ts)) {
            await alerts.closeFor(req, s, 'signal_disabled', ts, quiet);
            const r0 = rag.forceGray(raw, 'unknown', 'switched_on', ts);
            step({ next: { ...r0.next, ...again, since_utc: ts, pending_state: null, pending_count: 0 }, transition: r0.transition || (raw.state === 'gray' ? null : undefined) });
            notBefore = ts.getTime();
          }
          const src = s.source_id != null ? cfg.sources.get(s.source_id) : null;
          // no source: nothing was ever set to measure it. A source of a type this build has no collector for is another thing: somebody expects values
          if (!src || !src.enabled) step(rag.forceGray(raw, 'unknown', 'not_collectable', ts));
          else if (!adapters.has(src.source_type)) step(rag.forceGray(raw, 'unknown', 'source_unsupported', ts));
          else {
            const list = mine; const limitOf = st => rag.staleLimitMs(st, s.stale_after_s, src.interval_s);
            // When nobody was looking (U7: the platform was off, or the machine asleep), the last sample ran out without a
            // cycle to say so, and the first cycle back would carry the old state over the whole absence: a weekend
            // switched off was a Green weekend in the report. -> the time it ran out, else null. The evidence is the
            // heartbeat: with one written soon after that time an engine was there and judged by the settings of then (a
            // shorter interval saved since is no silence); with none left from before it (purged) nothing is known, and
            // nothing said. Without a stale rule the hourly seconds' patience counts.
            const ranOutUnseen = async (st, until) => {
              if (!st || !st.last_sample_utc || (st.state === 'gray' && st.last_reason_code === 'stale')) return null;
              const end = new Date(st.last_sample_utc).getTime() + (limitOf(st) || rag.silenceLimitMs(0, st.state !== 'gray' && st.last_quality === 'collector_fail' ? 0 : src.interval_s));
              if (until - end <= missMs || (lookedAt.get(s.id) === end + missMs && leftMs == null)) return null;
              const beat = (await req().input('b', sql.DateTime2(3), new Date(end + missMs)).query('SELECT TOP (1) at_utc AS at FROM heartbeat WHERE at_utc <= @b ORDER BY id DESC')).recordset[0];
              if (beat && new Date(beat.at).getTime() < end) return end;
              // somebody was there when it ran out, but without a stale rule (or with the source being called) nothing was
              // said, and then everybody left: unknown at least from there
              if (leftMs != null && leftMs >= end && until - leftMs > missMs) return leftMs + 1;   // after that heartbeat, not at it (lookedFrom)
              lookedAt.set(s.id, end + missMs); return null;   // stays so: asked once per sample, not every cycle
            };
            const closedOf = async () => (await req().query("SELECT value FROM setting WHERE [key] = 'finalized_before_utc'")).recordset.map(x => (x.value ? new Date(x.value) : null))[0] || null;
            // unknown from `end` on: never before the state's last change (the history stays in time order), nor in a closed hour
            // (one of them later than `until`: the clock was set back; it is said at `until` then, so that the counts of
            // before the silence end all the same)
            const wentStale = (end, until, closed) => {
              const at = Math.max(notBefore === -Infinity ? 0 : notBefore, closed ? closed.getTime() : 0, raw.since_utc ? new Date(raw.since_utc).getTime() : 0, end);
              step(rag.forceGray(raw, 'unknown', 'stale', new Date(Math.min(at, until))));
            };
            if (list && list.length) {
              let overrides = null;
              try { overrides = src.failure_overrides_json ? JSON.parse(src.failure_overrides_json) : null; } catch { overrides = null; }
              const closedBefore = await closedOf();
              // The clock is behind the closed hours (it was set back further than hours are kept open): every sample is
              // late until it has caught up. They are judged all the same — what is shown now must be what is measured
              // now — and the platform's own signal says why nothing is summarized (plat_clock)
              const clockBehind = closedBefore && closedBefore > ts;
              for (const r of list) {   // each finished result once, oldest first, at the time it finished
                // retry cursor: a result already applied (by an attempt whose acknowledgement was lost) is not applied again
                if (base && base.last_gen != null && (r.gen < base.last_gen || (r.gen === base.last_gen && r.seq <= Number(base.last_seq)))) continue;
                cursor = { last_gen: r.gen, last_seq: r.seq };
                if (r.keys && r.keys.get(s.id) !== evalKey) { att.disc++; continue; }   // collected for another target, metric or meaning
                const out = r.samples;
                const one = pickSample(out, s, src.source_type);
                const at = r.ts_utc || ts;
                let sample = { ts_utc: at, value: one.quality === 'ok' ? one.value : null, quality: 'ok', reason_code: null };
                if (one.quality !== 'ok') {
                  const c = cfg.classify(src.source_type, one.reason_code, s.category, overrides);
                  sample = { ...sample, quality: c.quality, reason_code: c.reason_code };
                  if (c.quality === 'target_fail') att.tf++; else att.cf++;
                }
                // recorded under a hold too (C13: a hold stops only what is shown); a late sample is kept, not evaluated:
                // its time is in a closed hour whose shown history is final
                if (await insertSample(req, s, sample, closedBefore, lateSeen, ms => att.late.push(ms)) === 'late' && !clockBehind) continue;
                const atEval = at.getTime() < notBefore ? new Date(notBefore) : at;
                const n0 = rawTr.length;
                // a result kept through an outage, after a silence longer than the stale rule: the cycles in between
                // judged nothing, so the consecutive counts end there, as their stale check would have ended them.
                // Never in a closed hour.
                const staleMs = limitOf(raw);
                const prevAt = raw && raw.last_sample_utc ? new Date(raw.last_sample_utc).getTime() : null;
                if (r.deferred && staleMs > 0 && prevAt != null && atEval.getTime() - prevAt > staleMs && !(raw.state === 'gray' && raw.last_reason_code === 'stale')) wentStale(prevAt + staleMs, atEval.getTime(), closedBefore);
                else { const end = await ranOutUnseen(raw, atEval.getTime()); const was = raw && raw.state; if (end != null) { wentStale(end, atEval.getTime(), closedBefore); if (was !== 'gray') att.unseen = true; } }
                step(rag.evaluate(policy, raw, { ...sample, ts_utc: atEval }, atEval)); judged = true;
                if (r.deferred || att.cut) for (let i = n0; i < rawTr.length; i++) rawTr[i].deferred = true;
                if (raw.state !== 'gray') att.ownAt = null; else if (r.deferred && att.ownAt == null) att.ownAt = atEval.getTime();
              }
            }
            // stale after the results too: a result that finished long ago does not count as fresh
            // (before its first sample a signal waits from now on: the row is made here, so that a first collection that
            // is slow is not "stale", and one that never comes is — or, without a stale rule, still escalates)
            if (!raw) raw = rag.initialState(ts);
            // (back from an absence it is said in the first cycle, also while the source is being called: hours are closed after it)
            const end = att.cut ? null : await ranOutUnseen(raw, ts.getTime());
            const was = raw.state; if (end != null) { wentStale(end, ts.getTime(), await closedOf()); if (was !== 'gray') att.unseen = true; }
            const age = ts.getTime() - new Date(raw.last_sample_utc || raw.since_utc).getTime(); const staleMs = limitOf(raw);
            // (not while a backlog is only partly applied: its last applied sample is old because the rest is still waiting)
            // (nor while the source is being called: with a stale rule shorter than a cycle and a slow answer, every sample
            // would be found too old seconds before the next one is in, and the count would never reach exit_n)
            if (!att.cut && !answering.has(src.id) && staleMs > 0 && age > staleMs && !(raw.state === 'gray' && raw.last_reason_code === 'stale')) step(rag.forceGray(raw, 'unknown', 'stale', ts));
          }
          if (!raw) { if (!heldBy) return base; raw = rag.initialState(ts); }   // held before its first result: shown held all the same
          raw = { ...raw, eval_key: evalKey, ...(cursor || {}) };
          // unknown since the store was away, while this engine went on collecting: that time counts, though no heartbeat could
          // be written (what was unknown before keeps its own time)
          att.own = raw.state === 'gray' && att.ownAt != null && !(base && +new Date(base.since_utc) === +new Date(raw.since_utc)) ? { since: +new Date(raw.since_utc), at: att.ownAt } : null;
          if (!base && !rawTr.length) rawTr.push({ from_state: 'gray', to_state: raw.state, gray_kind: raw.state === 'gray' ? 'unknown' : null, at_utc: ts, value: null, quality: null, reason_code: raw.last_reason_code || null });
          // What the state the signal is in now means for its alert, once everything there was is applied and nothing holds
          // it. Unknown for too long and no alert yet -> one opens, here, where the state, the hold and the version have just
          // been read under the lock: nothing is opened from a list that was made before somebody saved something.
          // An alert that results kept through an outage opened (notify_held) is told when it is still open now — not while
          // the signal is counting up to Green (the next sample decides), and also when no sample comes at all any more
          // (a restart in between: patience from the newest sample or this start on).
          const settleAlert = async st => {
            if (att.cut) return;
            const a = openNow.length || rawTr.length || keyChanged ? await alerts.activeOf(req, s) : null;
            if (a && a.notify_held && !a.first_ack_utc) {
              const from = Math.max(st.last_sample_utc ? +new Date(st.last_sample_utc) : 0, processStart.getTime());
              if (judged ? st.pending_state !== 'green' : ts.getTime() - from > rag.silenceLimitMs(s.stale_after_s, src && src.interval_s)) await alerts.announce(req, s, a.id, notes);
            }
            const patience = s.policy.gray_escalate_s;
            if (s.source_id == null || st.state !== 'gray' || st.gray_kind !== 'unknown' || !(patience > 0)) return;
            const tooLong = x => ts.getTime() - rag.escalateFromMs(policy, x, src && src.interval_s) >= patience * 1000;
            if (!tooLong(st)) return;
            const seen = await lookedFrom(req, s, st, att.own);
            att.seen = seen;
            if (seen.at !== seen.since && !tooLong({ ...st, since_utc: new Date(seen.at) })) return;
            att.long = true;
            if (!a) await alerts.openUnknown(req, s, st, ts, notes);
          };
          if (!wasHeld && !heldBy) {   // not held: the raw state is what is shown (as before S-30)
            for (const tr of rawTr) await saveTransition(req, notes, s, tr);
            if (!sameState(base, raw)) await saveState(req, s.id, raw);
            await settleAlert(raw);
            return raw;
          }
          // a hold that ended while a backlog is only partly applied stays until the signal has caught up: released now,
          // a Red of the applied part would open an alert that the rest then closes at an earlier time
          const heldNow = heldBy || (att.cut && wasHeld ? base.hold_kind : null);
          const windowNow = heldBy ? windowId : heldNow ? base.hold_window_id ?? null : null;
          // under a hold (now, or until this cycle): raw transitions are history; what ends the alert ends it, silently
          for (const tr of rawTr) {
            await saveTransition(req, null, s, tr, 'raw', false);
            await alerts.closeQuietly(req, s, tr.to_state, tr.at_utc);
          }
          if (heldNow) {
            let shown;
            if (!wasHeld) {   // the hold starts: shown Gray/hold, one shown transition, no alert change
              // what happened before this cycle was not under the hold: it is shown history too (an absence the hold
              // began in would stay Green up to now), silently. Without a Red: that is never shown without its alert
              let from = base; let over = false;
              for (const tr of rawTr) {
                if (!base || new Date(tr.at_utc) >= started) break;
                if (tr.to_state === 'red') { over = true; continue; }
                if (over && tr.to_state === from.state) { over = false; continue; }   // back to what is shown
                over = false;
                await saveTransition(req, null, s, { ...tr, from_state: from.state }, 'shown', false);
                from = { ...from, state: tr.to_state, gray_kind: tr.gray_kind, since_utc: tr.at_utc, last_reason_code: tr.reason_code };
              }
              const r = rag.forceGray(from, 'hold', heldNow, ts);
              if (r.transition) await saveTransition(req, null, s, r.transition, 'shown', false);
              shown = r.next;
            } else shown = { ...base, last_reason_code: heldNow };   // still held (hold <-> maintenance keeps since_utc)
            const row = { ...shown, eval_key: evalKey, last_gen: raw.last_gen ?? null, last_seq: raw.last_seq ?? null, last_quality: raw.last_quality, last_value: raw.last_value, last_sample_utc: raw.last_sample_utc, last_ok_utc: raw.last_ok_utc,
              raw_state: raw.state, raw_since_utc: raw.since_utc, raw_pending_state: raw.pending_state || null, raw_pending_count: raw.pending_count || 0, raw_reason_code: raw.last_reason_code || null,
              hold_kind: heldNow, hold_window_id: windowNow };
            await saveState(req, s.id, row);
            return row;
          }
          // the hold ends: shown becomes the raw state at once (it already counted its N), one transition at release time
          const shown = { ...raw, gray_kind: raw.state === 'gray' ? 'unknown' : null, since_utc: ts, hold_kind: null, hold_window_id: null };
          const tr = { from_state: base.state, to_state: shown.state, gray_kind: shown.gray_kind, at_utc: ts, value: raw.last_quality === 'ok' ? raw.last_value ?? null : null, quality: raw.last_quality || null, reason_code: 'hold_released' };
          await saveTransition(req, null, s, tr, 'shown', false);
          if (shown.state === 'red') {   // still Red: the alert from before the hold ends, a new one opens (new id, notified)
            const [before] = (await alerts.closeFor(req, s, 'hold_ended', ts, null)).slice(-1);
            await alerts.onTransition(req, s, seenAs({ ...tr, reason_code: raw.last_reason_code || tr.reason_code }, raw), notes, { previous: before ?? null });
          } else {
            await alerts.closeQuietly(req, s, shown.state, ts);
            // still unknown: how long it has been so counts from the end of the hold, and its alert with it (a new one then)
            if (shown.state === 'gray') await alerts.closeFor(req, s, 'hold_ended', ts, null, { only: 'unknown' });
          }
          await saveState(req, s.id, shown);
          await settleAlert(shown);
          return shown;
        });
        targetFail += att.tf; collectorFail += att.cf; discarded += att.disc;
        offPending.delete(s.id); uncertain.delete(s.id);
        if (att.unseen) unseen++;
        if (att.own || att.seen) seenFrom.set(s.id, att.own || att.seen);
        else if (state && !(state.state === 'gray' && state.gray_kind === 'unknown')) seenFrom.delete(s.id);
        if (att.long) escalated++;
        if (att.late && att.late.length) { const m = lateDone.get(s.id) || new Map(); for (const ms of att.late) m.set(ms, (m.get(ms) || 0) + 1); lateDone.set(s.id, m); }
        if (mine.length) { const last = mine[mine.length - 1]; passed.set(s.id, { gen: last.gen, seq: last.seq }); }
        if (att.cut) unfinished.add(s.id);   // a state built on part of a backlog is not the current one: the signal is not done
      } catch (e) {
        saveFailed++;
        log({ event: 'signal_eval_failed', signal_id: s.id, code: e.code || e.name });
        noteFail(s, e, mine, att.cut);
      }
    }

    // 3. heartbeat (before the self signal, so a heartbeat that cannot be written also turns the platform Red)
    const cycleMs = Date.now() - t0;
    const ran = batch.filter(r => !r.skipped && !r.deferred).length;
    // through inTx like every write of the engine: an engine that has been replaced writes no heartbeat either
    const hbAt = now();   // fixed before the write: a retry after a lost answer finds the row and adds none
    if (!down) await inTx(req => req().input('at', sql.DateTime2(3), hbAt).input('ms', sql.Int, cycleMs).input('n', sql.Int, ran).input('tf', sql.Int, targetFail).input('cf', sql.Int, collectorFail)
      .input('sk', sql.Int, skipped).input('ps', sql.DateTime2(3), processStart).input('rc', sql.Int, restartCount)
      .query('IF NOT EXISTS (SELECT 1 FROM heartbeat WHERE at_utc = @at AND process_start_utc = @ps) INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count) VALUES (@at, @ms, @n, @tf, @cf, @sk, @ps, @rc)'))
      .catch(e => { if (e.code === 'ESUPERSEDED') throw e; saveFailed++; if (storeDown(e)) down = true; log({ event: 'heartbeat_save_failed', code: e.code || e.name }); });

    // 4. platform self signal: what is wrong with MMP itself. Signals that stay unknown are not that: each of them has its
    // own alert, which says which one it is
    const selfSig = cfg.signals.find(s => s.id === selfSignalId) || { id: selfSignalId, target_id: null, metric: SELF.metric, name: SELF.name, target_name: SELF.target };
    const selfPrev = cfg.states.get(selfSignalId) || null;
    // a cycle that could not save every signal is a platform failure too (S-28): Red with the number of failed saves
    // the clock is behind the closed hours: nothing is summarized until it has caught up
    const closedTo = Date.parse(setting.finalized_before_utc || '');
    const selfSample = saveFailed ? { ts_utc: ts, value: saveFailed, quality: 'ok', reason_code: 'plat_save_failed' }
      : closedTo > ts.getTime() ? { ts_utc: ts, value: 1, quality: 'ok', reason_code: 'plat_clock' }
      : { ts_utc: ts, value: 0, quality: 'ok', reason_code: null };
    if (down) saveFailed = Math.max(1, saveFailed);
    // (not while a signal is still catching up with what an outage left: a recovery of the platform would be said early)
    else if (!unfinished.size || saveFailed) try { await inTx(async (req, notes) => { const sp = await restate(req, selfSig, (await req().input('id', sql.Int, selfSignalId).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null, ts); return apply(req, notes, selfSig, sp, rag.evaluate(SELF_POLICY, sp, selfSample, ts)); }); } catch (e) { if (e.code === 'ESUPERSEDED') throw e; saveFailed++; if (storeDown(e)) down = true; log({ event: 'self_save_failed', code: e.code || e.name }); }
    // S-02: what stays for the next cycle — the results of sources with a signal that is not done
    const waiting = cfg.signals.filter(x => unfinished.has(x.id) && x.source_id != null && active(x));   // a switched-off signal needs no results
    settle(r => waiting.some(x => x.source_id === r.source_id && dueFor(r, x.id)));
    const held = pending.filter(r => r.deferred).length;
    if (down) { storeAway(t0); if (downSince == null) { downSince = nowMs; openIncident(nowMs).down = true; log({ event: 'store_down', held }); } }
    else if (downSince != null) { log({ event: 'store_back', down_s: Math.max(0, Math.round((nowMs - downSince) / 1000)), held }); downSince = null; }
    // the incident ends when nothing is waiting any more: its figures are frozen then and written to the audit trail
    if (incident && !down && !held) { closed.push({ ...incident, to_ms: nowMs }); incident = null; }
    // (rows that cannot be written do not pile up: beyond 20 the two oldest become one, totals kept)
    while (closed.length > 20) { const [x, y] = closed.splice(0, 2); closed.unshift({ since_ms: x.since_ms, to_ms: y.to_ms, down: x.down || y.down, replayed: x.replayed + y.replayed, dropped_results: x.dropped_results + y.dropped_results, rejected: x.rejected + y.rejected }); }
    if (!down) await recordIncidents();
    // notifications: once a cycle, after everything of the cycle is committed (never from inside a transaction: a slow
    // channel must not hold up the signals after it). Not while the store is away, not by an engine that is stopping.
    if (!down && !superseded) {
      // acknowledgements whose end has come are open again (a failure is tried again next cycle; it stops nothing)
      // (not for a signal still working through kept results; another engine having the database is not "a failure")
      await inTx(req => alerts.expireAcks(req, [...unfinished])).then(n => { if (n) log({ event: 'ack_expired', count: n }); }, e => { if (e.code === 'ESUPERSEDED') throw e; log({ event: 'ack_expire_failed', code: e.code || e.name }); });
      const sent = outbox.drain().then(() => { if (superseded) endSuperseded(); });
      if (awaitSend) await sent;
    }
    // health: a cycle counts as saved only when every signal, the self signal and the heartbeat were written — and no
    // signal is still working through kept results
    health.lastCycleMs = Date.now(); health.lastSaveFailures = Math.max(saveFailed, unfinished.size ? 1 : 0);   // catching up is not "ok"
    if (!saveFailed && !unfinished.size) { health.lastFullSaveMs = health.lastCycleMs; backMs = null; if (leftMs) leftMs = null; }
    // capacity: at the first cycle, then once an hour — after health is recorded, at most 5 s: a slow size query never
    // makes a cycle that saved everything look stale. Not part of the platform's health (an alarm, not a failure)
    if (!down && capSignalId != null && !capBusy && (lastCapMs == null || ts.getTime() < lastCapMs || ts.getTime() - lastCapMs >= CAP_EVERY_MS)) {
      capBusy = true;
      const capSig = cfg.signals.find(x => x.id === capSignalId) || { id: capSignalId, target_id: null, metric: CAP.metric, name: CAP.name, target_name: CAP.target };
      const run = (async () => {
        const sample = await measureCapacity(ts); const at = new Date(Math.min(ts.getTime(), now().getTime())); sample.ts_utc = at;   // (the clock may have been set back while it was asked)
        await inTx(async (req, notes) => {
          const cp = await restate(req, capSig, (await req().input('id', sql.Int, capSignalId).query('SELECT * FROM signal_state WITH (UPDLOCK, ROWLOCK) WHERE signal_id = @id')).recordset[0] || null, at);
          const r = rag.evaluate(CAP_POLICY, cp, sample, at);
          if (sample.quality !== 'ok') r.next = { ...r.next, last_value: null };
          return apply(req, notes, capSig, cp, r);
        });
        lastCapMs = at.getTime();
      })().catch(e => log({ event: 'capacity_save_failed', code: e.code || e.name })).finally(() => { capBusy = false; });
      let ct; await Promise.race([run, new Promise(r => { ct = setTimeout(r, 5000); })]); clearTimeout(ct);
    }
    if (unseen) log({ event: 'absence_recorded', count: unseen });   // signals whose history now says "unknown" for a time the platform was not there
    if (skipped) log({ event: 'sources_skipped_overrun', count: skipped });
    if (discarded) log({ event: 'results_discarded', count: discarded, reason: 'config_changed' });
    return { cycle_ms: cycleMs, save_failed: saveFailed, due: due.length, sources_run: ran, target_fail: targetFail, collector_fail: collectorFail, skipped, escalated, discarded, held, unfinished: unfinished.size };
  }

  // On start: count restarts and, if the heartbeat stopped longer than self_stale_s, record it on the platform signal.
  async function startup() {
    // generation: one atomic step per start, never reused (a start that dies before its first heartbeat still used one)
    // under the storage writer lock, like the check in every transaction: an older engine's transaction either commits
    // before this or sees the new number and writes nothing
    const gtx = new sql.Transaction(pool);
    await gtx.begin();
    let g; let s; let last; let restored = []; const notes = [];
    try {
      const req = () => new sql.Request(gtx);
      // our own rows are looked up and put right as one step: a save of the platform before, still on its way, is either
      // in before this or waits (administration lock first, as every save takes them)
      // (up to a minute: a long preview of the platform before must not make this start fail; in short waits, so that a
      // stop asked for meanwhile is not held up)
      let turn = false; let left = 60000;
      for (const t0 = performance.now(); !turn && !stopping() && left > 0; left = Math.floor(60000 - (performance.now() - t0))) turn = await adminLock(req, Math.min(2000, left));
      if (!turn) throw Object.assign(new Error('administration busy'), { code: stopping() ? 'stopped' : 'EADMIN_BUSY' });
      await writerLock(req);
      // that was a wait: the database is still ours — else the one who has it now would be told that it is not
      if (fence && !(await fence())) throw Object.assign(new Error('the runtime locks are not ours'), { code: 'ELOCK_NOT_HELD' });
      processStart = now();   // read after the wait: a clock corrected meanwhile must not leave times still to come behind
      s = await settings({ request: req });   // likewise: the gap that includes the wait is judged by the limit as it is saved now
      allowNow = typeof s.http_allow === 'string' ? s.http_allow : '';
      const newest = (await req().query('SELECT TOP (1) restart_count FROM heartbeat ORDER BY id DESC')).recordset[0];
      restartCount = newest ? newest.restart_count + 1 : 0;
      // the last one written that is not still to come: a clock that was ahead must not hide how long nobody was there
      last = (await req().input('t', sql.DateTime2(3), processStart).query('SELECT TOP (1) at_utc FROM heartbeat WHERE at_utc <= @t ORDER BY id DESC')).recordset[0];
      g = (await new sql.Request(gtx).query("UPDATE setting SET value = CAST(ISNULL(TRY_CAST(value AS int), 0) + 1 AS nvarchar(400)), updated_utc = SYSUTCDATETIME(), updated_by = 'system' OUTPUT inserted.value WHERE [key] = 'engine_generation'")).recordset[0];
      // running from here on: the clean stop of the platform before is over (its time may lie a little ahead of now — markStopped)
      await new sql.Request(gtx).query("UPDATE setting SET value = '', updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHERE [key] = 'stopped_utc' AND value <> ''");
      await ensureSelfSignal(req);
      restored = await restoreOwnRows(req, notes);
      if (notes.length) await alerts.enqueue(req, notes, processStart);
      await gtx.commit();
    } catch (e) { await gtx.rollback().catch(() => {}); throw e; }
    generation = g ? Number(g.value) : restartCount + 1;
    for (const r of restored) log({ event: 'platform_row_restored', entity: r.entity, id: r.id });
    const staleS = whole('self_stale_s', s.self_stale_s);
    if (last && processStart.getTime() - new Date(last.at_utc).getTime() > staleS * 1000) {
      const prev = (await pool.request().input('id', sql.Int, selfSignalId).query('SELECT * FROM signal_state WHERE signal_id = @id')).recordset[0] || null;
      const sig = (await pool.request().input('id', sql.Int, selfSignalId).query('SELECT s.id, s.target_id, s.metric, s.name, s.config_version, t.name AS target_name FROM signal s JOIN target t ON t.id = s.target_id WHERE s.id = @id')).recordset[0]; sig.policy = SELF_POLICY;
      const gapS = Math.round((processStart.getTime() - new Date(last.at_utc).getTime()) / 1000);
      const p = prev || rag.initialState(processStart);
      await inTx(async (req, notes) => {
        const was = p.state === 'red' ? await restate(req, sig, p, processStart) : p;   // Red already, from a time still to come: Red from now on
        await saveState(req, selfSignalId, { ...was, state: 'red', gray_kind: null, since_utc: processStart, pending_state: null, pending_count: 0, last_quality: 'ok', last_reason_code: 'plat_heartbeat_gap', last_value: gapS });
        if (p.state !== 'red') await saveTransition(req, notes, sig, { from_state: p.state, to_state: 'red', gray_kind: null, at_utc: processStart, value: gapS, quality: 'ok', reason_code: 'plat_heartbeat_gap' });
      });
    }
    // Nothing is sent from here: what an earlier run left queued (and the start-up alert above) goes out at the end of
    // the first cycle, which has applied the holds and maintenance windows of now first.
    log({ event: 'engine_start', restart_count: restartCount });
    return { restart_count: restartCount };
  }

  // another engine has this database: stop for good, let the process end (main: exit 3). Said once, by whoever finds it
  // out first: the loop, or a notification being sent beside it
  function endSuperseded() {
    if (stopped) return;
    stopped = true; clearTimeout(timer); log({ event: 'engine_superseded' });
    if (onSuperseded) setImmediate(onSuperseded);   // not awaited here: the stop it starts waits for the cycle in progress
  }
  let current = null;   // the cycle in progress, so stop() can wait for its writes to finish
  function start() {
    stopped = false; stopRequested = false; gate.open();
    const loop = async () => {
      if (stopped) return;
      // the cycle reads the settings itself (and keeps the last interval when it cannot): nothing here needs the store
      try { await runCycle({ awaitSend: false }); } catch (e) { if (e.code !== 'ESUPERSEDED') log({ event: 'cycle_failed', code: e.code || e.name }); }
      if (superseded) endSuperseded();
      if (!stopped) timer = setTimeout(() => { current = loop(); }, health.cycleS * 1000);
    };
    current = loop();
  }
  // Stops scheduling, lets the cycle in progress finish its writes (its budget wait ends at once), then cancels collections
  // still in flight (HTTP aborts, SQL cancels) and waits for them to return (at most graceMs). Cancelling only after the cycle keeps a stop
  // from being recorded as collection failures. Results not yet evaluated are dropped and counted.
  async function stop() {
    stopped = true; stopRequested = true; clearTimeout(timer);
    gate.close();   // first: nothing waiting in line starts any more (no result, no failure sample for it)
    if (cutBudget) cutBudget();
    await current;
    await outbox.idle();   // a notification being sent is finished and recorded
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
  // before(): awaited once the test has its place and is about to call the adapter (the audit row: a test that could
  // not start leaves none); when it throws, nothing is called.
  async function probe(src, { signal, before } = {}) {
    if (probing.has(src.id) || running.has(src.id)) return { busy: true };
    const adapter = adapters.get(src.source_type);
    if (!adapter) return { ms: 0, samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'source_unsupported' }] };
    let cfg;
    try { cfg = JSON.parse(src.config_json || '{}'); } catch { return { ms: 0, samples: [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_internal' }] }; }
    const release = gate.tryAcquire();   // a test does not wait in line: no free place (or a stop) -> busy
    if (!release) return { busy: true };
    const ac = new AbortController();
    const onGone = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onGone, { once: true }); }
    if (stopRequested) ac.abort();   // a stop is under way (not merely a never-started engine)
    probing.set(src.id, ac);   // reserved before the first await below: a cycle starting meanwhile leaves this source alone
    const drop = () => { release(); if (probing.get(src.id) === ac) probing.delete(src.id); if (signal) signal.removeEventListener('abort', onGone); };
    const not = code => ({ ms: 0, timed_out: false, samples: FAIL(code) });
    if (ac.signal.aborted) { drop(); return not('plat_adapter_error'); }
    // HTTP: the destination policy as it is saved now (a test right after a change, or before the first cycle, must not
    // run on an older one). When it cannot be read nothing is dialled — never on a policy read earlier. The read is
    // under the test's own time limit and cancel; other source types need none.
    let allow;
    if (src.source_type === 'http_check') {
      let pt;
      const cut = new Promise(res => { pt = setTimeout(() => res(null), src.timeout_ms); ac.signal.addEventListener('abort', () => res(null), { once: true }); });
      const read = await Promise.race([settings(pool).then(x => ({ v: x.http_allow }), () => null), cut]);
      clearTimeout(pt);
      if (ac.signal.aborted) { drop(); return not('plat_adapter_error'); }   // cancelled meanwhile (the browser left, a stop began)
      if (!read || typeof read.v !== 'string') { drop(); return not('plat_internal'); }
      allow = read.v;
    }
    if (before) { try { await before(); } catch (e) { drop(); throw e; } }
    const t0 = Date.now(); let t;
    const deadline = new Promise(res => { t = setTimeout(() => { ac.abort(); res(null); }, src.timeout_ms + graceMs); });
    const call = Promise.resolve().then(() => adapter.collect(cfg, { env, timeout_ms: src.timeout_ms, max_rows: src.max_rows, max_bytes: src.max_bytes, signal: ac.signal, http_allow: allow })).catch(() => 'error').finally(release);
    call.finally(() => { if (probing.get(src.id) === ac) probing.delete(src.id); if (signal) signal.removeEventListener('abort', onGone); });   // held until the call ends, even past the deadline
    const stopWait = new Promise(res => ac.signal.addEventListener('abort', () => setTimeout(() => res(null), graceMs).unref(), { once: true }));
    const got = await Promise.race([call, deadline, stopWait]);
    clearTimeout(t);
    if (got === null) { abandoned++; call.finally(() => { abandoned--; }); }   // nobody waits for it any more, but it keeps its place
    const samples = got === null || got === 'error' || !Array.isArray(got) ? [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }] : got;
    return { ms: Date.now() - t0, timed_out: got === null, samples };
  }

  // May hours be closed? Only while the engine is cycling, and after an absence only once every signal has been written:
  // what the history says about the absence cannot be added to a closed hour. A signal that can never be written does not
  // hold up the closing (and the purge) for good. While the store is away nothing is closed: results wait here.
  const settled = (at = Date.now()) => downSince == null && health.lastCycleMs != null && at - health.lastCycleMs <= awayMs(health.cycleS) && (backMs == null || at - backMs > 3600e3);

  // owns(): a start that was given up never had the database: nothing of ours to mark as stopped, and nothing to wait for
  return { settled, configChanged: () => { cfgEpoch++; }, startup, start, stop, runCycle, health, sourceStats, perf, probe, get generation() { return generation; }, get probingCount() { return probing.size; }, get gateFree() { return !stopRequested && gate.running < gate.max && gate.queued === 0; }, get pendingKeys() { return pending.map(r => r.keys.size); }, get pendingCount() { return pending.length; }, get stopped() { return stopped; }, get stopping() { return stopRequested; }, get superseded() { return superseded; }, owns: async () => generation > 0 && inTx(async () => true).then(() => true, () => false), get storeDownSince() { return downSince; }, ensureSelfSignal, alerts, outbox, get selfSignalId() { return selfSignalId; }, get capSignalId() { return capSignalId; }, get restartCount() { return restartCount; }, get processStart() { return processStart; }, running };
}

module.exports = { createEngine, settings, DEFAULT_POLICY };
