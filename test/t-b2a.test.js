'use strict';
// B2a meta schema: role and wall-board rules, maintenance windows, service groups, units (S-31); a switched-off source
// closes its signal's alerts, and administration saves read the row again inside their transaction and refuse a save
// over someone else's change (S-32); the audit rows the version history relies on; least privilege on the new tables.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, runtimeLogin } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const refusedBy = async (pool, q, number = 547) => { const e = await pool.request().query(q).then(() => null, x => x); assert.ok(e, `refused: ${q}`); assert.strictEqual(e.number, number, `${q}: ${e.message}`); };
const status = p => p.then(() => 200, e => e.status);

test('Schema: role and wall board, maintenance window shape (S-31)', { skip: skipNoDb }, async () => {
  const pool = await freshDb('b2a_schema');
  try {
    await pool.request().query("INSERT app_user (login, pw_hash, role) VALUES ('op1', 'x', 'operator')");
    await refusedBy(pool, "INSERT app_user (login, pw_hash, role) VALUES ('r1', 'x', 'root')");
    await pool.request().query("INSERT app_user (login, pw_hash, role, wall_board_uid) VALUES ('w1', 'x', 'wall', 'wall-rotate')");
    await refusedBy(pool, "INSERT app_user (login, pw_hash, role, wall_board_uid) VALUES ('v1', 'x', 'viewer', 't1-summary')");
    await refusedBy(pool, "INSERT app_user (login, pw_hash, role, wall_board_uid) VALUES ('w2', 'x', 'wall', 'no-such-board')");
    const mw = cols => `INSERT maintenance_window (name, created_by, ${Object.keys(cols).join(', ')}) VALUES ('m', 't', ${Object.values(cols).join(', ')})`;
    await pool.request().query(mw({ scope: "'all'", kind: "'once'", start_utc: "'2026-12-10T01:00:00'", end_utc: "'2026-12-10T02:00:00'" }));
    await pool.request().query(mw({ scope: "'target'", scope_id: 1, kind: "'weekly'", weekdays: 1, local_start: "'23:30'", duration_min: 90 }));
    for (const bad of [
      { scope: "'all'", kind: "'once'", start_utc: "'2026-12-10T01:00:00'" },                                        // no end
      { scope: "'all'", kind: "'once'", start_utc: "'2026-12-10T01:00:00'", end_utc: "'2026-12-10T01:00:00'" },        // empty
      { scope: "'all'", kind: "'once'", start_utc: "'2026-12-01T00:00:00'", end_utc: "'2026-12-09T00:00:00'" },        // 8 days
      { scope: "'all'", scope_id: 1, kind: "'once'", start_utc: "'2026-12-10T01:00:00'", end_utc: "'2026-12-10T02:00:00'" },   // all + id
      { scope: "'signal'", kind: "'once'", start_utc: "'2026-12-10T01:00:00'", end_utc: "'2026-12-10T02:00:00'" },     // signal, no id
      { scope: "'all'", kind: "'weekly'", weekdays: 1, local_start: "'24:00'", duration_min: 60 },                // 24:00
      { scope: "'all'", kind: "'weekly'", weekdays: 1, local_start: "'29:59'", duration_min: 60 },
      { scope: "'all'", kind: "'weekly'", weekdays: 0, local_start: "'01:00'", duration_min: 60 },                // no day
      { scope: "'all'", kind: "'weekly'", weekdays: 1, local_start: "'01:00'", duration_min: 1441 },
      { scope: "'all'", kind: "'weekly'", weekdays: 1, local_start: "'01:00'", duration_min: 60, start_utc: "'2026-12-10T01:00:00'" },   // mixed
      { scope: "'all'", kind: "'once'", start_utc: "'2026-12-10T01:00:00'", end_utc: "'2026-12-10T02:00:00'", duration_min: 60 },
    ]) await refusedBy(pool, mw(bad));
  } finally { await pool.close(); }
});

test('Administration: service groups, units, maintenance windows, operator and wall accounts', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('b2a_api');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const g = await c.post('/api/v1/admin/service_groups', { name: 'Line 1 MES' });
    const t = await c.post('/api/v1/admin/targets', { name: 'mes-db' });
    const s = await c.post('/api/v1/admin/signals', { name: 'latency', category_id: cats.db, target_id: t.id, metric: 'ms', unit: 'ms', service_group_id: g.id });
    const row = (await c.get('/api/v1/signals')).find(x => x.id === s.id);
    assert.deepStrictEqual([row.unit, row.service_group], ['ms', 'Line 1 MES']);
    await assert.rejects(c.post('/api/v1/admin/signals', { name: 'x', category_id: cats.db, target_id: t.id, metric: 'x', service_group_id: 999 }), e => e.status === 400 && /service_group_id/.test(e.message));
    await assert.rejects(c.post('/api/v1/admin/signals', { name: 'x', category_id: cats.db, target_id: t.id, metric: 'x', unit: 'x'.repeat(17) }), e => e.status === 400);

    const once = await c.post('/api/v1/admin/maintenance', { name: 'patch', reason: 'OS patch', scope: 'target', scope_id: t.id, kind: 'once', start_utc: '2026-12-12T15:00:00Z', end_utc: '2026-12-12T17:00:00Z' });
    assert.deepStrictEqual([once.created_by, once.tz, new Date(once.start_utc).toISOString()], ['admin', 'Asia/Seoul', '2026-12-12T15:00:00.000Z']);
    const wk = await c.post('/api/v1/admin/maintenance', { name: 'weekly backup', reason: 'planned work', scope: 'service_group', scope_id: g.id, kind: 'weekly', weekdays: 64, local_start: '02:00', duration_min: 90, tz: 'Asia/Seoul' });
    // switching kind clears the other kind's fields instead of failing the CHECK
    const sw = await c.put(`/api/v1/admin/maintenance/${wk.id}`, { kind: 'once', start_utc: '2026-12-13T00:00:00Z', end_utc: '2026-12-13T01:00:00Z' });
    assert.deepStrictEqual([sw.weekdays, sw.local_start, sw.duration_min], [null, null, null]);
    for (const [body, re] of [
      [{ kind: 'weekly', weekdays: 1, local_start: '25:00', duration_min: 10 }, /local_start/],
      [{ kind: 'weekly', weekdays: 1, local_start: '01:00', duration_min: 10, tz: 'Mars/Base' }, /tz/],
      [{ kind: 'once', start_utc: '2026-12-01T00:00:00Z', end_utc: '2026-12-09T00:00:00Z' }, /7 days/],
      [{ kind: 'once', start_utc: '2026-12-01T02:00:00Z', end_utc: '2026-12-01T01:00:00Z' }, /after/],
      [{ kind: 'once', scope: 'signal', scope_id: 99999, start_utc: '2026-12-01T00:00:00Z', end_utc: '2026-12-01T01:00:00Z' }, /no such signal/],
      [{ kind: 'sometimes' }, /kind/],
      [{ kind: 'once', start_utc: '2026-12-10T01:00:00.100Z', end_utc: '2026-12-10T01:00:00.900Z' }, /after/],   // the same second once stored
      [{ kind: 'once', scope: 'target', scope_id: 9999999999, start_utc: '2026-12-01T00:00:00Z', end_utc: '2026-12-01T01:00:00Z' }, /no such target/],
      [{ kind: 'once', scope: 'target', scope_id: true, start_utc: '2026-12-01T00:00:00Z', end_utc: '2026-12-01T01:00:00Z' }, /no such target/],
    ]) await assert.rejects(c.post('/api/v1/admin/maintenance', { name: 'bad', reason: 'planned work', scope: 'all', ...body }), e => e.status === 400 && re.test(e.message), JSON.stringify(body));

    // operator: reads like a viewer for now (acknowledging comes with U2a); administration is refused
    await c.post('/api/v1/admin/users', { login: 'op1', role: 'operator', password: 'operator-pass-123' });
    const op = await client(app.base, 'op1', 'operator-pass-123');
    assert.strictEqual(await status(op.get('/api/v1/summary')), 200);
    assert.strictEqual(await status(op.get('/api/v1/admin/users')), 403);
    // a wall account may carry its board; any other role cannot, and leaving the wall role clears it
    const w = await c.post('/api/v1/admin/users', { login: 'w1', role: 'wall', password: 'wall-password-123', wall_board_uid: 'wall-rotate' });
    assert.strictEqual(w.wall_board_uid, 'wall-rotate');
    await assert.rejects(c.post('/api/v1/admin/users', { login: 'w2', role: 'wall', password: 'wall-password-123', wall_board_uid: 'nope' }), e => e.status === 400 && /wall_board_uid/.test(e.message));
    const v = await c.put(`/api/v1/admin/users/${w.id}`, { role: 'viewer', password: 'viewer-password-9' });   // (leaving the wall role takes a new password, B5a)
    assert.strictEqual(v.wall_board_uid, null);
    const v2 = await c.post('/api/v1/admin/users', { login: 'v2', role: 'viewer', password: 'viewer-pass-1234', wall_board_uid: 'wall-rotate' });
    assert.strictEqual(v2.wall_board_uid, null, 'ignored for a non-wall role');
  } finally { await app.close(); await pool.close(); }
});

test('S-32: a switched-off source closes its alerts; saves refuse to overwrite and never lose a field', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('b2a_s32');
  const app = await startApp(pool);
  const f = createFakeTarget(); f.setMode('down500'); const port = await f.listen();
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 's32-http', interval_s: 3600, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const t = await c.post('/api/v1/admin/targets', { name: 's32-t' });
    const s = await c.post('/api/v1/admin/signals', { name: 's32', category_id: cats.app, target_id: t.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    await app.engine.runCycle({ force: true });
    const open = (await c.get('/api/v1/alerts')).find(a => a.signal_id === s.id && a.status === 'open');
    assert.ok(open, 'the failing target opened an alert');
    await c.put(`/api/v1/admin/sources/${src.id}`, { enabled: false });
    await app.engine.runCycle({ force: true });
    const closed = (await pool.request().input('i', sql.BigInt, open.id).query('SELECT status, resolved_reason FROM alert WHERE id = @i')).recordset[0];
    assert.deepStrictEqual(closed, { status: 'resolved', resolved_reason: 'source_disabled' });
    assert.ok(!(await c.get('/api/v1/signals')).some(x => x.id === s.id), 'not listed while its source is off');
    assert.strictEqual((await app.engine.runCycle({ force: true })).save_failed, 0);
    // back on: listed again, collected again, and red again opens a new alert
    await c.put(`/api/v1/admin/sources/${src.id}`, { enabled: true });
    await app.engine.runCycle();   // not forced: a source switched back on is collected at once, not an hour after its last run
    assert.ok((await c.get('/api/v1/signals')).some(x => x.id === s.id && x.state === 'red'));
    assert.ok((await c.get('/api/v1/alerts')).some(a => a.signal_id === s.id && a.status === 'open' && a.id !== open.id));

    // optimistic check: the copy the editor read must still be current
    const cur = (await c.get('/api/v1/admin/targets')).find(x => x.id === t.id);
    const ok = await c.put(`/api/v1/admin/targets/${t.id}`, { name: 's32-t2', expected_updated_utc: cur.updated_utc });
    const late = await c.put(`/api/v1/admin/targets/${t.id}`, { name: 's32-t3', expected_updated_utc: cur.updated_utc }).then(() => null, e => e);
    assert.strictEqual(late && late.status, 409);
    assert.deepStrictEqual([late.body.error, late.body.current.name], ['conflict', 's32-t2'], 'refused, with the current row');
    assert.strictEqual(ok.name, 's32-t2');
    // versions: two editors read the same board (or policy); the first save wins, the second is refused
    const bd = (await c.get('/api/v1/admin/boards')).find(b => b.uid === 't1-summary');
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'first', expected_version: bd.version });
    await assert.rejects(c.put('/api/v1/admin/boards/t1-summary', { title: 'second', expected_version: bd.version }), e => e.status === 409 && e.body.current.title === 'first');
    const pol = (await c.get('/api/v1/admin/policies')).find(x => x.signal_id === s.id);
    await c.put(`/api/v1/admin/policies/${pol.id}`, { red_on: 1, expected_version: pol.version });
    await assert.rejects(c.put(`/api/v1/admin/policies/${pol.id}`, { red_on: 2, expected_version: pol.version }), e => e.status === 409);
    // a rename onto an existing name is a clear refusal, not a server error
    await c.post('/api/v1/admin/targets', { name: 'taken' });
    await assert.rejects(c.put(`/api/v1/admin/targets/${t.id}`, { name: 'taken' }), e => e.status === 400 && /already exists/.test(e.message));
    // without the check, two saves at once of different fields both land (each reads the row again under a lock)
    await Promise.all([
      c.put(`/api/v1/admin/targets/${t.id}`, { name: 'both' }),
      c.put(`/api/v1/admin/targets/${t.id}`, { kind: 'database' }),
    ]);
    const both = (await pool.request().input('i', sql.Int, t.id).query('SELECT name, kind FROM target WHERE id = @i')).recordset[0];
    assert.deepStrictEqual(both, { name: 'both', kind: 'database' });
    // two administrators changing two different users at once: no deadlock (the user lock comes first)
    const u1 = await c.post('/api/v1/admin/users', { login: 'u1', role: 'viewer', password: 'viewer-pass-1234' });
    const u2 = await c.post('/api/v1/admin/users', { login: 'u2', role: 'viewer', password: 'viewer-pass-1234' });
    const r = await Promise.all([1, 2, 3].flatMap(i => [c.put(`/api/v1/admin/users/${u1.id}`, { disabled: i % 2 === 1 }), c.put(`/api/v1/admin/users/${u2.id}`, { role: i % 2 ? 'operator' : 'viewer' })]).map(p => p.then(() => 'ok', e => e.status)));
    assert.deepStrictEqual(r, ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);

    // the audit rows are the version history (U1b thresholds, U3b boards): their shape is a contract
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Summary 2' });
    const a = (await pool.request().query("SELECT TOP (1) before_json, after_json FROM audit_log WHERE entity = 'board' AND entity_id = 't1-summary' ORDER BY id DESC")).recordset[0];
    const after = JSON.parse(a.after_json); const before = JSON.parse(a.before_json);
    assert.deepStrictEqual(Object.keys(after).sort(), ['definition_json', 'enabled', 'kind', 'origin', 'title', 'uid', 'updated_by', 'updated_utc', 'version']);
    assert.ok(Array.isArray(after.definition_json.widgets), 'the definition is stored whole, as JSON');
    assert.deepStrictEqual([before.version + 1, after.version, after.title], [after.version, before.version + 1, 'Summary 2']);
    const polA = (await pool.request().query("SELECT TOP (1) after_json FROM audit_log WHERE entity = 'rag_policy' ORDER BY id DESC")).recordset[0];
    assert.deepStrictEqual(Object.keys(JSON.parse(polA.after_json)).sort(), ['amber_on', 'direction', 'enter_n', 'exit_n', 'gray_escalate_s', 'id', 'inclusive', 'red_on', 'signal_id', 'target_fail_state', 'updated_utc', 'version']);
    assert.ok(!JSON.parse((await pool.request().query("SELECT TOP (1) after_json FROM audit_log WHERE entity = 'app_user' ORDER BY id DESC")).recordset[0].after_json).pw_hash, 'no password hash in the audit');
  } finally { await app.close(); await pool.close(); await f.close(); }
});

test('Least privilege on the new tables: insert and update, never delete', { skip: skipNoDb }, async () => {
  const sa = await freshDb('b2a_rt');
  const rt = await runtimeLogin('b2a_rt', 'mmp_t_b2a_rt');
  const pool = await rt.pool();
  try {
    await pool.request().query("INSERT service_group (name) VALUES ('g'); UPDATE service_group SET enabled = 0");
    await pool.request().query("INSERT maintenance_window (name, scope, kind, start_utc, end_utc, created_by) VALUES ('m', 'all', 'once', '2026-12-10T01:00:00', '2026-12-10T02:00:00', 't'); UPDATE maintenance_window SET enabled = 0");
    for (const tb of ['service_group', 'maintenance_window']) await refusedBy(pool, `DELETE FROM ${tb}`, 229);
  } finally { await pool.close(); await sa.close(); }
});

test('Review fixes: wall boards, rotations, saves that move forward, settings, readable tables, once windows in UTC', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('b2a_r3');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    // a wall account reads only its own board (and the boards its rotation shows)
    const w9 = await c.post('/api/v1/admin/users', { login: 'w9', role: 'wall', wall_board_uid: 'T1-SUMMARY', password: 'wall-pass-12345' });
    assert.strictEqual(w9.wall_board_uid, 't1-summary', 'stored as the board has it');
    const login = await (await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'w9', password: 'wall-pass-12345' }) })).json();
    assert.strictEqual(login.wall_board_uid, 't1-summary', 'the login answer names the board, so the screen goes there first');
    const w = await client(app.base, 'w9', 'wall-pass-12345');
    assert.strictEqual((await w.get('/api/v1/me')).wall_board_uid, 't1-summary', 'the screen lands on the assigned board');
    assert.deepStrictEqual((await w.get('/api/v1/boards')).map(b => b.uid), ['t1-summary']);
    assert.strictEqual(await status(w.get('/api/v1/boards/t1-summary')), 200);
    const other = await c.post('/api/v1/admin/boards', { uid: 'other-b', kind: 'board', title: 'o', definition_json: { widgets: [{ kind: 'signal_table' }] } });
    assert.strictEqual(await status(w.get(`/api/v1/boards/${other.uid}`)), 403);
    // rotations: not itself; a board a rotation shows stays a board
    await c.post('/api/v1/admin/boards', { uid: 'rot-x', kind: 'rotation', title: 'r', definition_json: { boards: ['t1-summary'], interval_s: 30 } });
    await assert.rejects(c.put('/api/v1/admin/boards/t1-summary', { kind: 'rotation', definition_json: { boards: [other.uid], interval_s: 30 } }), e => e.status === 400 && /rot-x shows this board/.test(e.message));
    await assert.rejects(c.put(`/api/v1/admin/boards/${other.uid}`, { kind: 'rotation', definition_json: { boards: [other.uid], interval_s: 30 } }), e => e.status === 400 && /cannot show itself/.test(e.message));
    // a save always moves updated_utc forward (a row last changed "later" than now, or in the same millisecond)
    const t = await c.post('/api/v1/admin/targets', { name: 'fwd' });
    await pool.request().query(`UPDATE target SET updated_utc = DATEADD(minute, 5, SYSUTCDATETIME()) WHERE id = ${t.id}`);
    const was = (await c.get('/api/v1/admin/targets')).find(x => x.id === t.id).updated_utc;
    const now2 = await c.put(`/api/v1/admin/targets/${t.id}`, { name: 'fwd2', expected_updated_utc: was });
    assert.ok(new Date(now2.updated_utc) > new Date(was), 'later than the value the editor read');
    // settings: the value replaced is read in the save; a stale editor is refused
    await c.put('/api/v1/admin/settings/cycle_s', { value: '11' });
    await assert.rejects(c.put('/api/v1/admin/settings/cycle_s', { value: '12', expected_value: '10' }), e => e.status === 409 && e.body.current.value === '11');
    const aud = (await pool.request().query("SELECT TOP (1) before_json FROM audit_log WHERE entity = 'setting' AND entity_id = 'cycle_s' ORDER BY id DESC")).recordset[0];
    assert.deepStrictEqual(JSON.parse(aud.before_json), { value: '10' });
    // a one-time window given without an offset is UTC, whatever the server's zone
    const mw = await c.post('/api/v1/admin/maintenance', { name: 'utc', reason: 'planned work', scope: 'all', kind: 'once', start_utc: '2026-12-20T01:00:00', end_utc: '2026-12-20T02:00:00' });
    assert.strictEqual(new Date(mw.start_utc).toISOString(), '2026-12-20T01:00:00.000Z');
  } finally { await app.close(); await pool.close(); }
});

test('A table the runtime cannot read is a missing grant, not a 500 later', { skip: skipNoDb }, async () => {
  const sa = await freshDb('b2a_sel');
  const rt = await runtimeLogin('b2a_sel', 'mmp_t_b2a_sel');
  const pool = await rt.pool();
  try {
    const { runtimeObjectAccess } = require('../src/server/db');
    assert.deepStrictEqual((await runtimeObjectAccess(pool)).missing, []);
    await sa.request().query('DENY SELECT ON dbo.service_group TO mmp_runtime');
    assert.ok((await runtimeObjectAccess(pool)).missing.includes('service_group:SELECT'));
  } finally { await sa.request().query('REVOKE SELECT ON dbo.service_group TO mmp_runtime').catch(() => {}); await pool.close(); await sa.close(); }
});
