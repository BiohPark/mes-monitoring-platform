'use strict';
// U9: a board edited without JSON. The rows as pure functions (what the form does not know stays, whatever the shape),
// and what the server says about a definition with the path of the row it is about.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client } = require('./helpers');

test('U9 rows: other keys stay, untouched rows are the same objects, ids are new, any shape is survived', async () => {
  const B = await import('../src/web/boards.mjs');
  const a = { id: 'x', kind: 'problem_list', note: 1, options: { max: 5, more: true } }; const b = { kind: 'red_list', w: 7 };
  const p = B.patchRow([a, b], 0, { title: 'T', id: undefined });
  assert.deepStrictEqual(p[0], { kind: 'problem_list', note: 1, options: { max: 5, more: true }, title: 'T' }); assert.strictEqual(p[1], b); assert.strictEqual(a.id, 'x', 'not changed in place');
  assert.deepStrictEqual(B.patchMax([a, b], 0, 9)[0].options, { max: 9, more: true });
  assert.deepStrictEqual(B.patchMax([a, b], 0, undefined)[0].options, { more: true }, 'empty: only that key goes');
  assert.ok(!('options' in B.patchMax([{ kind: 'problem_list', options: { max: 5 } }], 0, undefined)[0]), 'nothing left of the options: no options');
  assert.deepStrictEqual(B.patchMax([{ kind: 'problem_list', options: 'x' }], 0, 3)[0].options, { max: 3 });
  assert.deepStrictEqual([B.move([1, 2, 3], 0, 1), B.move([1, 2, 3], 0, -1), B.move([1, 2, 3], 2, 1)], [[2, 1, 3], [1, 2, 3], [1, 2, 3]]);
  assert.strictEqual(B.newId([{ id: 'RED_LIST-1' }, { id: 'red_list-3' }, null, { }], 'red_list'), 'red_list-2');
  assert.deepStrictEqual([B.spanOf({ w: 4 }), B.spanOf({}), B.spanOf({ w: 99 }), B.spanOf(null), B.spanOf({ w: 'x' })], [4, 12, 12, 12, 12]);
  assert.deepStrictEqual([B.listOf(null), B.listOf('x'), B.listOf({})], [[], [], []]);
  const boards = [{ uid: 'a', kind: 'board' }, { uid: 'b', kind: 'board' }, { uid: 'r', kind: 'rotation' }];
  assert.deepStrictEqual(B.candidates(boards, 'A').map(x => x.uid), ['b'], 'plain boards, never itself');
  assert.deepStrictEqual([B.nextBoard(['A'], boards.slice(0, 2)), B.nextBoard(['a', 'b'], boards.slice(0, 2))], ['b', '']);
  const w = (...widgets) => B.problems({ kind: 'board', definition_json: { widgets } }).map(x => `${x.path} ${x.n}`);
  assert.deepStrictEqual(w({ kind: 'red_list', options: { max: 99 } }, { kind: 'problem_list', options: { max: 51 } }, null, { kind: 'problem_list', options: 'x' }, { kind: 'problem_list', options: { max: 1.5 } }, { kind: 'problem_list', options: {} }, { kind: 'problem_list' }),
    ['definition_json.widgets.1.options.max 2', 'definition_json.widgets.3.options.max 4', 'definition_json.widgets.4.options.max 5']);
  assert.deepStrictEqual(B.problems({ kind: 'rotation', definition_json: { boards: ['a', ''] } }).map(x => x.path), ['definition_json.boards.1']);
  for (const d of [null, {}, { kind: 'board' }, { kind: 'board', definition_json: 'x' }, { kind: 'rotation', definition_json: { boards: 7 } }, { kind: 'odd', definition_json: [] }]) assert.deepStrictEqual(B.problems(d), []);
});

test('U9 server: an error about a definition carries the path of its row', { skip: skipNoDb }, async () => {
  const pool = await freshDb('u9'); const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const bad = body => c.post('/api/v1/admin/boards', { uid: 'x', title: 't', enabled: true, ...body }).then(() => assert.fail('accepted'), e => { assert.strictEqual(e.status, 400); return e.fields || e.body.fields; });
    const f = await bad({ kind: 'board', definition_json: { widgets: [{ kind: 'red_list' }, { kind: 'problem_list', options: { max: 99 } }, { kind: 'odd', w: 13, title: 7 }, null] } });
    assert.deepStrictEqual(Object.keys(f).sort(), ['definition_json.widgets.1.options.max', 'definition_json.widgets.2.kind', 'definition_json.widgets.2.title', 'definition_json.widgets.2.w', 'definition_json.widgets.3']);
    assert.deepStrictEqual(Object.keys(await bad({ kind: 'board', definition_json: { widgets: [] } })), ['definition_json.widgets']);
    assert.deepStrictEqual(Object.keys(await bad({ kind: 'rotation', definition_json: { boards: ['t1-summary', 'x', 'ghost'], interval_s: 1 } })).sort(), ['definition_json.boards.1', 'definition_json.boards.2', 'definition_json.interval_s']);
    assert.deepStrictEqual(Object.keys(await bad({ kind: 'board', definition_json: { widgets: [{ kind: 'red_list' }], password: 'x' } })), ['definition_json']);
    // JSON whose objects are no text: refused like any other, not a failure of the server
    const o = { toString: 1 };
    assert.deepStrictEqual(Object.keys(await bad({ uid: o, title: o, kind: 'board', definition_json: { widgets: [{ kind: o }] } })).sort(), ['definition_json.widgets.0.kind', 'title', 'uid']);
    assert.deepStrictEqual(Object.keys(await bad({ uid: o, kind: 'rotation', definition_json: { boards: [o, 5], interval_s: 30 } })).sort(), ['definition_json.boards.0', 'definition_json.boards.1', 'uid']);
    // what looks like a secret is refused and not repeated
    for (const x of [{ password: 'mark-1' }, '{"password":"mark-1"}']) for (const b of [{ kind: 'board', definition_json: { widgets: [{ kind: x }] } }, { kind: 'rotation', definition_json: { boards: [x], interval_s: 30 } }]) {
      assert.deepStrictEqual(await bad(b), { definition_json: ['definition: a board holds no passwords, tokens or keys'] });
      const e = await c.post('/api/v1/admin/boards', { uid: 'x', title: 't', ...b }).then(() => assert.fail('accepted'), y => y);
      assert.ok(!JSON.stringify([e.message, e.body ?? null]).includes('mark-1'));
    }
    // no uid is not "itself"; a kind of several lines stays one line of the answer
    assert.match((await bad({ uid: '', kind: 'rotation', definition_json: { boards: [''], interval_s: 30 } }))['definition_json.boards.0'][0], /is not a board/);
    assert.ok(!(await bad({ kind: 'board', definition_json: { widgets: [{ kind: 'a\nb' }] } }))['definition_json.widgets.0.kind'][0].includes('\n'));
    await c.post('/api/v1/admin/boards', { uid: 'plain', kind: 'board', title: 'p', definition_json: { widgets: [{ kind: 'red_list' }] } });
    const e = await c.put('/api/v1/admin/boards/t1-summary', { kind: 'rotation', definition_json: { boards: ['plain'], interval_s: 30 } }).then(() => null, x => x);
    assert.ok(e && (e.fields || e.body.fields).kind.some(m => /must stay a board/.test(m)));
  } finally { await app.close(); await pool.close(); }
});
