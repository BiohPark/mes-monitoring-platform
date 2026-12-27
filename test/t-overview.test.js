'use strict';
// V1: one present, told the same way everywhere. The overview, the page of a service, the page of a system and the signal
// list are read from a real database at one moment and compared with each other: the same signals give the same state,
// and where two pages differ (a shared system) the reason is on them. Then who is let see what.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, client } = require('./helpers');
const { plant, A, MIN } = require('./plant');
const { judge } = require('../src/server/services');

const PW = 'synthetic-password-1';

const said = g => ({ state: g.state, gray_kind: g.gray_kind, reason: g.reason, optional: g.optional, counts: g.counts, lead: g.lead && g.lead.id, lead_system: g.lead_system && g.lead_system.id });

test('Overview, service, system and signal list: the same signals say the same, and a shared system says why it differs', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const p = await plant('overview');
  try {
    const { c, id } = p; const names = l => l.map(x => x.name);
    // every page against the overview and against its own signals
    const agree = async () => {
      const s = await c.get('/api/v1/summary'); const list = await c.get('/api/v1/signals');
      for (const g of s.services) {
        const page = await c.get(`/api/v1/services/${g.id}`); assert.deepStrictEqual(said(page.service), said(g), g.name);
        assert.deepStrictEqual(said(judge(page.signals, { systems: page.systems.filter(x => x.linked && x.enabled) })), said(g), `${g.name} from the signals it shows`);
        for (const f of page.signals.filter(x => !x.off)) { const row = list.find(x => x.id === f.id); assert.deepStrictEqual([row.state, row.gray_kind, row.last_reason_code, row.since_utc, row.target_id], [f.state, f.gray_kind, f.reason_code, f.since_utc, f.target_id], f.name); assert.ok(row.services.some(x => x.id === g.id)); }
        assert.strictEqual(list.filter(x => x.services.some(y => y.id === g.id)).length, page.signals.filter(x => !x.off).length);
        for (const x of page.systems) { const other = await c.get(`/api/v1/systems/${x.id}`); const mine = page.signals.filter(f => f.target_id === x.id);
          if (other.signals.length === mine.length) assert.deepStrictEqual(said(other.system), said(x), `${g.name} / ${x.name}`);
          // fewer signals here than on the system's own page: whom it is shared with, or that it is not one of the service's, is said (what counts for no service is only on the system's page)
          else assert.ok(x.others.length || !x.linked || other.signals.every(f => mine.some(m => m.id === f.id) || !f.services.length), `${g.name} / ${x.name}`); }
      }
      assert.strictEqual(s.loose.total, list.filter(x => !x.services.length && !(x.target === 'platform' && ['self', 'capacity_pct'].includes(x.metric))).length, 'outside every service: what the link opens');
      return s;
    };
    let s = await agree();
    assert.deepStrictEqual(s.services.map(g => [g.name, g.reason]), [['Transport', 'red'], ['Quality', 'not_watched'], ['Production', 'green']]);
    assert.deepStrictEqual(s.loose, { total: 1, red: 1, amber: 0, unknown: 0 });
    // the shared system: Red as a whole, fine as far as Production needs it — and each page names the other side
    const prod = await p.service('Production'); const db = await p.system('db1');
    assert.deepStrictEqual(names(prod.signals).sort(), ['disk', 'queue', 'screen']);
    const line = prod.systems.find(x => x.name === 'db1'); assert.deepStrictEqual([line.state, line.role, line.linked, names(line.others), line.contact], ['green', 'db', true, ['Transport'], 'dba 300']);
    assert.deepStrictEqual([db.system.state, db.system.lead.name, names(db.signals)], ['red', 'moves', ['moves', 'disk']]);
    assert.deepStrictEqual(db.services.map(g => [g.name, g.state, g.role, g.contact]), [['Transport', 'red', 'db', null], ['Production', 'green', 'db', 'desk 100']]);
    assert.deepStrictEqual([prod.service.contact, db.system.contact, (await p.service('Transport')).service.contact], ['desk 100', 'dba 300', null]);
    // the newest sample its sources brought
    assert.deepStrictEqual(db.sources.map(x => [x.name, x.type, x.interval_s, x.enabled, x.reason_code, !!x.last_ok_utc]), [['src1', 'http_check', 60, true, null, true]]);
    // …and what was wrong with it: one bad row among those of one moment is said, held or not; not one that is switched off
    const said1 = async () => (await p.system('db1')).sources.map(x => [x.reason_code, x.signal_id === id.disk]);
    await p.put('disk', { quality: 'collector_fail', reason: 'http_timeout' }); assert.deepStrictEqual(await said1(), [['http_timeout', true]]);
    await p.put('disk', { state: 'gray', kind: 'hold', reason: 'maintenance', quality: 'collector_fail', hold: 'hold', raw: 'gray' }); await p.pool.request().query(`UPDATE signal_state SET raw_reason_code = 'http_timeout' WHERE signal_id = ${id.disk}`);
    assert.deepStrictEqual(await said1(), [['http_timeout', true]]);
    await p.put('disk', { quality: 'collector_fail', reason: 'http_timeout' }); await c.put(`${A}/signals/${id.disk}`, { enabled: false }); assert.deepStrictEqual(await said1(), [[null, false]]);
    await c.put(`${A}/signals/${id.disk}`, { enabled: true }); await p.put('disk');
    // (whichever of them is read first)
    await p.put('moves', { state: 'red', value: 95, mins: 30, quality: 'collector_fail', reason: 'http_timeout' }); assert.deepStrictEqual((await p.system('db1')).sources.map(x => [x.reason_code, x.signal_id === id.moves]), [['http_timeout', true]]);
    await p.put('moves', { state: 'red', value: 95, mins: 30 }); await agree();
    // a signal a service calls its own, on a system the service is not linked to: shown, and said to be outside
    await p.sig('label', 'lone1', { state: 'amber', value: 80 }, { service_group_id: id.Production }); s = await agree();
    const out = (await p.service('Production')).systems.find(x => x.name === 'lone1'); assert.deepStrictEqual([out.linked, out.role, out.state], [false, null, 'amber']);
    assert.strictEqual(s.services.find(g => g.name === 'Production').state, 'amber');
    // …and on one that another service runs on: that service's page says who else is there
    await p.sig('sample', 'app1', { state: 'red', value: 99 }, { service_group_id: id.Quality }); await agree();
    assert.deepStrictEqual(names((await p.service('Production')).systems.find(x => x.name === 'app1').others), ['Quality']);

    // switched off — the signal, its system, its source: unknown at once, whatever the row still says, and back again
    const off = async (path, reason) => {
      await c.put(path, { enabled: false }); const g = (await p.overview()).Production; assert.deepStrictEqual([g.state, g.reason], ['gray', 'switched_off'], path);
      const f = (await p.service('Production')).signals.find(x => x.id === g.lead.id); assert.deepStrictEqual([f.state, f.reason_code, f.value], ['gray', reason, null], path); await agree(); await c.put(path, { enabled: true });
    };
    await off(`${A}/signals/${id.screen}`, 'signal_disabled'); await off(`${A}/targets/${id.app1}`, 'target_disabled');
    await c.put(`${A}/signals/${id.screen}`, { source_id: p.src2 }); await p.put('screen'); await off(`${A}/sources/${p.src2}`, 'source_disabled');
    // on again, and the engine has not been round yet: what the row says is of when it was off
    await p.put('screen', { state: 'gray', kind: 'unknown', reason: 'signal_disabled', value: 95 }); const again = (await agree()).services.find(x => x.name === 'Production').lead;
    assert.deepStrictEqual([again.name, again.reason_code, again.last_value, again.since_utc], ['screen', 'switched_on', null, null]);
    await p.put('screen'); await p.put('label'); await agree();
    // an optional one that is Red: said, and no more than Amber; switched off: nothing
    await p.put('queue', { state: 'red', value: 95 }); s = await agree(); let g = s.services.find(x => x.name === 'Production'); assert.deepStrictEqual([g.state, g.reason, g.lead.name], ['amber', 'optional_red', 'queue']);
    await c.put(`${A}/signals/${id.queue}`, { enabled: false }); assert.strictEqual((await p.overview()).Production.state, 'green');
    assert.deepStrictEqual((await p.service('Production')).signals.filter(x => x.off).map(x => [x.name, x.off]), [['queue', 'signal']]);

    // a state of what the signal was before says nothing about what it is now: every page at once, without the engine
    await c.put(`${A}/signals/${id.moves}`, { metric: 'moves_new' }); s = await agree(); g = s.services.find(x => x.name === 'Transport');
    assert.deepStrictEqual([g.state, g.gray_kind, g.lead.reason_code, g.lead.value, g.lead.last_value, g.lead.since_utc], ['gray', 'unknown', 'key_changed', null, null, null]);
    // needed or not is no new meaning: the state stays, and the change is in the signal's history
    const before = (await p.service('Production')).signals.find(x => x.name === 'disk'); await c.put(`${A}/signals/${id.disk}`, { required: false });
    const after = (await p.service('Production')).signals.find(x => x.name === 'disk'); assert.deepStrictEqual([after.state, after.since_utc, after.required], [before.state, before.since_utc, false]);
    const ch = await c.get(`/api/v1/signals/${id.disk}/changes?from=${new Date(Date.now() - 60 * MIN).toISOString()}&to=${new Date(Date.now() + MIN).toISOString()}`);
    assert.ok(ch.changes.some(x => x.changes.some(y => y.field === 'required' && y.after === false)), JSON.stringify(ch)); await agree();

    // a system nobody watches makes the service unknown — a switched-off one is out of use, not unwatched
    await p.sys('spare1', null, ['Production', 'app']); g = (await agree()).services.find(x => x.name === 'Production'); assert.deepStrictEqual([g.reason, g.lead_system.name], ['not_watched', 'spare1']);
    // …nor does a signal that is not needed and is off watch it
    await p.sig('spare', 'spare1', {}, { required: false }); assert.strictEqual((await agree()).services.find(x => x.name === 'Production').reason, 'green');
    await c.put(`${A}/signals/${id.spare}`, { enabled: false }); g = (await agree()).services.find(x => x.name === 'Production'); assert.deepStrictEqual([g.state, g.reason, g.lead_system.name], ['gray', 'not_watched', 'spare1']);
    await p.sys('spare2', null, ['Production', 'other']);
    for (const k of ['spare1', 'spare2']) await c.put(`${A}/targets/${id[k]}`, { enabled: false }); assert.strictEqual((await agree()).services.find(x => x.name === 'Production').reason, 'green');
    // its line on the service's page: at the end, and nothing is asked of anybody for it
    const last = (await p.service('Production')).systems.slice(-2); assert.deepStrictEqual(last.map(x => [x.enabled, x.reason === 'not_watched' || (x.reason === 'switched_off' && !x.optional)]), [[false, false], [false, false]]);

    // a service that is switched off: not on the overview, its own signals are outside every service; its page says so
    await c.put(`${A}/service_groups/${id.Transport}`, { enabled: false }); s = await agree();
    assert.ok(!s.services.some(x => x.name === 'Transport')); assert.strictEqual(s.loose.total, 2);
    const gone = await p.service('Transport'); assert.deepStrictEqual([gone.service.enabled, gone.signals.length > 0], [false, true]);
    assert.ok(!(await p.system('db1')).services.some(x => x.name === 'Transport'));
    for (const u of ['/api/v1/services/999999', '/api/v1/systems/999999']) await assert.rejects(c.get(u), e => e.status === 404);
    for (const u of ['/api/v1/services/x', '/api/v1/systems/-1']) await assert.rejects(c.get(u), e => e.status === 400);
  } finally { await p.close(); }
});

test('Under maintenance: what it is really at and until when; the alert beside it; the platform\'s own signals are no service\'s', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const p = await plant('overview_hold');
  try {
    const { c, id, pool } = p; const start = new Date(Date.now() - 30 * MIN).toISOString(); const end = new Date(Math.floor(Date.now() / 1000) * 1000 + 90 * MIN).toISOString();
    const w = await c.post(`${A}/maintenance`, { name: 'patch', reason: 'monthly', scope: 'target', scope_id: id.db1, kind: 'once', start_utc: start, end_utc: end });
    await p.put('moves', { state: 'gray', kind: 'hold', reason: 'maintenance', value: 95, hold: 'maintenance', window: w.id, raw: 'red' });
    let g = (await p.overview()).Transport; assert.deepStrictEqual([g.state, g.gray_kind, g.reason, g.counts.hold], ['gray', 'hold', 'hold', 1]);
    assert.deepStrictEqual([g.lead.hold.kind, g.lead.hold.window, g.lead.hold.raw_state], ['maintenance', { id: w.id, name: 'patch', end_utc: end }, 'red']);
    // an alert, and who has it: for people
    await p.put('moves', { state: 'red', value: 95 });
    await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, severity) VALUES ('x', ${id.moves}, 'open', NULL, SYSUTCDATETIME(), 'red')`);
    g = (await p.overview()).Transport; assert.deepStrictEqual([g.alerts_unacked, g.lead.alert.acked, g.lead.alert.severity], [1, false, 'red']);
    const count = async () => { p.asked(); const s = await c.get('/api/v1/summary'); return [s.open_alerts, s.open_unacked, p.asked().join('\n').split(/FROM alert\b/).length - 1]; };
    assert.deepStrictEqual(await count(), [1, 1, 1], 'counted from the same alerts the rows show, not asked for again');
    const row = (await c.get('/api/v1/alerts?status=active')).find(a => a.signal_id === id.moves); assert.deepStrictEqual([row.target_id, row.target_name], [id.db1, 'db1']);
    await c.post(`/api/v1/alerts/${g.lead.alert.id}/ack`, { note: 'looking' }); g = (await p.overview()).Transport; assert.deepStrictEqual([g.alerts_unacked, g.lead.alert.acked, g.lead.alert.ack_by], [0, true, 'admin']); assert.deepStrictEqual(await count(), [1, 0, 1]);
    // the alert says which services its signal counts for now: its own; on a shared system all of them that are switched on; none once it watches something else
    const counts = async a => (await c.get(`/api/v1/alerts/${a}`)).services.map(x => x.name).sort(); assert.deepStrictEqual(await counts(g.lead.alert.id), ['Transport']);
    const a2 = (await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, severity) OUTPUT inserted.id VALUES ('${id.disk}:${id.db1}:m', ${id.disk}, 'open', NULL, SYSUTCDATETIME(), 'red')`)).recordset[0].id;
    assert.deepStrictEqual(await counts(a2), ['Production', 'Transport']); await c.put(`${A}/service_groups/${id.Transport}`, { enabled: false }); assert.deepStrictEqual(await counts(a2), ['Production']); await c.put(`${A}/service_groups/${id.Transport}`, { enabled: true });
    await c.put(`${A}/signals/${id.disk}`, { target_id: id.lone1 }); assert.deepStrictEqual(await counts(a2), []); await c.put(`${A}/signals/${id.disk}`, { target_id: id.db1 });
    const a3 = (await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, severity) OUTPUT inserted.id VALUES ('${id.moves}:${id.db1}:m', ${id.moves}, 'open', NULL, SYSUTCDATETIME(), 'red')`)).recordset[0].id;
    assert.deepStrictEqual(await counts(a3), ['Transport']); await c.put(`${A}/signals/${id.moves}`, { target_id: id.lone1 }); assert.deepStrictEqual(await counts(a3), [], 'its own service neither'); await c.put(`${A}/signals/${id.moves}`, { target_id: id.db1 });
    // the platform watches itself: its system is no part of a service, and one put there by hand leaves the service as it was
    const own = (await pool.request().query("SELECT s.id, s.target_id FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name = 'platform' AND s.metric = 'self'")).recordset[0];
    const before = await c.get('/api/v1/summary'); assert.ok(own, 'the platform has its own signal');
    await assert.rejects(c.post(`${A}/service_targets`, { service_group_id: id.Production, target_id: own.target_id }), e => e.status === 400);
    const was = said((await p.overview()).Production); await pool.request().query(`INSERT service_target (service_group_id, target_id, role) VALUES (${id.Production}, ${own.target_id}, 'other')`);
    assert.deepStrictEqual(said((await p.overview()).Production), was); assert.ok(!(await p.service('Production')).systems.some(x => x.id === own.target_id));
    assert.ok(!(await p.service('Production')).signals.some(f => f.id === own.id)); assert.deepStrictEqual((await c.get('/api/v1/summary')).loose, before.loose);
    assert.ok((await c.get(`/api/v1/systems/${own.target_id}`)).signals.some(f => f.id === own.id), 'the page of the platform itself shows it');
  } finally { await p.close(); }
});

test('Who sees it: people who sign in, contacts too; a wall gets no services and no page of one. Many at once are answered from one reading', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const p = await plant('overview_role');
  try {
    const { c, id } = p;
    await c.post(`${A}/boards`, { uid: 'w-all', kind: 'board', title: 't', definition_json: { widgets: ['category_tiles', 'problem_list', 'signal_table', 'platform_status'].map((kind, i) => ({ id: `w${i}`, kind })) } });
    await c.post(`${A}/users`, { login: 'wall1', role: 'wall', password: PW, wall_board_uid: 'w-all' }); await c.post(`${A}/users`, { login: 'view1', role: 'viewer', password: PW });
    const wall = await client(p.app.base, 'wall1', PW); const view = await client(p.app.base, 'view1', PW);
    const w = await wall.get('/api/v1/summary'); for (const k of ['services', 'loose', 'open_unacked']) assert.ok(!(k in w), `${k} is not for a wall`);
    assert.ok(!/desk 100|infra 200|dba 300|Production|Transport/.test(JSON.stringify(w)));
    for (const u of [`/api/v1/services/${id.Production}`, `/api/v1/systems/${id.db1}`]) await assert.rejects(wall.get(u), e => e.status === 403);
    assert.strictEqual((await view.get(`/api/v1/services/${id.Production}`)).service.contact, 'desk 100'); assert.strictEqual((await view.get(`/api/v1/systems/${id.db1}`)).system.contact, 'dba 300');
    // thirty at once: the first one's reading is held until all of them have come in, and the next reading answers the rest
    const isReading = q => /FROM signal s JOIN signal_category c/.test(q) && /value_current/.test(q); let come = 0; let go; const all = new Promise(r => { go = r; });
    p.around(async (q, run) => { if (isReading(q)) await all; const x = await run(); if (/FROM app_session s JOIN app_user u/.test(q) && ++come === 30) setTimeout(go, 200); return x; });
    p.asked(); await Promise.all(Array.from({ length: 10 }, () => [c.get('/api/v1/summary'), view.get(`/api/v1/services/${id.Production}`), view.get(`/api/v1/systems/${id.db1}`)]).flat());
    assert.strictEqual(p.asked().filter(isReading).length, 2);
  } finally { await p.close(); }
});
