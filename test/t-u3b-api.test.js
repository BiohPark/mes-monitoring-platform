'use strict';
// U3b (server side): a board goes back to an earlier version out of the trail, or to its preset — as a new version,
// under the version it was decided on; presets leave their first version in the trail; what changed in a signal and
// its rule, for the chart (values and names for the administrator only); a policy stays with its signal.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');
const { ensurePresets, BOARDS } = require('../src/server/presets');

const bad = async (p, want) => { try { await p; } catch (e) { assert.strictEqual(e.status, want, e.message); return e.body; } assert.fail(`expected ${want}`); };

test('T-PRESET: presets are in the trail from the start; revert to an earlier version and to the preset; version condition; what is not a version', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u3b_revert');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const trail = async uid => (await pool.request().input('u', sql.NVarChar(64), uid).query("SELECT id, actor, action, before_json, after_json FROM audit_log WHERE entity = 'board' AND entity_id = @u ORDER BY id")).recordset.map(r => ({ ...r, id: String(r.id), after: JSON.parse(r.after_json) }));
    const board = async uid => (await c.get('/api/v1/admin/boards')).find(b => b.uid === uid);
    const count = async () => (await pool.request().query("SELECT (SELECT COUNT(*) FROM audit_log) AS a, (SELECT SUM(version) FROM board) AS v")).recordset[0];

    // --- seeded with the first version in the trail; seeding again adds nothing
    let t = await trail('t1-summary');
    assert.deepStrictEqual(t.map(r => [r.actor, r.action, r.after.version, r.after.origin, r.after.title]), [['system', 'create', 1, 'preset', 'Summary']]);
    assert.deepStrictEqual(t[0].after.definition_json, BOARDS[0].definition);
    await ensurePresets(pool);
    assert.strictEqual((await trail('t1-summary')).length, 1);
    assert.deepStrictEqual([(await board('t1-summary')).has_preset, (await board('wall-rotate')).has_preset], [true, true]);
    // the board and its first row are written together: a seeding whose audit row cannot be written leaves no board
    await pool.request().query("DELETE FROM app_user WHERE wall_board_uid = 'wall-rotate'; DELETE FROM board WHERE uid = 'wall-rotate'; DELETE FROM audit_log WHERE entity_id = 'wall-rotate'");
    await pool.request().batch("CREATE TRIGGER tr_no_audit ON audit_log AFTER INSERT AS BEGIN SET NOCOUNT ON; IF EXISTS (SELECT 1 FROM inserted WHERE entity_id = 'wall-rotate') THROW 50001, 'no', 1; END");
    await assert.rejects(ensurePresets(pool));
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM board WHERE uid = 'wall-rotate'")).recordset[0].n, 0);
    await pool.request().batch('DROP TRIGGER tr_no_audit');
    await ensurePresets(pool);
    assert.deepStrictEqual((await trail('wall-rotate')).map(r => r.action), ['create']);

    // --- two edits, then back to the first edit
    const def1 = { columns: 12, widgets: [{ id: 'red', kind: 'red_list', w: 12 }] };
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'First edit', definition_json: def1 });
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Second edit', definition_json: { columns: 12, widgets: [{ id: 'p', kind: 'platform_status', w: 12 }] }, enabled: false });
    t = await trail('t1-summary');
    assert.deepStrictEqual([(await board('t1-summary')).version, (await board('t1-summary')).origin], [3, 'user']);
    // the version it was decided on is required, a whole number, and the current one
    for (const body of [{ to: { audit_id: t[1].id } }, { expected_version: '3', to: { audit_id: t[1].id } }, { expected_version: 0, to: { audit_id: t[1].id } }, { expected_version: 3 }, { expected_version: 3, to: { audit_id: t[1].id, preset: true } }, { expected_version: 3, to: { audit_id: 12 } }, { expected_version: 3, to: { preset: 'yes' } }]) {
      const before = await count();
      await bad(c.post('/api/v1/admin/boards/t1-summary/revert', body), 400);
      assert.deepStrictEqual(await count(), before, JSON.stringify(body));
    }
    let before = await count();
    const stale = await bad(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 2, to: { audit_id: t[1].id } }), 409);
    assert.deepStrictEqual([stale.current.version, stale.current.title, await count()], [3, 'Second edit', before]);
    const r1 = await c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 3, to: { audit_id: t[1].id } });
    assert.deepStrictEqual([r1.version, r1.title, r1.definition_json, r1.origin, r1.enabled], [4, 'First edit', def1, 'user', false], 'a new version with the old content; shown or not stays as it is');
    t = await trail('t1-summary');
    assert.deepStrictEqual([t[3].actor, t[3].action, t[3].after.reverted_to, t[3].after.version, JSON.parse(t[3].before_json).title], ['admin', 'revert', t[1].id, 4, 'Second edit']);
    // the same content again (also with its keys in another order): nothing to do, nothing written
    const reordered = await (async () => String((await pool.request().input('af', sql.NVarChar(sql.MAX), JSON.stringify({ kind: 'board', title: 'First edit', definition_json: { widgets: [{ w: 12, kind: 'red_list', id: 'red' }], columns: 12 } })).query("INSERT audit_log (actor, action, entity, entity_id, after_json) OUTPUT inserted.id VALUES ('script', 'update', 'board', 't1-summary', @af)")).recordset[0].id))();
    assert.strictEqual((await bad(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 4, to: { audit_id: reordered } }), 400)).error, 'nothing_to_revert');
    before = await count();
    assert.strictEqual((await bad(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 4, to: { audit_id: t[1].id } }), 400)).error, 'nothing_to_revert');
    assert.deepStrictEqual(await count(), before);

    // --- back to the preset: the product's content, origin preset again; then nothing to do; version 1 by its row gives the same content as a user's
    const r2 = await c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 4, to: { preset: true } });
    assert.deepStrictEqual([r2.version, r2.title, r2.definition_json, r2.origin], [5, 'Summary', BOARDS[0].definition, 'preset']);
    assert.strictEqual((await trail('t1-summary')).pop().after.reverted_to, 'preset');
    assert.strictEqual((await bad(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 5, to: { preset: true } }), 400)).error, 'nothing_to_revert');
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Third edit' });
    const r3 = await c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 6, to: { audit_id: t[0].id } });
    assert.deepStrictEqual([r3.version, r3.title, r3.origin], [7, 'Summary', 'user']);
    assert.strictEqual((await c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: 7, to: { preset: true } })).origin, 'preset', 'same content, but the preset again');
    // a widget title that merely looks like a list is text
    await c.put('/api/v1/admin/boards/t1-summary', { definition_json: { widgets: [{ id: 'r', kind: 'red_list', title: '[1, 2] line' }] } });
    await bad(c.put('/api/v1/admin/boards/t1-summary', { definition_json: { widgets: [{ id: 'r', kind: 'red_list', token: 'x' }] } }), 400);
    // a board of the site's own has no preset
    await c.post('/api/v1/admin/boards', { uid: 'own', title: 'Own', definition_json: def1 });
    assert.strictEqual((await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: 1, to: { preset: true } }), 404)).error, 'no_preset');
    assert.strictEqual((await board('own')).has_preset, false);
    await bad(c.post('/api/v1/admin/boards/nope/revert', { expected_version: 1, to: { preset: true } }), 404);

    // --- what is not a version of this board
    const ins = async (entity, id, after) => String((await pool.request().input('e', sql.NVarChar(32), entity).input('id', sql.NVarChar(64), id).input('af', sql.NVarChar(sql.MAX), after)
      .query("INSERT audit_log (actor, action, entity, entity_id, after_json) OUTPUT inserted.id VALUES ('script', 'update', @e, @id, @af)")).recordset[0].id);
    const ownV = (await board('own')).version;
    const good = JSON.stringify({ title: 'T', kind: 'board', definition_json: def1 });
    const notVersions = [
      t[1].id,                                                                 // another board's row
      await ins('target', 'own', good),                                        // another kind of thing
      await ins('board', 'own', null),                                         // nothing after
      await ins('board', 'own', 'not json'),
      await ins('board', 'own', JSON.stringify({ title: 'only a title' })),    // not whole: would mix with what the board has
      await ins('board', 'own', JSON.stringify({ title: 5, kind: 'board', definition_json: def1 })),
      await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'table', definition_json: def1 })),
      await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'board', definition_json: '{"widgets":[]}' })),
      await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'board', definition_json: { widgets: [{ kind: 'red_list', api_key: 'MARK-SECRET' }] } })),   // something secret-looking: not brought back
      await ins('board', 'own', JSON.stringify({ uid: 't1-summary', title: 'T', kind: 'board', definition_json: def1 })),   // filed here, but it says it is another board's
      await ins('board', 'own', JSON.stringify({ title: '{"password":"MARK-SECRET"}', kind: 'board', definition_json: def1 })),
      '999999999',
    ];
    before = await count();
    for (const id of notVersions) assert.strictEqual((await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: ownV, to: { audit_id: id } }), 404)).error, 'no_such_version', id);
    // whole, but today's rules refuse it: 400 with the reasons (also a widget that is not an object), nothing written
    for (const d of [{ widgets: [null] }, { widgets: [{ kind: 'nope' }] }, { widgets: [] }, { widgets: [{ kind: 'red_list', title: { not: 'text' } }] }, { widgets: 'x' }]) {
      const b = await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: ownV, to: { audit_id: await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'board', definition_json: d })) } }), 400);
      assert.ok(Array.isArray(b.errors) && b.errors.length, JSON.stringify(d));
    }
    const rot = await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'rotation', definition_json: { boards: ['gone-board'], interval_s: 30 } }));
    assert.match((await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: ownV, to: { audit_id: rot } }), 400)).errors.join(' '), /gone-board is not a board/);
    for (const boards of [{ a: 1 }, 'own', null]) assert.ok((await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: ownV, to: { audit_id: await ins('board', 'own', JSON.stringify({ title: 'T', kind: 'rotation', definition_json: { boards, interval_s: 30 } })) } }), 400)).errors.length);
    // a row of another action under this board (a note somebody filed) is not a version
    const noteId = String((await pool.request().input('af', sql.NVarChar(sql.MAX), good).query("INSERT audit_log (actor, action, entity, entity_id, after_json) OUTPUT inserted.id VALUES ('script', 'note', 'board', 'own', @af)")).recordset[0].id);
    assert.strictEqual((await bad(c.post('/api/v1/admin/boards/own/revert', { expected_version: ownV, to: { audit_id: noteId } }), 404)).error, 'no_such_version');
    // a board a rotation shows cannot come back as a rotation
    const asRot = await ins('board', 't1-summary', JSON.stringify({ title: 'T', kind: 'rotation', definition_json: { boards: ['own'], interval_s: 30 } }));
    assert.match((await bad(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: (await board('t1-summary')).version, to: { audit_id: asRot } }), 400)).errors.join(' '), /must stay a board/);
    assert.deepStrictEqual({ ...(await count()), a: 0 }, { ...before, a: 0 }, 'no board changed');
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'revert' AND entity_id = 'own'")).recordset[0].n, 0);
    // the uid in the address in another case is the same board (as the database compares)
    const up = await c.post('/api/v1/admin/boards/OWN/revert', { expected_version: ownV, to: { audit_id: await ins('board', 'own', good) } });
    assert.deepStrictEqual([up.uid, up.title, up.version], ['own', 'T', ownV + 1]);

    // --- together or not at all; one at a time
    await pool.request().batch("CREATE TRIGGER tr_no_audit ON audit_log AFTER INSERT AS BEGIN SET NOCOUNT ON; IF EXISTS (SELECT 1 FROM inserted WHERE action = 'revert') THROW 50001, 'no', 1; END");
    const v = (await board('t1-summary')).version;
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Before the failure' });
    await assert.rejects(c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: v + 1, to: { preset: true } }), e => e.status === 500);
    assert.deepStrictEqual([(await board('t1-summary')).version, (await board('t1-summary')).title], [v + 1, 'Before the failure'], 'the board is as it was');
    await pool.request().batch('DROP TRIGGER tr_no_audit');
    const two = await Promise.all([1, 2].map(() => c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: v + 1, to: { preset: true } }).then(() => 200, e => e.status)));
    assert.deepStrictEqual(two.sort(), [200, 409]);
    // a save and a revert decided on the same version: one wins, and the row is what the trail's last entry says
    const v2 = (await board('t1-summary')).version;
    const mixed = await Promise.all([c.put('/api/v1/admin/boards/t1-summary', { title: 'Saved', expected_version: v2 }).then(() => 200, e => e.status),
      c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: v2, to: { audit_id: t[1].id } }).then(() => 200, e => e.status)]);
    assert.deepStrictEqual([...mixed].sort(), [200, 409]);
    const now = await board('t1-summary'); const last = (await trail('t1-summary')).pop();
    assert.deepStrictEqual([now.version, now.title, last.action, last.after.title], [v2 + 1, mixed[0] === 200 ? 'Saved' : 'First edit', mixed[0] === 200 ? 'update' : 'revert', now.title]);

    // --- administrators only; a wall account sees what its board is now
    await c.post('/api/v1/admin/users', { login: 'op1', role: 'operator', password: 'operator-pw-1234' });
    await c.post('/api/v1/admin/users', { login: 'wall1', role: 'wall', password: 'wall-password-1234', wall_board_uid: 't1-summary' });
    const op = await client(app.base, 'op1', 'operator-pw-1234'); const wall = await client(app.base, 'wall1', 'wall-password-1234');
    await bad(op.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: now.version, to: { preset: true } }), 403);
    // (switched off since the second edit: no revert switched it on again — a wall showing it is not surprised by one)
    await bad(wall.get('/api/v1/boards/t1-summary'), 404);
    const on = await c.put('/api/v1/admin/boards/t1-summary', { enabled: true });
    await c.post('/api/v1/admin/boards/t1-summary/revert', { expected_version: on.version, to: { preset: true } });
    assert.deepStrictEqual((await wall.get('/api/v1/boards/t1-summary')).definition, BOARDS[0].definition);
    await wall.get('/api/v1/summary');
  } finally { await app.close(); await pool.close(); }
});

test('Signal changes: named fields of the signal and its rule, newest first; values and who for the administrator only; a policy does not move', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u3b_changes');
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const PW = 'reader-password-123';
    for (const [login, role] of [['view1', 'viewer'], ['op1', 'operator'], ['wall1', 'wall']]) await c.post('/api/v1/admin/users', { login, role, password: PW });
    const viewer = await client(app.base, 'view1', PW); const op = await client(app.base, 'op1', PW); const wall = await client(app.base, 'wall1', PW);
    const tg = await c.post('/api/v1/admin/targets', { name: 'chg-t' });
    const a = await c.post('/api/v1/admin/signals', { name: 'chg-a', category_id: cats.app, target_id: tg.id, metric: 'm1', unit: '%' });
    const b = await c.post('/api/v1/admin/signals', { name: 'chg-b', category_id: cats.app, target_id: tg.id, metric: 'm2' });
    const pa = await c.post('/api/v1/admin/policies', { signal_id: a.id, direction: 'high', amber_on: 80, red_on: 90 });
    const pb = await c.post('/api/v1/admin/policies', { signal_id: b.id, direction: 'high', amber_on: 1, red_on: 2 });
    await c.put(`/api/v1/admin/policies/${pa.id}`, { red_on: 85 });
    await c.put(`/api/v1/admin/signals/${a.id}`, { name: 'chg-a2', hold_reason: 'MARK-PRIVATE work on line 3' });
    await c.put(`/api/v1/admin/signals/${a.id}`, { service_group_id: null });   // a save that changes no named field
    await c.put(`/api/v1/admin/policies/${pb.id}`, { red_on: 3 });

    const adm = await c.get(`/api/v1/signals/${a.id}/changes`);
    assert.strictEqual(adm.truncated, false);
    assert.deepStrictEqual(adm.changes.map(x => [x.entity, x.action, x.actor, x.changes.map(f => f.field).join(',')]),
      [['signal', 'update', 'admin', 'name,hold_reason'], ['rag_policy', 'update', 'admin', 'red_on'], ['rag_policy', 'create', 'admin', 'direction,amber_on,red_on,inclusive,enter_n,exit_n,target_fail_state,gray_escalate_s'], ['signal', 'create', 'admin', 'name,metric,unit,category_id,target_id,required,stale_after_s,enabled']]);
    assert.deepStrictEqual(adm.changes[1].changes, [{ field: 'red_on', before: 90, after: 85 }]);
    assert.deepStrictEqual(adm.changes[0].changes[0], { field: 'name', before: 'chg-a', after: 'chg-a2' });
    // everybody else who reads signals: when and which fields — no value, nobody's name
    for (const who of [viewer, op]) {
      const got = await who.get(`/api/v1/signals/${a.id}/changes`);
      assert.deepStrictEqual(got.changes.map(x => [x.id, x.at_utc, x.entity, x.changes.map(f => f.field).join(',')]), adm.changes.map(x => [x.id, x.at_utc, x.entity, x.changes.map(f => f.field).join(',')]));
      assert.deepStrictEqual([...new Set(got.changes.flatMap(x => Object.keys(x)))].sort(), ['action', 'at_utc', 'changes', 'entity', 'id']);
      assert.deepStrictEqual([...new Set(got.changes.flatMap(x => x.changes.flatMap(f => Object.keys(f))))], ['field']);
      // (times and row numbers are digits of their own: a "85" in a millisecond is not the threshold)
      assert.ok(!/MARK-PRIVATE|chg-a2|admin|85/.test(who.raw[who.raw.length - 1].replace(/"at_utc":"[^"]*"/g, '').replace(/"id":\d+/g, '')));
    }
    await bad(wall.get(`/api/v1/signals/${a.id}/changes`), 403);
    await bad(viewer.get('/api/v1/signals/999999/changes'), 404);
    // rows somebody wrote by hand: only named fields, only plain values, cut at 200 characters; the actor is the administrator's to see
    const ins = (actor, entity, id, before, after, at) => pool.request().input('a', sql.NVarChar(64), actor).input('e', sql.NVarChar(32), entity).input('id', sql.NVarChar(64), String(id)).input('b', sql.NVarChar(sql.MAX), before).input('af', sql.NVarChar(sql.MAX), after).input('at', sql.DateTime2(3), new Date(at))
      .query("INSERT audit_log (at_utc, actor, action, entity, entity_id, before_json, after_json) VALUES (@at, @a, 'update', @e, @id, @b, @af)");
    await ins('MARK-ACTOR', 'signal', a.id, '{"name":"x","password":"MARK-PW","unit":{"nested":"MARK-OBJ"},"other":"1"}', `{"name":"${'y'.repeat(300)}","password":"MARK-PW2","unit":["MARK-ARR"],"other":"2"}`, '2026-06-01T00:00:00.000Z');
    await ins('script', 'signal', a.id, 'not json', '[1]', '2026-06-01T00:00:01.000Z');
    await ins('script', 'target', a.id, '{"name":"x"}', '{"name":"z"}', '2026-06-01T00:00:02.000Z');
    const hand = await c.get(`/api/v1/signals/${a.id}/changes?from=2026-06-01T00:00:00Z&to=2026-06-01T00:00:03Z`);
    assert.deepStrictEqual(hand.changes.map(x => [x.actor, x.changes]), [['MARK-ACTOR', [{ field: 'name', before: 'x', after: 'y'.repeat(200) }]]]);
    assert.ok(!/MARK-(PW|OBJ|ARR)/.test(c.raw[c.raw.length - 1]));
    const seen = await viewer.get(`/api/v1/signals/${a.id}/changes?from=2026-06-01T00:00:00Z&to=2026-06-01T00:00:03Z`);
    assert.ok(seen.changes.length === 1 && !/MARK|yyy/.test(viewer.raw[viewer.raw.length - 1]));
    // the range is [from, to)
    assert.strictEqual((await c.get(`/api/v1/signals/${a.id}/changes?from=2026-06-01T00:00:00.001Z&to=2026-06-01T00:00:03Z`)).changes.length, 0);
    assert.strictEqual((await c.get(`/api/v1/signals/${a.id}/changes?to=2026-06-01T00:00:00Z`)).changes.length, 0);
    // a name that begins like a list is a name; a text that is a JSON object is not a value of these fields
    await ins('script', 'signal', a.id, '{"name":"x","hold_reason":"a"}', '{"name":"[line 1] cpu","hold_reason":"{\\"token\\":\\"MARK-TOKEN\\"}"}', '2026-07-01T00:00:00.000Z');
    const named = await c.get(`/api/v1/signals/${a.id}/changes?from=2026-07-01T00:00:00Z&to=2026-07-01T00:00:01Z`);
    assert.deepStrictEqual(named.changes[0].changes, [{ field: 'name', before: 'x', after: '[line 1] cpu' }]);
    for (const q of ['from=x', 'to=2026-02-30T00:00:00Z', 'from=2026-06-02T00:00:00Z&to=2026-06-01T00:00:00Z', 'limit=5']) await bad(c.get(`/api/v1/signals/${a.id}/changes?${q}`), 400);

    // --- a policy stays with its signal: its history is that signal's
    const c2 = await c.post('/api/v1/admin/signals', { name: 'chg-c', category_id: cats.app, target_id: tg.id, metric: 'm3' });
    assert.match((await bad(c.put(`/api/v1/admin/policies/${pa.id}`, { signal_id: c2.id }), 400)).errors.join(' '), /stays with its signal/);
    for (const v of [true, [a.id], { id: a.id }, null]) await bad(c.put(`/api/v1/admin/policies/${pa.id}`, { signal_id: v }), 400);
    await c.put(`/api/v1/admin/policies/${pa.id}`, { signal_id: a.id, red_on: 86 });   // the same signal sent again is no move
    assert.strictEqual((await c.get(`/api/v1/signals/${c2.id}/changes`)).changes.filter(x => x.entity === 'rag_policy').length, 0);
  } finally { await app.close(); await pool.close(); }
});
