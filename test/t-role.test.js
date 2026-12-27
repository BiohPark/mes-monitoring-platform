'use strict';
// T-ROLE (B5a): what each role may ask of the server. The table below is the whole API: a route the server registers
// that is missing here fails the test, and so does any answer that differs from the table for nobody / wall / viewer /
// operator / admin. A wall account reads its boards' data only.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');

const ALL = ['wall', 'viewer', 'operator', 'admin']; const PEOPLE = ['viewer', 'operator', 'admin']; const ADMIN = ['admin'];
const ENTITIES = ['targets', 'sources', 'signals', 'policies', 'channels', 'boards', 'users', 'service_groups', 'service_targets', 'maintenance'];
// method + route -> the roles that may use it ('public': no sign-in needed)
const TABLE = {
  'GET /api/v1/health': 'public', 'POST /api/v1/login': 'public', 'POST /api/v1/logout': 'public', 'GET /*': 'public',
  'GET /api/v1/me': ALL, 'GET /api/v1/boards': ALL, 'GET /api/v1/boards/:uid': ALL, 'GET /api/v1/summary': ALL, 'GET /api/v1/signals': ALL,
  'GET /api/v1/signals/:id/transitions': PEOPLE, 'GET /api/v1/signals/:id/series': PEOPLE, 'GET /api/v1/signals/:id/states': PEOPLE, 'GET /api/v1/signals/:id/daily': PEOPLE, 'GET /api/v1/signals/:id/changes': PEOPLE, 'POST /api/v1/admin/boards/:k/revert': ADMIN,
  // (a contact is for whoever has to call somebody: every signed-in person, never a wall)
  'GET /api/v1/services/:id': PEOPLE, 'GET /api/v1/systems/:id': PEOPLE,
  'GET /api/v1/reports/monthly': PEOPLE, 'GET /api/v1/alerts': PEOPLE, 'POST /api/v1/me/password': PEOPLE,
  ...Object.fromEntries(['ack', 'unack', 'take', 'release', 'note'].map(a => [`POST /api/v1/alerts/:id/${a}`, ['operator', 'admin']])), 'GET /api/v1/alerts/:id/events': PEOPLE, 'GET /api/v1/maintenance': PEOPLE, 'POST /api/v1/maintenance/quick': ['operator', 'admin'], 'POST /api/v1/maintenance/:id/end': ['operator', 'admin'], 'POST /api/v1/maintenance/:id/extend': ['operator', 'admin'], 'GET /api/v1/alerts/:id': PEOPLE, 'POST /api/v1/admin/audit/export': ADMIN,
  ...Object.fromEntries(ENTITIES.flatMap(e => [[`GET /api/v1/admin/${e}`, ADMIN], [`POST /api/v1/admin/${e}`, ADMIN], [`PUT /api/v1/admin/${e}/:k`, ADMIN]])),
  'GET /api/v1/admin/diagnostics': ADMIN, 'GET /api/v1/admin/diagnostics/share': ADMIN, 'POST /api/v1/admin/diagnostics/host-check': ADMIN, 'POST /api/v1/admin/diagnostics/sources/:id/probe': ADMIN,
  'POST /api/v1/admin/sources/test': ADMIN, 'POST /api/v1/admin/policies/preview': ADMIN, 'GET /api/v1/admin/categories': ADMIN, 'GET /api/v1/admin/failure-classes': ADMIN,
  'POST /api/v1/admin/config/preview': ADMIN, 'POST /api/v1/admin/config/apply': ADMIN, 'POST /api/v1/admin/config/export': ADMIN,
  'GET /api/v1/admin/settings': ADMIN, 'PUT /api/v1/admin/settings/:key': ADMIN, 'GET /api/v1/admin/audit': ADMIN,
};
// not walked in the loop below (they end or need the session they are asked with); each has its own test
const APART = new Set(['POST /api/v1/login', 'POST /api/v1/logout', 'POST /api/v1/me/password', 'POST /api/v1/admin/diagnostics/host-check']);

test('T-ROLE: every route answers each role as the table says; a wall account gets its boards\' data and nothing else', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('role');
  const app = await startApp(pool, { diag: { probeHost: async () => ({ platform: 'test' }) } });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'role-t', contact: 'role-contact-t' });
    const group = await c.post('/api/v1/admin/service_groups', { name: 'role-service', contact: 'role-contact-g' });
    await c.post('/api/v1/admin/service_targets', { service_group_id: group.id, target_id: tg.id, role: 'app' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'role-s', category_id: cats.app, target_id: tg.id, metric: 'm1' });
    await c.post('/api/v1/admin/boards', { uid: 'wall-table', kind: 'board', title: 'Wall with a table', definition_json: { widgets: [{ id: 'a', kind: 'signal_table' }, { id: 'b', kind: 'red_list' }] } });
    await c.post('/api/v1/admin/boards', { uid: 'wall-tiles', kind: 'board', title: 'Wall with tiles', definition_json: { widgets: [{ id: 'a', kind: 'category_tiles' }] } });
    const PW = 'role-password-123';
    await c.post('/api/v1/admin/users', { login: 'r-wall', role: 'wall', password: PW, wall_board_uid: 'wall-table' });
    for (const r of PEOPLE) await c.post('/api/v1/admin/users', { login: `r-${r}`, role: r, password: PW });

    await pool.request().input('s', sql.Int, sig.id).query("INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES ('role-k', @s, 'open', SYSUTCDATETIME())");
    const alertId = (await pool.request().query('SELECT id FROM alert')).recordset[0].id;
    // the routes the server really has (HEAD is the GET of the same address)
    const have = [...new Set(app.routes.filter(r => r.method !== 'HEAD').map(r => `${r.method} ${r.url}`))].sort();
    assert.deepStrictEqual(have.filter(k => !(k in TABLE)), [], 'a route the table does not know');
    assert.deepStrictEqual(Object.keys(TABLE).filter(k => !have.includes(k)), [], 'a table row the server does not have');
    for (const r of app.routes.filter(x => x.method === 'HEAD')) assert.ok(`GET ${r.url}` in TABLE, `HEAD ${r.url}`);

    const pathOf = url => url.replace('/alerts/:id', `/alerts/${alertId}`).replace('/services/:id', `/services/${group.id}`).replace('/systems/:id', `/systems/${tg.id}`).replace(':uid', 'wall-table').replace(':id', String(sig.id)).replace(':key', 'no_such_setting').replace(':k', url.includes('/boards/') ? 'wall-table' : '999999').replace('/reports/monthly', '/reports/monthly?month=2026-11').replace('/*', '/index.html').replace(/\/(series|states)$/, '/$1?from=2026-12-01T00:00:00Z&to=2026-12-01T06:00:00Z');
    const sessions = { nobody: '' };
    for (const r of ALL) { const res = await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: `r-${r}`, password: PW }) }); sessions[r] = res.headers.get('set-cookie').split(';')[0]; }
    const ask = async (who, method, url) => (await fetch(app.base + pathOf(url), { method, headers: { cookie: sessions[who], ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: method === 'GET' ? undefined : '{}' })).status;
    const wrong = [];
    // what a read must leave alone: the trail, the configuration rows' change times, the number of sessions
    const mark = async () => JSON.stringify((await pool.request().query(`SELECT (SELECT COUNT(*) FROM audit_log) AS a, (SELECT COUNT(*) FROM app_session) AS s, (SELECT MAX(updated_utc) FROM setting) AS st,
      (SELECT MAX(updated_utc) FROM board) AS b, (SELECT MAX(updated_utc) FROM app_user) AS u, (SELECT MAX(updated_utc) FROM signal) AS g, (SELECT COUNT(*) FROM alert WHERE status <> 'open') AS al`)).recordset[0]);
    const before = await mark(); let gets = true;
    for (const [key, roles] of Object.entries(TABLE).sort((a, b) => Number(!a[0].startsWith('GET')) - Number(!b[0].startsWith('GET')))) {
      if (APART.has(key)) continue;
      if (gets && !key.startsWith('GET')) { gets = false; assert.strictEqual(await mark(), before, 'every GET, asked by everybody, changed nothing'); }
      const [method, url] = key.split(' ');
      for (const who of ['nobody', ...ALL]) {
        const st = await ask(who, method, url);
        const allowed = roles === 'public' || roles.includes(who);
        // allowed: the handler ran (a GET answers 200; a change sent with an empty object is refused as input, not as a person)
        const ok = !allowed ? st === (who === 'nobody' ? 401 : 403) : key === 'GET /api/v1/health' ? [200, 503].includes(st) : method === 'GET' ? st === 200 :   // (health: 503 is its answer while no cycle has run)
           [200, 201, 400, 404, 409, 415, 422].includes(st);
        if (!ok) wrong.push(`${who} ${key} -> ${st}`);
      }
    }
    assert.deepStrictEqual(wrong, []);
    // the acknowledgement: operator yes, viewer no
    const ack = who => fetch(`${app.base}/api/v1/alerts/${alertId}/ack`, { method: 'POST', headers: { cookie: sessions[who], 'content-type': 'application/json' }, body: '{}' }).then(r => r.status);
    await pool.request().query("UPDATE alert SET status = 'open', ack_by = NULL, ack_utc = NULL, ack_expires_utc = NULL");   // (the walk above acknowledged it)
    assert.deepStrictEqual([await ack('wall'), await ack('viewer'), await ack('operator'), await ack('admin')], [403, 403, 200, 409]);

    // --- the wall account: its boards, the data of their widgets
    const wget = async (p, who = 'wall') => { const r = await fetch(app.base + p, { headers: { cookie: sessions[who] } }); return { status: r.status, body: await r.json() }; };
    assert.deepStrictEqual((await wget('/api/v1/boards')).body.map(b => b.uid), ['wall-table']);
    assert.strictEqual((await wget('/api/v1/boards/t1-summary')).status, 403, 'another board');
    let sum = (await wget('/api/v1/summary')).body;
    assert.deepStrictEqual(Object.keys(sum).sort(), ['generated_utc', 'platform', 'red', 'verdict'], 'red_list only: no tiles, no gray list, no counts');
    assert.deepStrictEqual(Object.keys(sum.platform).sort(), ['display_tz', 'health', 'last_heartbeat_utc', 'self_stale_s', 'state'], 'what the "data stopped" band needs');
    const rows = (await wget('/api/v1/signals')).body;
    assert.ok(rows.length && rows.every(r => !('source_id' in r) && !('pending_state' in r) && !('raw_state' in r) && !('maintenance_window' in r) && 'state' in r && 'name' in r), 'the table\'s columns only');
    assert.ok('source_id' in (await wget('/api/v1/signals', 'viewer')).body[0], 'a person gets the full rows');
    // which service runs on what is for people; whom to call stays with the administrators
    const said = JSON.stringify(rows); assert.ok(!said.includes('role-service') && !said.includes('role-contact') && rows.every(r => !('services' in r) && !('service_group' in r)));
    const read = JSON.stringify((await wget('/api/v1/signals', 'viewer')).body); assert.ok(read.includes('role-service') && !read.includes('role-contact'));
    // its board changes (saved under 관리): the new widgets decide at once
    const wallUser = (await c.get('/api/v1/admin/users')).find(u => u.login === 'r-wall');
    await c.put(`/api/v1/admin/users/${wallUser.id}`, { wall_board_uid: 'wall-tiles' });
    sum = (await wget('/api/v1/summary')).body;
    assert.deepStrictEqual(Object.keys(sum).sort(), ['generated_utc', 'platform', 'tiles', 'verdict']);
    assert.deepStrictEqual(Object.keys(sum.verdict).sort(), ['amber', 'red', 'unknown'], 'counts only: no list on its boards shows Red, so not since when');
    assert.strictEqual((await wget('/api/v1/signals')).status, 403, 'no signal table on its board');
    await c.put('/api/v1/admin/boards/wall-tiles', { definition_json: { widgets: [{ id: 'a', kind: 'category_tiles' }, { id: 'b', kind: 'platform_status' }, { id: 'c', kind: 'unknown_gray_list' }] } });
    sum = (await wget('/api/v1/summary')).body;
    assert.deepStrictEqual(Object.keys(sum).sort(), ['generated_utc', 'hold_gray_count', 'open_alerts', 'platform', 'tiles', 'transitions_today', 'unknown_gray', 'verdict']);
    assert.deepStrictEqual(Object.keys(sum.platform).sort(), ['capacity', 'cycle_ms', 'display_tz', 'health', 'last_heartbeat_utc', 'reason_code', 'restart_count', 'self_stale_s', 'state'], 'what the platform line shows — not the save counters');
    // a rotation: the widgets of the boards it shows that are switched on — a switched-off member gives nothing
    await c.post('/api/v1/admin/boards', { uid: 'rot', kind: 'rotation', title: 'Rotation', definition_json: { boards: ['wall-tiles', 'wall-table'], interval_s: 10 } });
    await c.put(`/api/v1/admin/users/${wallUser.id}`, { wall_board_uid: 'rot' });
    assert.strictEqual((await wget('/api/v1/signals')).status, 200);
    await c.put('/api/v1/admin/boards/wall-table', { enabled: false });
    assert.strictEqual((await wget('/api/v1/signals')).status, 403, 'the board with the table is switched off');
    assert.ok(!('red' in (await wget('/api/v1/summary')).body));
    // the rotation itself switched off: neither it nor the boards it showed
    await c.put('/api/v1/admin/boards/rot', { enabled: false });
    assert.deepStrictEqual([(await wget('/api/v1/boards/rot')).status, (await wget('/api/v1/boards/wall-tiles')).status, Object.keys((await wget('/api/v1/summary')).body).sort()], [404, 403, ['generated_utc', 'platform']]);
  } finally { await app.close(); await pool.close(); }
});
