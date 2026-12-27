'use strict';
// B5c: an acknowledgement that ends, and what a shift does with an alert (take, give back, note), each with its row
// in the trail; the alert's own history.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, sleep } = require('./helpers');

const near = (iso, hours, tol = 60) => Math.abs(new Date(iso).getTime() - (Date.now() + hours * 3600e3)) < tol * 1000;

test('Ack: ends after the setting (or what the request says), the engine reopens it and says so in the trail; unack; take, release, note; history', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('ack');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'ack-t' });
    const PW = 'shift-password-123';
    for (const [login, role] of [['op1', 'operator'], ['op2', 'operator'], ['view1', 'viewer'], ['wall1', 'wall']]) await c.post('/api/v1/admin/users', { login, role, password: PW });
    const op1 = await client(app.base, 'op1', PW); const op2 = await client(app.base, 'op2', PW); const viewer = await client(app.base, 'view1', PW); const wall = await client(app.base, 'wall1', PW);
    let n = 0;
    // an open alert of a signal of its own, under that signal's real key (the engine closes an alert whose key is not its signal's)
    const open = async () => {
      const s = await c.post('/api/v1/admin/signals', { name: `ack-s${++n}`, category_id: cats.app, target_id: tg.id, metric: `m${n}` });
      return (await pool.request().input('s', sql.Int, s.id).input('k', sql.NVarChar(200), `${s.id}:${tg.id}:m${n}`).query("INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', SYSUTCDATETIME())")).recordset[0].id;
    };
    const row = async id => (await pool.request().input('id', sql.BigInt, id).query('SELECT * FROM alert WHERE id = @id')).recordset[0];
    const st = p => p.then(() => 200, e => e.status);
    const trail = async id => (await pool.request().input('id', sql.NVarChar(64), String(id)).query("SELECT actor, action, before_json, after_json FROM audit_log WHERE entity = 'alert' AND entity_id = @id ORDER BY id")).recordset;

    // --- acknowledge: the setting's 8 hours; what the request says; 0 = no end; bad values
    const a = await open();
    const r1 = await op1.post(`/api/v1/alerts/${a}/ack`, {});
    assert.ok(near(r1.expires_utc, 8), `ends in 8 h: ${r1.expires_utc}`);
    let x = await row(a);
    assert.deepStrictEqual([x.status, x.ack_by, near(x.ack_expires_utc, 8), near(x.ack_utc, 0)], ['ack', 'op1', true, true]);
    assert.strictEqual(await st(op2.post(`/api/v1/alerts/${a}/ack`, {})), 409, 'already acknowledged');
    const b = await open();
    assert.ok(near((await op1.post(`/api/v1/alerts/${b}/ack`, { expires_in_h: 2, note: '  pump 3 is being replaced  ' })).expires_utc, 2));
    // an operator may make it shorter than the site's 8 hours, not longer and not endless; an administrator may
    for (const h of [0, 9, 168]) { const id = await open(); assert.strictEqual(await st(op1.post(`/api/v1/alerts/${id}/ack`, { expires_in_h: h })), 400, `operator ${h}`); }
    assert.ok(near((await c.post(`/api/v1/alerts/${await open()}/ack`, { expires_in_h: 48 })).expires_utc, 48));
    assert.strictEqual((await row(b)).note_count, 1, 'the note that came with it counts');
    const never = await open();
    assert.strictEqual((await c.post(`/api/v1/alerts/${never}/ack`, { expires_in_h: 0 })).expires_utc, null);
    for (const bad of [{ expires_in_h: 169 }, { expires_in_h: -1 }, { expires_in_h: 1.5 }, { expires_in_h: '8' }, { note: '' }, { note: 'x'.repeat(2001) }, { note: 5 }]) {
      const id = await open();
      assert.strictEqual(await st(op1.post(`/api/v1/alerts/${id}/ack`, bad)), 400, JSON.stringify(bad));
      assert.strictEqual((await row(id)).status, 'open');
    }
    // the setting: 0..168, a whole number; 0 = acknowledgements do not end; a value the database got by hand falls back to 8
    await assert.rejects(c.put('/api/v1/admin/settings/ack_expire_h', { value: '169' }), e => e.status === 400);
    await assert.rejects(c.put('/api/v1/admin/settings/ack_expire_h', { value: 'soon' }), e => e.status === 400);
    await c.put('/api/v1/admin/settings/ack_expire_h', { value: '24' });
    assert.ok(near((await op1.post(`/api/v1/alerts/${await open()}/ack`, {})).expires_utc, 24));
    await c.put('/api/v1/admin/settings/ack_expire_h', { value: '0' });
    assert.strictEqual((await op1.post(`/api/v1/alerts/${await open()}/ack`, {})).expires_utc, null);
    await pool.request().query("UPDATE setting SET value = 'broken' WHERE [key] = 'ack_expire_h'");
    assert.ok(near((await op1.post(`/api/v1/alerts/${await open()}/ack`, {})).expires_utc, 8));

    // --- the end comes (the database clock): the engine's cycle reopens it — not a moment before
    await pool.request().input('id', sql.BigInt, a).query('UPDATE alert SET ack_expires_utc = DATEADD(second, 30, SYSUTCDATETIME()) WHERE id = @id');
    await app.engine.runCycle();
    assert.strictEqual((await row(a)).status, 'ack', 'thirty seconds to go');
    await pool.request().input('id', sql.BigInt, a).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id');
    await app.engine.runCycle();
    x = await row(a);
    assert.deepStrictEqual([x.status, x.ack_by, x.ack_utc, x.ack_expires_utc], ['open', null, null, null], 'unacknowledged again');
    assert.deepStrictEqual([(await row(b)).status, (await row(never)).status], ['ack', 'ack'], 'the others are not touched (one has two hours, one has no end)');
    let t = await trail(a);
    assert.deepStrictEqual(t.map(e => [e.actor, e.action]), [['op1', 'ack'], ['system', 'ack_expired']]);
    assert.strictEqual(JSON.parse(t[1].before_json).ack_by, 'op1');
    assert.ok(app.logLines.some(l => /"event":"ack_expired","count":1/.test(l)));
    await app.engine.runCycle();
    assert.strictEqual((await trail(a)).length, 2, 'once');
    // it can be acknowledged again, and end again
    await op2.post(`/api/v1/alerts/${a}/ack`, { expires_in_h: 1 });
    await pool.request().input('id', sql.BigInt, a).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id');
    await app.engine.runCycle();
    assert.deepStrictEqual((await trail(a)).map(e => e.action), ['ack', 'ack_expired', 'ack', 'ack_expired']);
    // while its signal is held (maintenance), an acknowledgement does not end; it does at the first cycle after
    const held = await open();
    await op1.post(`/api/v1/alerts/${held}/ack`, { expires_in_h: 1 });
    const heldSig = (await row(held)).signal_id;
    await pool.request().input('id', sql.BigInt, held).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id');
    await c.put(`/api/v1/admin/signals/${heldSig}`, { hold_reason: 'planned work' });
    await app.engine.runCycle();
    assert.strictEqual((await row(held)).status, 'ack', 'held: left acknowledged');
    await c.put(`/api/v1/admin/signals/${heldSig}`, { hold_reason: null });
    await app.engine.runCycle();
    assert.deepStrictEqual([(await row(held)).status, (await trail(held)).map(e => e.action)], ['open', ['ack', 'ack_expired']], 'the first cycle after the hold ends it');
    // an alert that closed before its end is left alone
    const closed = await open();
    await op1.post(`/api/v1/alerts/${closed}/ack`, { expires_in_h: 1 });
    await pool.request().input('id', sql.BigInt, closed).query("UPDATE alert SET status = 'resolved', resolved_utc = SYSUTCDATETIME(), ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id");
    await app.engine.runCycle();
    assert.strictEqual((await row(closed)).status, 'resolved');
    assert.ok(!(await trail(closed)).some(e => e.action === 'ack_expired'));

    // --- unack: by a person, only what is acknowledged
    const ackAt = async id => new Date((await row(id)).ack_utc).toISOString();
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${a}/unack`, { ack_utc: '2026-01-01T00:00:00.000Z' })), 409, 'it is open');
    for (const bad of [{}, { ack_utc: 5 }, { ack_utc: 'yesterday' }]) assert.strictEqual(await st(op2.post(`/api/v1/alerts/${b}/unack`, bad)), 400, 'which acknowledgement');
    // an acknowledgement other than the one the person saw (it ended and somebody acknowledged again meanwhile) stays
    const stale = await op2.post(`/api/v1/alerts/${b}/unack`, { ack_utc: new Date(Date.parse(await ackAt(b)) - 1000).toISOString() }).then(() => null, e => e);
    assert.deepStrictEqual([stale.status, stale.body.status, stale.body.ack_by], [409, 'ack', 'op1'], 'the answer says how it is');
    assert.strictEqual((await row(b)).status, 'ack');
    await op2.post(`/api/v1/alerts/${b}/unack`, { ack_utc: await ackAt(b) });
    x = await row(b);
    assert.deepStrictEqual([x.status, x.ack_by, x.ack_expires_utc], ['open', null, null]);
    assert.strictEqual(JSON.parse((await trail(b)).pop().before_json).ack_by, 'op1');

    // --- take and give back: nobody's or one's own; another operator's stays; an administrator may take over
    await op1.post(`/api/v1/alerts/${a}/take`, {});
    await op1.post(`/api/v1/alerts/${a}/take`, {});   // again: still theirs
    assert.strictEqual((await row(a)).assignee, 'op1');
    const no = await op2.post(`/api/v1/alerts/${a}/take`, {}).then(() => null, e => e);
    assert.deepStrictEqual([no.status, no.body.assignee], [409, 'op1'], 'the answer says who has it');
    assert.strictEqual(await st(op2.post(`/api/v1/alerts/${a}/release`, {})), 409, 'not theirs to give back');
    assert.strictEqual((await row(a)).assignee, 'op1');
    // an administrator takes over from the one they saw holding it — not from whoever has it by now
    assert.strictEqual(await st(c.post(`/api/v1/alerts/${a}/take`, {})), 409, 'without saying from whom');
    assert.strictEqual(await st(c.post(`/api/v1/alerts/${a}/take`, { from: 'op2' })), 409, 'from somebody who does not have it');
    assert.strictEqual(await st(c.post(`/api/v1/alerts/${a}/take`, { from: 5 })), 400);
    assert.strictEqual(await st(op2.post(`/api/v1/alerts/${a}/take`, { from: 'op1' })), 409, 'an operator takes from nobody');
    assert.strictEqual((await row(a)).assignee, 'op1');
    await c.post(`/api/v1/alerts/${a}/take`, { from: 'op1' });
    assert.strictEqual((await row(a)).assignee, 'admin', 'an administrator takes over');
    // naming a holder is a condition: it is not that one any more (it is the administrator's own now) — nothing happens
    assert.deepStrictEqual([await st(c.post(`/api/v1/alerts/${a}/release`, { from: 'op1' })), await st(c.post(`/api/v1/alerts/${a}/take`, { from: 'op1' })), (await row(a)).assignee], [409, 409, 'admin']);
    await c.post(`/api/v1/alerts/${a}/release`, {});
    assert.strictEqual((await row(a)).assignee, null);
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${a}/release`, {})), 409, 'nobody has it');
    assert.deepStrictEqual([await st(c.post(`/api/v1/alerts/${a}/take`, { from: 'op1' })), (await row(a)).assignee], [409, null], 'given back meanwhile: not taken "from" somebody who no longer has it');
    await op2.post(`/api/v1/alerts/${a}/take`, {});
    assert.strictEqual(await st(c.post(`/api/v1/alerts/${a}/release`, {})), 409, 'without saying for whom');
    assert.strictEqual(await st(c.post(`/api/v1/alerts/${a}/release`, { from: 'op1' })), 409);
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${a}/release`, { from: 'op2' })), 409, 'an operator gives back only their own');
    await c.post(`/api/v1/alerts/${a}/release`, { from: 'op2' });   // an administrator gives back for someone
    assert.deepStrictEqual([await st(op1.post(`/api/v1/alerts/${closed}/take`, {})), await st(op1.post(`/api/v1/alerts/${closed}/release`, {}))], [409, 409], 'a closed alert is nobody\'s');

    // --- note: 1..400 characters, any alert (also a closed one), counted
    await op1.post(`/api/v1/alerts/${closed}/note`, { text: 'bearing replaced, 14:20' });
    await viewer.get('/api/v1/alerts');   // (readers see the count in the list)
    assert.strictEqual((await row(closed)).note_count, 1);
    for (const bad of [{}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) }, { text: ['a'] }]) assert.strictEqual(await st(op1.post(`/api/v1/alerts/${closed}/note`, bad)), 400);
    assert.strictEqual((await row(closed)).note_count, 1);

    // --- nothing for an alert that is not there; nothing for a viewer or a wall account
    for (const act of ['ack', 'unack', 'take', 'release']) assert.strictEqual(await st(op1.post(`/api/v1/alerts/999999/${act}`, {})), 404, act);
    assert.strictEqual(await st(op1.post('/api/v1/alerts/999999/note', { text: 'x' })), 404);
    for (const who of [viewer, wall]) for (const act of ['ack', 'unack', 'take', 'release', 'note']) assert.strictEqual(await st(who.post(`/api/v1/alerts/${a}/${act}`, { text: 'x' })), 403, act);
    assert.strictEqual(await st(wall.get(`/api/v1/alerts/${a}/events`)), 403);

    // --- the alert's history: newest first, the named fields only, paged
    const ev = await viewer.get(`/api/v1/alerts/${b}/events`);
    assert.deepStrictEqual(ev.map(e => [e.actor, e.action]), [['op2', 'unack'], ['op1', 'ack']]);
    assert.deepStrictEqual([ev[1].text, near(ev[1].expires_utc, 2), Object.keys(ev[1]).sort()], ['pump 3 is being replaced', true, ['action', 'actor', 'at_utc', 'expires_utc', 'id', 'text']]);
    const eva = await viewer.get(`/api/v1/alerts/${a}/events`);
    assert.deepStrictEqual(eva.filter(e => /take|release/.test(e.action)).map(e => [e.actor, e.action, e.assignee, e.was]),
      [['admin', 'release', null, 'op2'], ['op2', 'take', 'op2', null], ['admin', 'release', null, 'admin'], ['admin', 'take', 'admin', 'op1'], ['op1', 'take', 'op1', 'op1'], ['op1', 'take', 'op1', null]]);
    assert.strictEqual(eva.find(e => e.action === 'ack_expired').ack_by, 'op2');
    const page = await fetch(`${app.base}/api/v1/alerts/${a}/events?limit=2`, { headers: { cookie: (await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'view1', password: PW }) })).headers.get('set-cookie').split(';')[0] } });
    assert.deepStrictEqual([(await page.json()).length, page.headers.get('x-has-more')], [2, 'true']);
    assert.strictEqual(await st(viewer.get('/api/v1/alerts/999999/events')), 404);
    // a row somebody wrote by hand with other things in it: none of that comes out
    await pool.request().input('id', sql.NVarChar(64), String(b)).query(`INSERT audit_log (actor, action, entity, entity_id, after_json) VALUES ('x', 'note', 'alert', @id, '{"text":{"nested":"object"},"password":"p","other":"o"}')`);
    assert.deepStrictEqual(Object.keys((await viewer.get(`/api/v1/alerts/${b}/events`))[0]).sort(), ['action', 'actor', 'at_utc', 'id']);

    // --- the list carries what the console needs
    const listed = (await viewer.get('/api/v1/alerts')).find(r => String(r.id) === String(never));
    assert.deepStrictEqual([listed.status, listed.ack_by, listed.ack_expires_utc, listed.assignee, listed.note_count], ['ack', 'admin', null, null, 0]);
  } finally { await app.close(); await pool.close(); }
});

test('Ack: against a close in the same instant — it ends closed; a closed alert is never "expired"; a superseded engine reopens nothing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('ack_race');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'race-t' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'race-s', category_id: cats.app, target_id: tg.id, metric: 'm1' });
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push((await pool.request().input('s', sql.Int, sig.id).input('k', sql.NVarChar(200), `r${i}`).query("INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', SYSUTCDATETIME())")).recordset[0].id);
    const close = id => pool.request().input('id', sql.BigInt, id).query("UPDATE alert SET status = 'resolved', resolved_utc = SYSUTCDATETIME(), resolved_reason = 'recovered' WHERE id = @id AND status <> 'resolved'");
    const out = await Promise.all(ids.flatMap(id => [c.post(`/api/v1/alerts/${id}/ack`, {}).then(() => 200, e => e.status), close(id).then(() => 'closed')]));
    assert.ok(out.every(x => x === 200 || x === 409 || x === 'closed'), out.join(' '));
    const rows = (await pool.request().query('SELECT status, ack_by, resolved_utc FROM alert')).recordset;
    assert.ok(rows.every(r => r.status === 'resolved' && r.resolved_utc), 'every one ended closed');
    // an acknowledgement taken while it was open stays in the row as history; the engine does not "expire" a closed alert
    await pool.request().query("UPDATE alert SET ack_by = 'admin', ack_utc = SYSUTCDATETIME(), ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME())");   // every one as if acknowledged before it closed
    await app.engine.runCycle();
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ack_expired'")).recordset[0].n, 0);

    // another engine takes the database in the middle of a cycle — after this one's last write before the expiry (its
    // own signal's state): the expiry is not made (its transaction is fenced like every write of the engine)
    const live = (await pool.request().input('s', sql.Int, sig.id).input('k', sql.NVarChar(200), `${sig.id}:${tg.id}:m1`).query("INSERT alert (dedup_key, signal_id, status, opened_utc, ack_utc, ack_by, ack_expires_utc) OUTPUT inserted.id VALUES (@k, @s, 'ack', SYSUTCDATETIME(), SYSUTCDATETIME(), 'admin', DATEADD(second, -1, SYSUTCDATETIME()))")).recordset[0].id;
    const status = async () => (await pool.request().input('id', sql.BigInt, live).query('SELECT status FROM alert WHERE id = @id')).recordset[0].status;
    const count = async what => (await pool.request().query(`SELECT COUNT(*) AS n FROM ${what}`)).recordset[0].n;
    // (first: this engine, owning the database, does reopen such an alert)
    await app.engine.runCycle();
    assert.deepStrictEqual([await status(), await count("audit_log WHERE action = 'ack_expired'")], ['open', 1]);
    await pool.request().input('id', sql.BigInt, live).query("UPDATE alert SET status = 'ack', ack_by = 'admin', ack_utc = SYSUTCDATETIME(), ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id");
    await pool.request().batch(`CREATE TRIGGER tr_test_takeover ON signal_state AFTER INSERT, UPDATE AS BEGIN SET NOCOUNT ON;
      IF EXISTS (SELECT 1 FROM inserted WHERE signal_id = ${Number(app.engine.selfSignalId)}) UPDATE setting SET value = CAST(CAST(value AS int) + 1 AS nvarchar(20)) WHERE [key] = 'engine_generation'; END`);
    const beats = await count('heartbeat');
    const err = await app.engine.runCycle().then(() => null, e => e);
    await sleep(100);
    assert.deepStrictEqual([err && err.code, app.engine.superseded, await count('heartbeat') - beats], ['ESUPERSEDED', true, 1], 'the cycle got as far as the expiry (its heartbeat is written) and stopped there');
    assert.deepStrictEqual([await status(), await count("audit_log WHERE action = 'ack_expired'")], ['ack', 1], 'left for the engine that owns the database');
  } finally { await app.close(); await pool.close(); }
});

test('Ack: the role is read again and held while an action waits; a renamed account keeps what it took; nothing is announced later of an alert that was acknowledged', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('ack_who');
  let app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'who-t' });
    const PW = 'shift-password-123';
    const users = {};
    for (const [login, role] of [['adm2', 'admin'], ['op1', 'operator']]) users[login] = await c.post('/api/v1/admin/users', { login, role, password: PW });
    const adm2 = await client(app.base, 'adm2', PW); const op1 = await client(app.base, 'op1', PW);
    let n = 0;
    const open = async () => {
      const s = await c.post('/api/v1/admin/signals', { name: `who-s${++n}`, category_id: cats.app, target_id: tg.id, metric: `m${n}` });
      return (await pool.request().input('s', sql.Int, s.id).input('k', sql.NVarChar(200), `${s.id}:${tg.id}:m${n}`).query("INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', SYSUTCDATETIME())")).recordset[0].id;
    };
    const row = async id => (await pool.request().input('id', sql.BigInt, id).query('SELECT * FROM alert WHERE id = @id')).recordset[0];
    const st = p => p.then(() => 200, e => e.status);

    // --- an administrator's takeover waits for the alert's row; a demotion made meanwhile waits for it in turn (the
    // action is decided on the role it read, and that reading holds to its end) — after it, the account can do nothing
    const a = await open();
    await op1.post(`/api/v1/alerts/${a}/take`, {});
    const lock = new sql.Transaction(pool); await lock.begin();
    await new sql.Request(lock).input('id', sql.BigInt, a).query('SELECT id FROM alert WITH (UPDLOCK, ROWLOCK) WHERE id = @id');
    const taking = st(adm2.post(`/api/v1/alerts/${a}/take`, { from: 'op1' }));
    await sleep(400);
    let demoted = false;
    const demote = pool.request().query("UPDATE app_user SET role = 'viewer' WHERE login = 'adm2'").then(() => { demoted = true; });
    await sleep(400);
    const waited = !demoted;
    await lock.commit();
    assert.ok(waited, 'the demotion waits for the action that read the role');
    assert.strictEqual(await taking, 200);
    await demote;
    assert.strictEqual((await row(a)).assignee, 'adm2');
    assert.strictEqual(await st(adm2.post(`/api/v1/alerts/${a}/release`, {})), 403, 'a viewer now');

    // --- a renamed account keeps its alert; an account given the old name later does not own it
    const b = await open();
    await op1.post(`/api/v1/alerts/${b}/take`, {});
    await c.put(`/api/v1/admin/users/${users.op1.id}`, { login: 'op1-renamed' });
    assert.strictEqual((await row(b)).assignee, 'op1-renamed');
    await c.post('/api/v1/admin/users', { login: 'op1', role: 'operator', password: PW });
    const other = await client(app.base, 'op1', PW);
    assert.strictEqual(await st(other.post(`/api/v1/alerts/${b}/release`, {})), 409, 'not the new op1\'s');
    await op1.post(`/api/v1/alerts/${b}/release`, {});   // the same person, same session, new name
    assert.strictEqual((await row(b)).assignee, null);

    // --- an alert that nobody has been told of yet (opened by results that are not all read): that somebody has acknowledged
    // it stays known when the acknowledgement has ended, also over a restart, and it is not told as opened any more
    const seen = await open(); const bare = await open();
    await pool.request().query(`UPDATE alert SET notify_held = 1 WHERE id IN (${seen}, ${bare})`);
    await other.post(`/api/v1/alerts/${seen}/ack`, { expires_in_h: 1 });
    await pool.request().input('id', sql.BigInt, seen).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id');
    await app.engine.runCycle();
    assert.strictEqual((await row(seen)).status, 'open');
    await app.close();
    app = await startApp(pool);
    await app.engine.runCycle();
    const rows = (await pool.request().query('SELECT id, CAST(CASE WHEN first_ack_utc IS NOT NULL AND ack_utc IS NULL THEN 1 ELSE 0 END AS bit) AS seen FROM alert')).recordset;
    const queued = (await pool.request().query("SELECT alert_id FROM notify_outbox WHERE kind = 'alert_open'")).recordset.map(r => String(r.alert_id));
    assert.deepStrictEqual(queued.filter(x => [seen, bare].map(String).includes(x)), []);
    assert.deepStrictEqual([seen, bare].map(id => rows.find(x => String(x.id) === String(id)).seen), [true, false]);
  } finally { await app.close(); await pool.close(); }
});
