'use strict';
// U8 without a browser: what the handover folds into one entry and what it never folds; a nested answer as one line.
const test = require('node:test');
const assert = require('node:assert');

const at = min => new Date(Date.UTC(2026, 5, 10, 0, min)).toISOString();
const alert = (id, from, to, extra = {}) => ({ id: String(id), dedup_key: 'k1', signal_name: 's', opened_utc: at(from), resolved_utc: at(to), resolved_reason: 'recovered', note_count: 0, ack_by: null, assignee: null, ...extra });
const shape = out => out.map(x => (x.one ? x.one.id : x.many.map(a => a.id)));

test('U8: the handover folds a signal that came back by itself again and again, from the third time', async () => {
  const { foldClosed } = await import('../src/web/alerts.mjs');
  assert.deepStrictEqual(foldClosed([]), []);
  assert.deepStrictEqual(shape(foldClosed([alert(1, 0, 1), alert(2, 5, 6)])), ['2', '1'], 'two are two lines');
  const [g, ...rest] = foldClosed([alert(3, 20, 30), alert(1, 0, 1), alert(2, 5, 7)]);
  assert.deepStrictEqual([shape([g]), rest.length, g.total / 60e3, g.longest / 60e3], [[['3', '2', '1']], 0, 13, 10]);
  // the entry stands where its newest end is, the others around it by theirs; the same instant: the higher number first
  assert.deepStrictEqual(shape(foldClosed([alert(1, 0, 1), alert(2, 5, 7), alert(3, 8, 9), alert(9, 0, 100, { dedup_key: 'k2' }), alert(10, 0, 8, { dedup_key: 'k3' }), alert(11, 0, 8, { dedup_key: 'k4' })])), ['9', ['3', '2', '1'], '11', '10']);
  // by number, not by text
  assert.deepStrictEqual(shape(foldClosed([alert(9, 0, 5, { dedup_key: 'a' }), alert(10, 0, 5, { dedup_key: 'b' })])), ['10', '9']);
});

test('U8: what somebody touched, or what ended another way, is always a line of its own', async () => {
  const { foldClosed } = await import('../src/web/alerts.mjs');
  const three = [alert(1, 0, 1), alert(2, 2, 3), alert(3, 4, 5)];
  for (const x of [{ note_count: 1 }, { ack_by: 'op1' }, { assignee: 'op1' }, { resolved_reason: 'signal_disabled' }, { resolved_reason: 'config_changed' }, { dedup_key: 'elsewhere' }]) {
    assert.deepStrictEqual(shape(foldClosed([...three, alert(4, 6, 7, x)])), ['4', ['3', '2', '1']], JSON.stringify(x));
    assert.deepStrictEqual(shape(foldClosed([...three.slice(0, 2), alert(4, 6, 7, x)])), ['4', '2', '1'], `${JSON.stringify(x)}: the two that are left are not three`);
  }
});

test('U8: a nested answer is one readable line', async () => {
  const { flat } = await import('../src/web/flat.mjs');
  assert.strictEqual(flat({ files: { data: { size_mb: 72, capped: false }, log: null }, n: 0, x: undefined }, '없음'), 'files.data.size_mb 72 · files.data.capped false · files.log — · n 0');
  assert.strictEqual(flat({ list: ['a', 1, null], none: [], empty: {}, blank: '', rows: [{ t: 'x', n: 1 }, { t: 'y', n: 2 }] }, '없음'), 'list a, 1, — · none 없음 · empty 없음 · blank — · rows.1.t x · rows.1.n 1 · rows.2.t y · rows.2.n 2');
  assert.notStrictEqual(flat(['a, b']), flat(['a', 'b']), 'one name with a comma is not two');
  assert.strictEqual(flat({ missing: ['x, y', 'z'] }), 'missing "x, y", z');
  for (const [v, s] of [[null, '—'], [undefined, '—'], [{}, '없음'], [[], '없음'], ['ok', 'ok'], [false, 'false']]) assert.strictEqual(flat(v, '없음'), s);
});
