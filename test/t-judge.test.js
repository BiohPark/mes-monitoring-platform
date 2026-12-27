'use strict';
// V1: what a business service (or one system of it) is judged to be from its signals (services.js judge; docs/adr/011).
// Without a database: every reason, every pair of them, what counts and what does not, the order of a list — and, over
// random mixtures, the one promise the overview makes: Green means everything needed is watched, seen now, and Green.
const test = require('node:test');
const assert = require('node:assert');
const { judge, byUrgency, signalsByUrgency, REASONS } = require('../src/server/services');

let ids = 0;
const sig = (over = {}) => { const id = over.id || ++ids; return { id, name: `s${id}`, target_id: 1, required: true, off: null, state: 'green', gray_kind: null, reason_code: null, since_utc: '2026-01-02T00:00:00.000Z', pending: null, alert: null, ...over }; };
const at = m => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
const unknown = { state: 'gray', gray_kind: 'unknown' }; const held = { state: 'gray', gray_kind: 'hold' };
const DB = { id: 1, name: 'db1' };
// what makes a service so, one of each reason (`no_required` and `not_watched` are about what is missing)
const MAKES = {
  red: () => [sig({ state: 'red' })], unknown: () => [sig(unknown)], switched_off: () => [sig({ ...unknown, off: 'signal' })], amber: () => [sig({ state: 'amber' })],
  optional_red: () => [sig({ state: 'red', required: false }), sig()], hold: () => [sig(held)], green: () => [sig()],
};
const EXPECT = { red: ['red', null], unknown: ['gray', 'unknown'], switched_off: ['gray', 'unknown'], not_watched: ['gray', 'unknown'], no_required: ['gray', 'unknown'], amber: ['amber', null], optional_red: ['amber', null], hold: ['gray', 'hold'], green: ['green', null] };

test('Every reason on its own: the state, and the signal or system to look at', () => {
  assert.deepStrictEqual(REASONS, Object.keys(EXPECT));
  for (const [reason, make] of Object.entries(MAKES)) {
    const signals = make(); const j = judge(signals, { systems: [DB] });
    assert.deepStrictEqual([j.reason, j.state, j.gray_kind], [reason, ...EXPECT[reason]]);
    assert.strictEqual(j.lead && j.lead.id, reason === 'green' ? null : signals[0].id, reason);
    assert.strictEqual(j.lead_system, null);
  }
  // a state never written yet is a Gray without its kind: unknown, not on hold
  assert.strictEqual(judge([sig({ state: 'gray', gray_kind: null })]).reason, 'unknown');
  for (const signals of [[], [sig({ required: false })], [sig({ required: false, ...unknown })]]) {
    const j = judge(signals); assert.deepStrictEqual([j.reason, j.state, j.gray_kind, j.lead], ['no_required', 'gray', 'unknown', null]);
  }
  const j = judge([sig()], { systems: [{ id: 3, name: 'was2' }, DB, { id: 2, name: 'was1' }] });
  assert.deepStrictEqual([j.reason, j.state, j.gray_kind, j.lead, j.lead_system.name, j.counts.unwatched], ['not_watched', 'gray', 'unknown', null, 'was1', 2]);
});

test('Two reasons at once: the worse one names the service, the other is still counted', () => {
  const COUNT = { red: 'red', unknown: 'unknown', switched_off: 'off', amber: 'amber', optional_red: 'optional_red', hold: 'hold', green: 'green', not_watched: 'unwatched' };
  const kinds = [...Object.keys(MAKES), 'not_watched'];
  for (const a of kinds) for (const b of kinds) {
    if (a === b) continue;
    const signals = [a, b].flatMap(k => (MAKES[k] ? MAKES[k]() : [])); const systems = [a, b].includes('not_watched') ? [DB, { id: 9, name: 'idle' }] : [DB];
    const j = judge(signals, { systems }); const worse = REASONS.indexOf(a) < REASONS.indexOf(b) ? a : b;
    assert.strictEqual(j.reason, worse, `${a} + ${b}`);
    for (const k of [a, b]) assert.ok(j.counts[COUNT[k]] >= 1, `${a} + ${b}: ${k} is counted`);
  }
  // nothing required, and a system nobody watches: what is missing first
  assert.strictEqual(judge([sig({ required: false })], { systems: [DB, { id: 9, name: 'idle' }] }).reason, 'not_watched');
});

test('What is not required never makes a service Red or unknown; what is required and off is not fine', () => {
  let j = judge([sig(), sig({ required: false, state: 'red' }), sig({ required: false, ...unknown }), sig({ required: false, state: 'amber' }), sig({ required: false, ...held })]);
  assert.deepStrictEqual([j.state, j.reason, j.counts.judged, j.counts.optional_red, j.counts.optional_unknown], ['amber', 'optional_red', 1, 1, 1]);
  j = judge([sig(), sig({ required: false, ...unknown })]);
  assert.deepStrictEqual([j.state, j.counts.optional_unknown], ['green', 1]);
  // one that is off counts for nothing when it is not required, whatever its row still says
  j = judge([sig(), sig({ required: false, off: 'signal', state: 'red' })]);
  assert.deepStrictEqual([j.state, j.counts.optional_red, j.counts.off], ['green', 0, 0]);
  for (const off of ['signal', 'target', 'source']) {
    j = judge([sig(), sig({ ...unknown, off, name: `off by ${off}` })]);
    assert.deepStrictEqual([j.state, j.reason, j.counts.judged, j.counts.off, j.counts.unknown, j.lead.name], ['gray', 'switched_off', 2, 1, 0, `off by ${off}`]);
  }
  // a system whose only signal is off is watched by a switched-off signal: that is the reason said, not "no signal"
  assert.strictEqual(judge([sig({ ...unknown, off: 'signal' })], { systems: [DB] }).reason, 'switched_off');
  // …but one that is not even required, and off, watches nothing: the system is not watched, and the service not Green
  j = judge([sig(), sig({ target_id: 2, required: false, off: 'signal', state: 'green' })], { systems: [DB, { id: 2, name: 'was1' }] });
  assert.deepStrictEqual([j.state, j.reason, j.lead_system.name, j.counts.unwatched], ['gray', 'not_watched', 'was1', 1]);
});

test('One system: with nothing required it is judged by what there is, and says so', () => {
  const of = signals => judge(signals, { systems: [DB], optional: true });
  let j = of([sig({ required: false }), sig({ required: false, state: 'red' })]);
  assert.deepStrictEqual([j.state, j.reason, j.optional, j.counts.judged, j.counts.optional_red], ['red', 'red', true, 2, 0]);
  j = of([sig({ required: false })]); assert.deepStrictEqual([j.state, j.optional, j.counts.judged], ['green', true, 1]);
  // …and with something required, by that
  j = of([sig(), sig({ required: false, state: 'red' })]); assert.deepStrictEqual([j.state, j.reason, j.optional], ['amber', 'optional_red', false]);
  // an optional one that is off beside others says nothing; when everything is off, that is what there is to say
  j = of([sig({ required: false }), sig({ required: false, off: 'signal', ...unknown })]); assert.deepStrictEqual([j.reason, j.counts.off], ['green', 0]);
  j = of([sig({ required: false, off: 'source', ...unknown })]); assert.deepStrictEqual([j.reason, j.counts.off, j.optional], ['switched_off', 1, true]);
  assert.strictEqual(of([]).reason, 'not_watched');
});

test('Which signal is named: an alert nobody acknowledged first, then the longest, a time that is not known last', () => {
  const red = (m, over) => sig({ state: 'red', since_utc: m == null ? null : at(m), ...over });
  const lead = list => judge(list).lead.id;
  assert.strictEqual(lead([red(30, { id: 901 }), red(10, { id: 902 }), red(20, { id: 903 })]), 902);
  assert.strictEqual(lead([red(null, { id: 904 }), red(40, { id: 905 })]), 905);
  assert.strictEqual(lead([red(10, { id: 906, alert: { id: 1, acked: true } }), red(20, { id: 907, alert: { id: 2, acked: false } }), red(5, { id: 908 })]), 907);
  assert.strictEqual(lead([red(10, { id: 910 }), red(10, { id: 909 })]), 909);
  // the lead is one of those that made it so: an unknown one with an alert does not stand for the Red
  assert.strictEqual(lead([sig({ ...unknown, id: 911, since_utc: at(1), alert: { id: 3, acked: false } }), red(30, { id: 912 })]), 912);
  // Green: the one that is getting worse — one on its way back to Green is not
  const j = judge([sig(), sig({ id: 913, pending: { state: 'red', count: 1, need: 3 } })]);
  assert.deepStrictEqual([j.state, j.reason, j.lead.id, j.counts.watching], ['green', 'green', 913, 1]);
  assert.strictEqual(judge([sig({ state: 'red', pending: { state: 'green', count: 1, need: 2 } })]).counts.watching, 0);
  assert.strictEqual(judge([sig({ pending: { state: 'gray', count: 1, need: 3 } })]).counts.watching, 1);
});

test('The order of a list: the worst first; among the Green ones what is getting worse; then the name', () => {
  const as = (name, signals, systems = [DB]) => ({ id: ++ids, name, ...judge(signals, { systems }) });
  const list = [as('calm b', [sig()]), as('calm a', [sig()]), as('getting worse', [sig({ pending: { state: 'red', count: 1, need: 3 } })]), as('hold', [sig(held)]), as('amber', [sig({ state: 'amber' })]), as('nobody', [], []),
    as('unwatched', [], [DB]), as('off', MAKES.switched_off()), as('unknown', [sig(unknown)]), as('red, new', [sig({ state: 'red', since_utc: at(50) })]), as('red, old', [sig({ state: 'red', since_utc: at(2) })]), as('beside', MAKES.optional_red())];
  assert.deepStrictEqual(list.sort(byUrgency).map(x => x.name), ['red, old', 'red, new', 'unknown', 'off', 'unwatched', 'nobody', 'amber', 'beside', 'hold', 'getting worse', 'calm a', 'calm b']);
  // what else is getting worse does not put a service before one whose trouble nobody has acknowledged
  const wait = [as('watching too', [sig({ state: 'amber', since_utc: at(1), alert: { id: 1, acked: true } }), sig({ pending: { state: 'red', count: 1, need: 3 } })]), as('not acknowledged', [sig({ state: 'amber', since_utc: at(9), alert: { id: 2, acked: false } })])];
  assert.deepStrictEqual(wait.sort(byUrgency).map(x => x.name), ['not acknowledged', 'watching too']);
  const names = [sig({ name: 'g' }), sig({ name: 'w', pending: { state: 'amber', count: 1, need: 2 } }), sig({ name: 'h', ...held }), sig({ name: 'a', state: 'amber' }), sig({ name: 'u', ...unknown }), sig({ name: 'r2', state: 'red', since_utc: at(9) }), sig({ name: 'r1', state: 'red', since_utc: at(3) })];
  assert.deepStrictEqual(names.sort(signalsByUrgency).map(x => x.name), ['r1', 'r2', 'u', 'a', 'h', 'w', 'g']);
});

test('Any mixture: Green only when all that is needed is on, watched and Green; a Red is never hidden; every signal is counted once', () => {
  let seed = 20261227; const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const seen = new Set();
  for (let i = 0; i < 20000; i++) {
    const systems = [1, 2, 3].slice(0, rnd(4)).map(id => ({ id, name: `x${id}` }));
    const signals = Array.from({ length: rnd(6) }, () => { const [state, gray_kind] = [['green', null], ['green', null], ['green', null], ['amber', null], ['red', null], ['gray', 'unknown'], ['gray', 'hold']][rnd(7)];
      return sig({ target_id: 1 + rnd(3), required: rnd(3) > 0, off: rnd(8) ? null : ['signal', 'target', 'source'][rnd(3)], state, gray_kind, pending: rnd(6) ? null : { state: 'red', count: 1, need: 3 } }); });
    const j = judge(signals, { systems }); seen.add(j.reason);
    const need = signals.filter(s => s.required); const on = need.filter(s => !s.off); const c = j.counts;
    const fine = need.length > 0 && need.every(s => !s.off && s.state === 'green') && systems.every(x => signals.some(s => s.target_id === x.id && (!s.off || s.required))) && !signals.some(s => !s.required && !s.off && s.state === 'red');
    assert.strictEqual(j.state === 'green', fine, JSON.stringify(signals));
    assert.strictEqual(j.state === 'red', on.some(s => s.state === 'red'));
    assert.strictEqual(c.green + c.red + c.amber + c.unknown + c.hold + c.off, c.judged); assert.strictEqual(c.judged, need.length);
    assert.deepStrictEqual([j.state, j.gray_kind], EXPECT[j.reason]);
    // the same signals in another order are the same service
    const again = judge([...signals].reverse(), { systems: [...systems].reverse() });
    assert.deepStrictEqual([again.reason, again.lead && again.lead.id, again.lead_system && again.lead_system.id], [j.reason, j.lead && j.lead.id, j.lead_system && j.lead_system.id]);
  }
  assert.deepStrictEqual([...seen].sort(), [...REASONS].sort());
});
