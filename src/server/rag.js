'use strict';
// RAG evaluation (pure): one sample + policy + previous state -> next state. No I/O, no clock reads.
// States: green · amber · red · gray (gray_kind unknown | hold).

const RANK = { green: 0, amber: 1, red: 2 };

// Value -> green/amber/red by policy. `inclusive` decides whether the boundary value itself counts as crossed.
function classifyValue(policy, value) {
  const hi = policy.direction !== 'low';
  const crossed = on => on != null && (hi ? (policy.inclusive ? value >= on : value > on) : (policy.inclusive ? value <= on : value < on));
  if (crossed(policy.red_on)) return 'red';
  if (crossed(policy.amber_on)) return 'amber';
  return 'green';
}

// What one sample says, before the consecutive-N rule.
function observe(policy, sample) {
  if (sample.quality === 'target_fail') return policy.target_fail_state === 'amber' ? 'amber' : 'red';
  if (sample.quality === 'collector_fail') return 'gray';
  if (typeof sample.value !== 'number' || !Number.isFinite(sample.value)) return 'gray';
  return classifyValue(policy, sample.value);
}

// How many consecutive observations are needed to move from `cur` to `obs`.
// Getting worse (or losing sight -> gray) needs enter_n; getting better needs exit_n.
// From gray: back to green is a recovery (exit_n); to amber/red is a new problem (enter_n).
function needed(policy, cur, obs) {
  if (obs === 'gray') return policy.enter_n;
  if (cur === 'gray') return obs === 'green' ? policy.exit_n : policy.enter_n;
  return RANK[obs] > RANK[cur] ? policy.enter_n : policy.exit_n;
}

function initialState(now) {
  return { state: 'gray', gray_kind: 'unknown', since_utc: now, pending_state: null, pending_count: 0, last_reason_code: 'no_data' };
}

// Returns { next, transition|null }. `next` carries everything signal_state stores.
function evaluate(policy, prev, sample, now) {
  const p = prev || initialState(now);
  const waiting = p.state === 'gray' && sample.quality === 'ok';   // gray until exit_n good samples: say so
  const base = { ...p, last_quality: sample.quality, last_reason_code: sample.reason_code || (waiting ? 'awaiting_samples' : null), last_sample_utc: sample.ts_utc || now };
  if (sample.quality === 'ok' && typeof sample.value === 'number') { base.last_value = sample.value; base.last_ok_utc = sample.ts_utc || now; }
  const obs = observe(policy, sample);
  const curKey = p.state === 'gray' ? (p.gray_kind === 'hold' ? 'hold' : 'gray') : p.state;
  if (curKey === 'hold') return { next: base, transition: null };   // hold is decided outside (forceGray)
  if (obs === curKey) return { next: { ...base, pending_state: null, pending_count: 0 }, transition: null };
  const count = p.pending_state === obs ? p.pending_count + 1 : 1;
  if (count < needed(policy, curKey, obs)) return { next: { ...base, pending_state: obs, pending_count: count }, transition: null };
  const next = { ...base, last_reason_code: sample.reason_code || null, state: obs, gray_kind: obs === 'gray' ? 'unknown' : null, since_utc: now, pending_state: null, pending_count: 0 };
  return { next, transition: makeTransition(p, next, sample, now) };
}

// switched off (signal, target or source): Gray, counted as its own time in the hourly seconds (S-30)
const OFF = new Set(['signal_disabled', 'target_disabled', 'source_disabled']);
const isOff = st => st.state === 'gray' && OFF.has(st.last_reason_code);

// Immediate gray without the N rule: stale, not_collectable (unknown) or a known hold. Switching off and back on is a
// transition too, even from or to unknown Gray: the history must say when the signal was off.
function forceGray(prev, kind, reason, now) {
  const p = prev || initialState(now);
  if (p.state === 'gray' && p.gray_kind === kind && p.last_reason_code === reason) return { next: p, transition: null };
  const next = { ...p, state: 'gray', gray_kind: kind, last_reason_code: reason, pending_state: null, pending_count: 0 };
  const changed = !(p.state === 'gray' && p.gray_kind === kind) || isOff(p) !== isOff(next);
  if (changed) next.since_utc = now;
  return { next, transition: changed ? makeTransition(p, next, { quality: 'collector_fail', reason_code: reason, value: null }, now) : null };
}

// Two clocks that run on the source's own rhythm. A source collected every hour gives a sample every hour: "too old" and
// "unknown for too long" are measured from when the next sample was due, not from the last one (U6: with 3600 s between
// samples and 300 s of patience a healthy signal was stale for 55 minutes of every hour and never became Green).
// staleAfterMs: older than this, the newest sample is stale. 0 = the signal has no staleness rule.
// staleLimitMs: the same for a state as it is. A failed collection is not a look at the target: a Green (or Red) kept by it
// gets the patience, not another whole interval (or a daily source that cannot be read would stay Green for three days
// until enter_n failures are in). A Gray state is unknown already and keeps the reason of its failure.
// silenceLimitMs: the same where a silence has to end somewhere even without a rule (hourly seconds, the hourly chart): 300 s then.
const staleAfterMs = (staleAfterS, intervalS) => (staleAfterS > 0 ? (staleAfterS + (intervalS || 0)) * 1000 : 0);
const staleLimitMs = (st, staleAfterS, intervalS) => staleAfterMs(staleAfterS, st && st.state !== 'gray' && st.last_quality === 'collector_fail' ? 0 : intervalS);
const silenceLimitMs = (staleAfterS, intervalS) => staleAfterMs(staleAfterS || 300, intervalS);
// escalateFromMs: when an unknown Gray starts to count toward gray_escalate_s. From its beginning — except that while
// samples do arrive (they are being counted up to exit_n / enter_n) it counts from when the next one is due, for as long
// as the count may take from the beginning. After that the beginning counts again: a signal unknown for long that gets
// its first good sample stays escalated until it is known (not Green for a moment and Red again). The newest sample may be from before the Gray: a maintenance that ends starts a new one while
// the count goes on. A failure of the collection is not such a sample: it never buys time, and ends what a sample from
// before the Gray gave; nor is anything due from a
// source that has no collector.
function escalateFromMs(policy, st, intervalS) {
  const ms = t => (t == null ? -Infinity : new Date(t).getTime());
  const since = ms(st.since_utc); const seen = ms(st.last_quality === 'collector_fail' ? st.last_ok_utc : st.last_sample_utc);
  if (st.last_reason_code === 'source_unsupported' || (st.last_quality === 'collector_fail' && seen < since)) return since;
  const every = (intervalS || 0) * 1000; const due = seen + every;
  return due > since && due <= since + every * Math.max(policy.enter_n || 1, policy.exit_n || 1) ? due : since;
}

function makeTransition(prev, next, sample, now) {
  return { from_state: prev.state, to_state: next.state, gray_kind: next.state === 'gray' ? next.gray_kind : null, at_utc: now,
    value: typeof sample.value === 'number' ? sample.value : null, quality: sample.quality || null, reason_code: sample.reason_code || null };
}

// Roll-up: Red > unknown Gray > Amber > Green. Hold Gray is left out; all hold -> hold. Nothing -> null.
const ORDER = ['red', 'unknown', 'amber', 'green'];
function aggregate(states) {
  const keys = states.map(s => (s.state === 'gray' ? (s.gray_kind === 'hold' ? 'hold' : 'unknown') : s.state));
  const live = keys.filter(k => k !== 'hold');
  if (!live.length) return keys.length ? { state: 'gray', gray_kind: 'hold' } : null;
  const worst = ORDER.find(k => live.includes(k));
  return worst === 'unknown' ? { state: 'gray', gray_kind: 'unknown' } : { state: worst, gray_kind: null };
}

module.exports = { classifyValue, observe, needed, evaluate, forceGray, aggregate, initialState, isOff, staleAfterMs, staleLimitMs, silenceLimitMs, escalateFromMs };
