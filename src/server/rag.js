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

module.exports = { classifyValue, observe, needed, evaluate, forceGray, aggregate, initialState, isOff };
