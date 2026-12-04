'use strict';
// T-BOUND: boundary values, inclusive on/off, consecutive N (enter_n - 1 bad samples then recovery -> no transition),
// and the roll-up order Red > unknown Gray > Amber > Green with hold Gray left out.
const test = require('node:test');
const assert = require('node:assert');
const rag = require('../src/server/rag');

const P = (o = {}) => ({ direction: 'high', amber_on: 80, red_on: 90, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900, ...o });
const T0 = new Date('2026-12-01T00:00:00Z');
const at = i => new Date(T0.getTime() + i * 10000);
const ok = (v, i = 0) => ({ ts_utc: at(i), value: v, quality: 'ok' });
function feed(policy, values, start) {
  let st = start || { state: 'green', gray_kind: null, since_utc: T0, pending_state: null, pending_count: 0 };
  const trs = [];
  values.forEach((v, i) => {
    const s = typeof v === 'object' ? { ts_utc: at(i), ...v } : ok(v, i);
    const r = rag.evaluate(policy, st, s, at(i));
    st = r.next; if (r.transition) trs.push(r.transition);
  });
  return { st, trs };
}

test('boundary: exactly the threshold, ±1, inclusive true/false (high is bad)', () => {
  const inc = P({ inclusive: true }), exc = P({ inclusive: false });
  assert.strictEqual(rag.classifyValue(inc, 90), 'red');
  assert.strictEqual(rag.classifyValue(exc, 90), 'amber');
  assert.strictEqual(rag.classifyValue(inc, 89), 'amber');
  assert.strictEqual(rag.classifyValue(inc, 91), 'red');
  assert.strictEqual(rag.classifyValue(inc, 80), 'amber');
  assert.strictEqual(rag.classifyValue(exc, 80), 'green');
  assert.strictEqual(rag.classifyValue(inc, 79), 'green');
  assert.strictEqual(rag.classifyValue(exc, 81), 'amber');
});

test('boundary: low is bad (e.g. free space), inclusive true/false', () => {
  const inc = P({ direction: 'low', amber_on: 20, red_on: 10, inclusive: true }), exc = { ...inc, inclusive: false };
  assert.strictEqual(rag.classifyValue(inc, 10), 'red');
  assert.strictEqual(rag.classifyValue(exc, 10), 'amber');
  assert.strictEqual(rag.classifyValue(inc, 11), 'amber');
  assert.strictEqual(rag.classifyValue(inc, 9), 'red');
  assert.strictEqual(rag.classifyValue(exc, 20), 'green');
  assert.strictEqual(rag.classifyValue(inc, 21), 'green');
});

test('consecutive N: enter_n - 1 bad samples then recovery -> no transition, pending only', () => {
  const { st, trs } = feed(P(), [95, 95, 50]);
  assert.strictEqual(trs.length, 0);
  assert.strictEqual(st.state, 'green');
  const mid = feed(P(), [95, 95]).st;
  assert.strictEqual(mid.pending_state, 'red');
  assert.strictEqual(mid.pending_count, 2);
});

test('consecutive N: enter_n bad -> Red once; exit_n good -> Green', () => {
  const { st, trs } = feed(P(), [95, 95, 95, 95, 50, 50]);
  assert.deepStrictEqual(trs.map(t => `${t.from_state}>${t.to_state}`), ['green>red', 'red>green']);
  assert.strictEqual(st.state, 'green');
  assert.strictEqual(feed(P(), [95, 95, 95, 50]).st.state, 'red', 'one good sample is not enough (exit_n = 2)');
});

test('consecutive N: interrupted streak resets the count', () => {
  const { trs } = feed(P(), [95, 95, 50, 95, 95]);
  assert.strictEqual(trs.length, 0);
});

test('failure samples: target_fail -> Red after enter_n (amber if policy says), collector_fail -> unknown Gray, never Red', () => {
  const tf = { quality: 'target_fail', reason_code: 'http_5xx', value: null };
  let r = feed(P(), [tf, tf, tf]);
  assert.strictEqual(r.st.state, 'red');
  assert.strictEqual(r.trs[0].reason_code, 'http_5xx');
  assert.strictEqual(feed(P({ target_fail_state: 'amber' }), [tf, tf, tf]).st.state, 'amber');
  const cf = { quality: 'collector_fail', reason_code: 'sql_syntax', value: null };
  r = feed(P(), [cf, cf, cf, cf, cf]);
  assert.strictEqual(r.st.state, 'gray');
  assert.strictEqual(r.st.gray_kind, 'unknown');
  assert.ok(!r.trs.some(t => t.to_state === 'red'));
});

test('forceGray: stale / not_collectable immediately, no duplicate transitions', () => {
  const g = { state: 'green', gray_kind: null, since_utc: T0, pending_state: null, pending_count: 0 };
  const a = rag.forceGray(g, 'unknown', 'stale', at(1));
  assert.strictEqual(a.next.state, 'gray');
  assert.ok(a.transition);
  const b = rag.forceGray(a.next, 'unknown', 'stale', at(2));
  assert.strictEqual(b.transition, null);
});

test('roll-up order: Red > unknown Gray > Amber > Green, hold left out (combination table)', () => {
  const G = { state: 'green' }, A = { state: 'amber' }, R = { state: 'red' }, U = { state: 'gray', gray_kind: 'unknown' }, H = { state: 'gray', gray_kind: 'hold' };
  const key = x => (x === null ? 'none' : x.state === 'gray' ? `gray_${x.gray_kind}` : x.state);
  const table = [
    [[G], 'green'], [[G, A], 'amber'], [[A, U], 'gray_unknown'], [[U, R], 'red'], [[G, A, U, R], 'red'],
    [[G, U], 'gray_unknown'], [[H, G], 'green'], [[H, A], 'amber'], [[H, R], 'red'], [[H, U], 'gray_unknown'],
    [[H, H], 'gray_hold'], [[], 'none'], [[R, H, G], 'red'], [[A, A, G], 'amber'],
  ];
  for (const [states, want] of table) assert.strictEqual(key(rag.aggregate(states)), want, JSON.stringify(states));
});
