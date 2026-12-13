'use strict';
// U2a (API): what the alert list says for the console (the signal now, an acknowledgement that ran out, the last
// note), the filters of the handover, one alert by its number, long notes, and who reads what.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');

test('U2a: list fields (state now, ack_ended, last_note), filters, one alert, notes up to 2000, the site rule in the summary, the signal list names its alert', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u2a');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'u2a-t' });
    const PW = 'shift-password-123';
    for (const [login, role] of [['op1', 'operator'], ['view1', 'viewer'], ['wall1', 'wall']]) await c.post('/api/v1/admin/users', { login, role, password: PW });
    const op1 = await client(app.base, 'op1', PW); const viewer = await client(app.base, 'view1', PW); const wall = await client(app.base, 'wall1', PW);
    let n = 0; const sigOf = {};
    const open = async () => {
      const s = await c.post('/api/v1/admin/signals', { name: `u2a-s${++n}`, category_id: cats.app, target_id: tg.id, metric: `m${n}` });
      const id = (await pool.request().input('s', sql.Int, s.id).input('k', sql.NVarChar(200), `${s.id}:${tg.id}:m${n}`).query("INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', SYSUTCDATETIME())")).recordset[0].id;
      sigOf[id] = s.id; return id;
    };
    const st = p => p.then(() => 200, e => e.status);
    const one = async (who, id) => (await who.get('/api/v1/alerts?status=active')).find(r => String(r.id) === String(id));
    const expire = async id => { await pool.request().input('id', sql.BigInt, id).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id'); await app.engine.runCycle(); };
    const hand = (id, action, before, after) => pool.request().input('id', sql.NVarChar(64), String(id)).input('a', sql.NVarChar(64), action).input('b', sql.NVarChar(sql.MAX), before == null ? null : JSON.stringify(before)).input('f', sql.NVarChar(sql.MAX), after == null ? null : JSON.stringify(after))
      .query("INSERT audit_log (actor, action, entity, entity_id, before_json, after_json) VALUES ('hand', @a, 'alert', @id, @b, @f)");

    // --- the signal as it is now: no state row yet is "unknown", as the signal list says it; then what the engine recorded
    const a = await open();
    let x = await one(viewer, a);
    assert.deepStrictEqual([x.state, x.gray_kind, x.signal_enabled, x.ack_ended, 'last_note' in x], ['gray', 'unknown', true, null, false]);
    await pool.request().input('s', sql.Int, sigOf[a]).query("INSERT signal_state (signal_id, state, since_utc) VALUES (@s, 'amber', SYSUTCDATETIME())");
    x = await one(viewer, a);
    assert.deepStrictEqual([x.state, x.gray_kind, x.status], ['amber', null, 'open'], 'the alert is open, the signal is amber now');

    // --- ack_ended: only when the last thing that happened to the acknowledgement was its end by time
    await op1.post(`/api/v1/alerts/${a}/ack`, { expires_in_h: 1, note: 'pump 3 is being replaced' });
    assert.strictEqual((await one(viewer, a)).ack_ended, null, 'acknowledged');
    // (the deadline was two hours ago: what is told is when the engine ended it — the row of the trail — not the deadline)
    await pool.request().input('id', sql.BigInt, a).query('UPDATE alert SET ack_expires_utc = DATEADD(hour, -2, SYSUTCDATETIME()) WHERE id = @id'); await app.engine.runCycle();
    x = await one(viewer, a);
    assert.deepStrictEqual([x.status, x.ack_ended.by], ['open', 'op1'], 'it ran out: unacknowledged again, and whose it was');
    const endRow = (await pool.request().input('id', sql.NVarChar(64), String(a)).query("SELECT TOP (1) at_utc FROM audit_log WHERE entity = 'alert' AND entity_id = @id AND action = 'ack_expired' ORDER BY id DESC")).recordset[0];
    assert.strictEqual(new Date(x.ack_ended.at_utc).getTime(), new Date(endRow.at_utc).getTime(), 'when the engine ended it');
    assert.ok(Date.now() - new Date(x.ack_ended.at_utc) < 60e3);
    await op1.post(`/api/v1/alerts/${a}/ack`, { expires_in_h: 1 });
    assert.strictEqual((await one(viewer, a)).ack_ended, null, 'acknowledged again');
    await op1.post(`/api/v1/alerts/${a}/unack`, { ack_utc: new Date((await one(viewer, a)).ack_utc).toISOString() });
    x = await one(viewer, a);
    assert.deepStrictEqual([x.status, x.ack_ended], ['open', null], 'taken back by a person is not "ran out"');
    // a row of that kind written by hand with something that is not a name
    const b = await open();
    await hand(b, 'ack_expired', { ack_by: { evil: 1 }, expires_utc: 5 }, { status: 'open' });
    assert.deepStrictEqual((await one(viewer, b)).ack_ended.by, null);

    // --- last_note: asked for, and only for those who work the alerts; the newest of a note and a note that came with an acknowledgement
    const withNotes = async (who, id, q = 'status=active') => (await who.get(`/api/v1/alerts?${q}&include=last_note`)).find(r => String(r.id) === String(id));
    x = await withNotes(op1, a);
    assert.deepStrictEqual([x.last_note.text, x.last_note.by, x.note_count], ['pump 3 is being replaced', 'op1', 1]);
    await c.post(`/api/v1/alerts/${a}/note`, { text: 'spare part arrives 14:00' });
    x = await withNotes(c, a);
    assert.deepStrictEqual([x.last_note.text, x.last_note.by], ['spare part arrives 14:00', 'admin']);
    assert.strictEqual((await withNotes(op1, b)).last_note, null, 'no notes');
    assert.ok(!('last_note' in (await withNotes(viewer, a))), 'a viewer gets the count, not the text');
    assert.ok(!('last_note' in (await one(op1, a))), 'not without asking');
    // text under another action's row is not a note; a note that is itself JSON, or not text, is not shown
    await pool.request().input('id', sql.BigInt, b).query('UPDATE alert SET note_count = 3 WHERE id = @id');
    await hand(b, 'take', { assignee: null }, { assignee: 'x', text: 'SMUGGLED-TEXT', note: 'SMUGGLED-NOTE' });
    await hand(b, 'note', null, { text: { nested: 'SMUGGLED-OBJECT' } });
    await hand(b, 'note', null, { text: '{"k":"SMUGGLED-JSON"}' });
    assert.strictEqual((await withNotes(op1, b)).last_note, null);
    const evb = JSON.stringify(await op1.get(`/api/v1/alerts/${b}/events`));
    assert.ok(!/SMUGGLED/.test(evb), evb);
    await hand(b, 'ack', null, { status: 'ack', text: 'SMUGGLED-ACK-TEXT', note: 'a real note of an ack' });
    assert.strictEqual((await withNotes(op1, b)).last_note.text, 'a real note of an ack');
    // acknowledgements without a note (any number of them) do not hide the note before them
    for (let i = 0; i < 7; i++) await hand(b, 'ack', null, { status: 'ack', expires_utc: 'not a time' });
    assert.strictEqual((await withNotes(op1, b)).last_note.text, 'a real note of an ack');
    // a time that is not one is told as "none" (a screen formats what it gets)
    assert.deepStrictEqual((await op1.get(`/api/v1/alerts/${b}/events?limit=1`)).map(e => [e.action, e.expires_utc]), [['ack', null]]);
    // a note that would never be shown (a text that is itself JSON) is not taken
    for (const t of ['{"a":1}', ' [1, 2] ']) assert.deepStrictEqual([await st(op1.post(`/api/v1/alerts/${b}/note`, { text: t })), await st(op1.post(`/api/v1/alerts/${b}/ack`, { note: t }))], [400, 400], t);
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${b}/note`, { text: '{ not json, just braces' })), 200);
    // a long note comes back cut in the list (300), whole in the history for those who work — a viewer keeps the first 400
    const long = 'x'.repeat(1990) + ' the end';
    await op1.post(`/api/v1/alerts/${a}/note`, { text: long });
    assert.strictEqual((await withNotes(op1, a)).last_note.text.length, 300);
    assert.strictEqual((await op1.get(`/api/v1/alerts/${a}/events`))[0].text, long);
    assert.strictEqual((await viewer.get(`/api/v1/alerts/${a}/events`))[0].text.length, 400);
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${a}/note`, { text: 'x'.repeat(2001) })), 400);
    assert.strictEqual(await st(op1.post(`/api/v1/alerts/${a}/ack`, { note: 'x'.repeat(2000) })), 200);

    // --- one alert by its number
    x = await op1.get(`/api/v1/alerts/${a}`);
    assert.deepStrictEqual([String(x.id), x.status, x.state, x.signal_name, x.last_note.text.length], [String(a), 'ack', (await one(op1, a)).state, 'u2a-s1', 300]);
    assert.ok(!('last_note' in (await viewer.get(`/api/v1/alerts/${a}`))));
    assert.ok(!('e_action' in x) && !('e_before' in x), 'nothing of the helper columns');
    assert.deepStrictEqual([await st(op1.get('/api/v1/alerts/999999')), await st(wall.get(`/api/v1/alerts/${a}`)), await st(wall.get('/api/v1/alerts/bad')), await st(op1.get('/api/v1/alerts/0'))], [404, 403, 403, 400]);

    // --- a refusal says how the alert is, and who
    const no = await c.post(`/api/v1/alerts/${a}/ack`, {}).then(() => null, e => e);
    assert.deepStrictEqual([no.status, no.body.status, no.body.ack_by, typeof no.body.ack_utc, no.body.resolved_reason], [409, 'ack', 'op1', 'string', null]);

    // --- closed alerts by when they ended, [from, to)
    const close = (id, at, why = 'recovered') => pool.request().input('id', sql.BigInt, id).input('t', sql.DateTime2(3), new Date(at)).input('w', sql.NVarChar(32), why).query("UPDATE alert SET status = 'resolved', resolved_utc = @t, resolved_reason = @w WHERE id = @id");
    const r1 = await open(); const r2 = await open(); const r3 = await open();
    await close(r1, '2026-03-01T10:00:00.000Z'); await close(r2, '2026-03-01T12:00:00.000Z', 'signal_disabled'); await close(r3, '2026-03-01T14:00:00.000Z');
    const ended = async q => (await c.get(`/api/v1/alerts?status=resolved&${q}`)).map(r => Number(r.id));
    assert.deepStrictEqual(await ended('from=2026-03-01T10:00:00Z&to=2026-03-01T14:00:00Z'), [r2, r1].map(Number), 'from is in, to is out');
    assert.deepStrictEqual(await ended('from=2026-03-01T10:00:00.001Z'), [r3, r2].map(Number));
    assert.deepStrictEqual(await ended('to=2026-03-01T10:00:00Z'), []);
    assert.deepStrictEqual(await ended('from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z&limit=2'), [r3, r2].map(Number), 'paged as before');
    x = (await c.get('/api/v1/alerts?status=resolved&limit=1'))[0];
    assert.deepStrictEqual([x.resolved_reason, x.ack_ended], ['recovered', null]);
    for (const bad of ['status=active&from=2026-03-01T10:00:00Z', 'from=2026-03-01T10:00:00Z', 'status=resolved&from=yesterday', 'status=resolved&to=2026-02-30T00:00:00Z', 'status=resolved&from=2026-03-01T10:00:00Z&to=2026-03-01T10:00:00Z', 'signal_id=1', 'status=active&include=everything', 'status=active&x=1']) {
      assert.strictEqual(await st(c.get(`/api/v1/alerts?${bad}`)), 400, bad);
    }

    // --- a short window long ago: raw samples are gone, the hours are still there — they are what is answered
    await pool.request().query(`INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count, is_final) VALUES (${sigOf[a]}, '2026-03-01T10:00:00', 1, 2, 10, 4, 6, 0, 0, 1)`);
    const old = await c.get(`/api/v1/signals/${sigOf[a]}/series?from=2026-03-01T09:00:00Z&to=2026-03-01T12:00:00Z`);
    assert.deepStrictEqual([old.meta.step, old.points.length], ['hour', 1]);
    assert.strictEqual((await c.get(`/api/v1/signals/${sigOf[a]}/series?from=2026-03-02T09:00:00Z&to=2026-03-02T12:00:00Z`)).meta.step, 'raw', 'nothing at all: as before');

    // --- the site's rule, where the form can read it before it is drawn — not for a wall account
    const rule = async who => (await who.get('/api/v1/summary')).platform.ack_expire_h;
    assert.strictEqual(await rule(op1), 8);
    await c.put('/api/v1/admin/settings/ack_expire_h', { value: '0' });
    assert.strictEqual(await rule(viewer), 0);
    await pool.request().query("UPDATE setting SET value = 'soon' WHERE [key] = 'ack_expire_h'");
    assert.strictEqual(await rule(op1), 8, 'as the acknowledgement itself reads it');
    await pool.request().query("UPDATE app_user SET wall_board_uid = 't1-summary' WHERE login = 'wall1'");
    assert.ok(!('ack_expire_h' in (await wall.get('/api/v1/summary')).platform));

    // --- the signal list names each signal's alert that is not closed (people only)
    const sigs = await viewer.get('/api/v1/signals');
    const sa = sigs.find(s => s.id === sigOf[a]); const s1 = sigs.find(s => s.id === sigOf[r1]);
    assert.deepStrictEqual([String(sa.alert.id), sa.alert.status, sa.alert.ack_by, typeof sa.alert.ack_expires_utc, s1.alert], [String(a), 'ack', 'op1', 'string', null]);
  } finally { await app.close(); await pool.close(); }
});
