'use strict';
// B5a: sessions kept in the database (they outlive a restart, end by the database clock, slide), where a changing
// request may come from, the name a request is sent to, the signed-in person's own password, storage away (503, never
// 401), the API's own pool and the shared summary, the request time limit.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { sql, skipNoDb, freshDb, startApp, client, dbProxy, sleep, ADMIN_PW } = require('./helpers');
const { dbConfig, connect } = require('../src/server/db');
const { purge } = require('../src/server/retention');
const { settings } = require('../src/server/engine');

const sha = v => crypto.createHash('sha256').update(v).digest();
// one request, nothing thrown: { status, body, headers, cookie (the session value the answer set, if any) }
async function raw(base, method, p, { cookie, body, headers = {} } = {}) {
  const r = await fetch(base + p, { method, headers: { ...(method === 'GET' ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie: `mmp_sid=${cookie}` } : {}), ...headers }, body: body === undefined ? (method === 'GET' ? undefined : '{}') : body });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  const sc = r.headers.get('set-cookie');
  return { status: r.status, body: j, headers: r.headers, setCookie: sc, cookie: sc ? /mmp_sid=([^;]*)/.exec(sc)[1] : null };
}
const signIn = async (base, login = 'admin', password = ADMIN_PW) => { const r = await raw(base, 'POST', '/api/v1/login', { body: JSON.stringify({ login, password }) }); assert.strictEqual(r.status, 200, `sign in ${login}`); return r.cookie; };
const signInWhile = async (base, on, off) => { on(); try { return await signIn(base); } finally { off(); } };
const rowOf = async (pool, sid) => (await pool.request().input('h', sql.VarBinary(32), sha(sid)).query('SELECT *, DATEDIFF(second, SYSUTCDATETIME(), expires_utc) AS left_s FROM app_session WHERE sid_hash = @h')).recordset[0];
const move = (pool, sid, { expiresS, createdS }) => pool.request().input('h', sql.VarBinary(32), sha(sid)).input('e', sql.Int, expiresS ?? null).input('c', sql.Int, createdS ?? null)
  .query('UPDATE app_session SET expires_utc = CASE WHEN @e IS NULL THEN expires_utc ELSE DATEADD(second, @e, SYSUTCDATETIME()) END, created_utc = CASE WHEN @c IS NULL THEN created_utc ELSE DATEADD(second, @c, SYSUTCDATETIME()) END WHERE sid_hash = @h');
const near = (a, b, tol = 30) => Math.abs(a - b) <= tol;
const H = 3600; const D = 86400;

test('Session: kept in the database — outlives a restart, ends by the database clock, slides, 7-day end, wall account, number per account, purge', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('session');
  let app = await startApp(pool);
  try {
    const sid = await signIn(app.base);
    const row = await rowOf(pool, sid);
    assert.ok(row && near(row.left_s, 12 * H), 'a row by the hash of the cookie value, ending 12 h from now');
    const all = (await pool.request().query('SELECT * FROM app_session')).recordset;
    assert.ok(!JSON.stringify(all.map(r => Object.values(r).map(v => (Buffer.isBuffer(v) ? v.toString('base64url') : String(v))))).includes(sid), 'the cookie value is not in the table');
    // a restart: a new API (and engine) on the same database accepts the same cookie
    await app.close();
    app = await startApp(pool);
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).body.login, 'admin');
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: 'A'.repeat(43) })).status, 401, 'a value that is no session');

    // sliding: moved only when it moves by more than 5 minutes; a person's cookie is not sent again
    await move(pool, sid, { expiresS: 12 * H - 60 });
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 200);
    assert.ok(near((await rowOf(pool, sid)).left_s, 12 * H - 60, 10), 'a minute old: not written');
    await move(pool, sid, { expiresS: 12 * H - 360 });
    const slid = await raw(app.base, 'GET', '/api/v1/me', { cookie: sid });
    assert.ok(near((await rowOf(pool, sid)).left_s, 12 * H, 10), 'six minutes old: moved to 12 h from now');
    assert.strictEqual(slid.setCookie, null);
    // requests arriving together write once (the statement moves the end only when it moves by more than 5 minutes)
    await move(pool, sid, { expiresS: 6 * H });
    let wrote = 0;
    const orig = pool.request.bind(pool);
    pool.request = () => { const r = orig(); const q = r.query.bind(r); r.query = async (text, ...a) => { const out = await q(text, ...a); if (/UPDATE s SET expires_utc/.test(text) && out.rowsAffected[0] > 0) wrote++; return out; }; return r; };
    await Promise.all(Array.from({ length: 6 }, () => raw(app.base, 'GET', '/api/v1/me', { cookie: sid })));
    pool.request = orig;
    assert.ok(near((await rowOf(pool, sid)).left_s, 12 * H, 10));
    assert.strictEqual(wrote, 1, 'six requests, one of them moved the end');
    // the 7-day end: the end moves up to it and not past it; after it the session is over whatever the row says
    await move(pool, sid, { createdS: -(7 * D) + H, expiresS: 1800 });
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 200);
    assert.ok(near((await rowOf(pool, sid)).left_s, H, 10), 'moved to login + 7 days, not to now + 12 h');
    let sent = 0;
    pool.request = () => { const r = orig(); const q = r.query.bind(r); r.query = (text, ...a) => { if (/UPDATE s SET expires_utc/.test(text)) sent++; return q(text, ...a); }; return r; };
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 200);
    pool.request = orig;
    assert.ok(near((await rowOf(pool, sid)).left_s, H, 10) && sent === 0, 'and at that end nothing more is even sent');
    await move(pool, sid, { createdS: -(7 * D) - 60, expiresS: H });
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 401, 'past 7 days');
    assert.strictEqual(await rowOf(pool, sid), undefined, 'and its row is removed');
    // idle end
    const idle = await signIn(app.base);
    await move(pool, idle, { expiresS: -5 });
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/summary', { cookie: idle })).status, 401);

    // a wall account: 30 days from its last use, no other end, its cookie sent again when the end moves (once a day)
    const c = await client(app.base);
    await c.post('/api/v1/admin/users', { login: 'wall1', role: 'wall', password: 'wall-password-123' });
    const w = await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'wall1', password: 'wall-password-123' }) });
    assert.match(w.setCookie, /Max-Age=34560000/);
    assert.ok(near((await rowOf(pool, w.cookie)).left_s, 30 * D));
    await move(pool, w.cookie, { createdS: -200 * D, expiresS: 10 * D });
    const again = await raw(app.base, 'GET', '/api/v1/summary', { cookie: w.cookie });
    assert.strictEqual(again.status, 200, 'a wall session 200 days old still works');
    assert.ok(near((await rowOf(pool, w.cookie)).left_s, 30 * D) && again.cookie === w.cookie, 'moved, and the same cookie sent again');
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/summary', { cookie: w.cookie })).setCookie, null, 'not on every poll');

    // 20 sessions per person: the least recently used one goes
    await c.post('/api/v1/admin/users', { login: 'many', role: 'viewer', password: 'many-password-123' });
    const first = await signIn(app.base, 'many', 'many-password-123'); const second = await signIn(app.base, 'many', 'many-password-123');
    await move(pool, first, { expiresS: 12 * H + 600 });   // used after the second one
    for (let i = 0; i < 19; i++) await signIn(app.base, 'many', 'many-password-123');
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE u.login = 'many'")).recordset[0].n, 20);
    assert.deepStrictEqual([(await raw(app.base, 'GET', '/api/v1/me', { cookie: first })).status, (await raw(app.base, 'GET', '/api/v1/me', { cookie: second })).status], [200, 401]);
    // signing in again in the same browser ends the session it had (one cookie, one session)
    const had = await signIn(app.base);
    const next = await raw(app.base, 'POST', '/api/v1/login', { cookie: had, body: JSON.stringify({ login: 'many', password: 'many-password-123' }) });
    assert.deepStrictEqual([next.status, await rowOf(pool, had), !!(await rowOf(pool, next.cookie))], [200, undefined, true]);
    // logout removes the row
    assert.strictEqual((await raw(app.base, 'POST', '/api/v1/logout', { cookie: first })).status, 200);
    assert.strictEqual(await rowOf(pool, first), undefined);

    // purge: rows that ended more than a day ago
    const old = await signIn(app.base); const recent = await signIn(app.base);
    await move(pool, old, { expiresS: -2 * D }); await move(pool, recent, { expiresS: -H });
    const out = await purge(pool, await settings(pool));
    assert.ok(out.app_session >= 1);
    assert.deepStrictEqual([await rowOf(pool, old), !!(await rowOf(pool, recent))], [undefined, true]);
  } finally { await app.close(); await pool.close(); }
});

test('Session: a user save ends sessions in its transaction; a wall account that gets another role needs a new password', { skip: skipNoDb }, async () => {
  const pool = await freshDb('session_save');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const count = async id => (await pool.request().input('u', sql.Int, id).query('SELECT COUNT(*) AS n FROM app_session WHERE user_id = @u')).recordset[0].n;
    const u = await c.post('/api/v1/admin/users', { login: 'u1', role: 'viewer', password: 'first-password-123' });
    await signIn(app.base, 'u1', 'first-password-123'); await signIn(app.base, 'u1', 'first-password-123');
    await c.put(`/api/v1/admin/users/${u.id}`, { role: 'operator' });
    assert.strictEqual(await count(u.id), 2, 'a role change keeps the sessions (the role is read on every request)');
    await c.put(`/api/v1/admin/users/${u.id}`, { password: 'second-password-123' });
    assert.strictEqual(await count(u.id), 0, 'a new password ends them');
    await signIn(app.base, 'u1', 'second-password-123');
    await c.put(`/api/v1/admin/users/${u.id}`, { disabled: true });
    assert.strictEqual(await count(u.id), 0, 'switched off: ended');

    const w = await c.post('/api/v1/admin/users', { login: 'w1', role: 'wall', password: 'wall-password-123' });
    const ws = await signIn(app.base, 'w1', 'wall-password-123');
    const e = await c.put(`/api/v1/admin/users/${w.id}`, { role: 'admin' }).then(() => null, x => x);
    assert.ok(e && e.status === 400 && e.body.fields.password, 'the password on the wall does not become an administrator password');
    const e2 = await c.put(`/api/v1/admin/users/${w.id}`, { role: 'admin', password: 'wall-password-123' }).then(() => null, x => x);
    assert.ok(e2 && e2.status === 400 && /must not be the one/.test(e2.body.fields.password[0]), 'nor when it is typed in again as the "new" one');
    assert.strictEqual((await c.put(`/api/v1/admin/users/${w.id}`, { password: 'wall-password-123' })).role, 'wall', 'a wall account may keep its password while it stays one');
    const ws2 = await signIn(app.base, 'w1', 'wall-password-123');
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: ws2 })).status, 200);
    await c.put(`/api/v1/admin/users/${w.id}`, { role: 'viewer', password: 'no-longer-on-the-wall-1' });
    assert.deepStrictEqual([(await raw(app.base, 'GET', '/api/v1/me', { cookie: ws })).status, (await raw(app.base, 'GET', '/api/v1/me', { cookie: ws2 })).status], [401, 401], 'the wall screens\' sessions are over');

    // a save that waited for its turn while its sender was demoted is not made
    await c.post('/api/v1/admin/users', { login: 'adm2', role: 'admin', password: 'second-admin-pw-1' });
    const a2 = await client(app.base, 'adm2', 'second-admin-pw-1');
    const holder = new sql.Transaction(pool); await holder.begin();
    await new sql.Request(holder).query("EXEC sp_getapplock @Resource = 'mmp_admin_save', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0");
    const waiting = a2.post('/api/v1/admin/targets', { name: 'made-after-demotion' }).then(() => 200, x => x.status);
    await sleep(300);
    await pool.request().query("UPDATE app_user SET role = 'viewer' WHERE login = 'adm2'");
    await holder.rollback();
    assert.strictEqual(await waiting, 403);
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM target WHERE name = 'made-after-demotion'")).recordset[0].n, 0);
  } finally { await app.close(); await pool.close(); }
});

test('Origin: a changing request is JSON from this origin, sent to a name this server has; ownership lost: nothing is changed', { skip: skipNoDb }, async () => {
  const pool = await freshDb('session_origin');
  let mine = true;
  const app = await startApp(pool, { api: { hosts: ['mmp.plant.example', ' MMP2.plant.example '], owner: () => mine } });
  try {
    const sid = await signIn(app.base);
    const host = new URL(app.base).host;
    const post = (headers, body) => fetch(`${app.base}/api/v1/logout`, { method: 'POST', headers: { cookie: 'mmp_sid=none', ...headers }, body });
    assert.strictEqual((await post({})).status, 415, 'no content type');
    // the path as the router reads it, not as it is spelled: an encoded spelling of the same route is checked the same
    assert.strictEqual((await fetch(`${app.base}/%61pi/v1/logout`, { method: 'POST', headers: { cookie: `mmp_sid=${sid}` } })).status, 415);
    assert.strictEqual((await fetch(`${app.base}/api/v1/%6cogout`, { method: 'POST', headers: { cookie: `mmp_sid=${sid}`, 'content-type': 'application/json', origin: 'http://other.example' }, body: '{}' })).status, 403);
    assert.strictEqual((await post({ 'content-type': 'text/plain' }, '{}')).status, 415, 'what a form of another page can send');
    assert.strictEqual((await post({ 'content-type': 'application/x-www-form-urlencoded' }, 'a=1')).status, 415);
    assert.strictEqual((await post({ 'content-type': 'application/json; charset=utf-8' }, '{}')).status, 200, 'JSON with a parameter');
    assert.strictEqual((await post({ 'content-type': 'application/json', origin: `http://${host}` }, '{}')).status, 200, 'this origin');
    assert.strictEqual((await post({ 'content-type': 'application/json', origin: `http://127.0.0.1:${Number(host.split(':')[1]) + 1}` }, '{}')).status, 403, 'another port of this machine');
    assert.strictEqual((await post({ 'content-type': 'application/json', origin: 'null' }, '{}')).status, 403);
    assert.strictEqual((await post({ 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }, '{}')).status, 403);
    assert.strictEqual((await post({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, '{}')).status, 403);
    assert.strictEqual((await post({ 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, '{}')).status, 200);
    // login is covered too (nobody is signed in to this server from another page's form)
    assert.strictEqual((await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) })).status, 415);
    // a preflight is not answered with permission
    const pre = await fetch(`${app.base}/api/v1/logout`, { method: 'OPTIONS', headers: { origin: 'http://other.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.ok(pre.status >= 400 && !pre.headers.get('access-control-allow-origin'));
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 200, 'none of the refused requests signed anybody out');

    // the name a request is sent to: an address, localhost, the machine's name, or one listed
    const get = hostHeader => new Promise((res, rej) => { const r = http.request(`${app.base}/api/v1/health`, { headers: { host: hostHeader } }, x => { x.resume(); x.on('end', () => res(x.statusCode)); }); r.on('error', rej); r.end(); });
    const port = host.split(':')[1];
    for (const h of [host, `localhost:${port}`, `[::1]:${port}`, '10.1.2.3', `${require('node:os').hostname()}:${port}`, `MMP.plant.example:${port}`, 'mmp2.plant.example']) assert.notStrictEqual(await get(h), 421, h);
    for (const h of ['rebind.attacker.example', `rebind.attacker.example:${port}`, `127.0.0.1.attacker.example:${port}`, 'mmp.plant.example.attacker.example']) assert.strictEqual(await get(h), 421, h);

    // the database is not known to be ours: reads go on, nothing is changed
    mine = false;
    await move(pool, sid, { expiresS: 6 * H });
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/summary', { cookie: sid })).status, 200);
    assert.ok(near((await rowOf(pool, sid)).left_s, 6 * H, 10), 'not even a session\'s end is moved');
    const gone = await signInWhile(app.base, () => { mine = true; }, () => { mine = false; });
    await move(pool, gone, { createdS: -8 * D });
    assert.deepStrictEqual([(await raw(app.base, 'GET', '/api/v1/me', { cookie: gone })).status, !!(await rowOf(pool, gone))], [401, true], 'a session past its end is refused, its row left for the owner of the database');
    const refused = await raw(app.base, 'POST', '/api/v1/logout', { cookie: sid });
    assert.deepStrictEqual([refused.status, refused.body.error], [503, 'storage_unavailable']);
    assert.strictEqual((await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) })).status, 503);
    mine = true;
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: sid })).status, 200, 'still signed in');
  } finally { await app.close(); await pool.close(); }
});

test('Password: the signed-in person changes their own — checked, limited, every other session ended, this browser gets a new one', { skip: skipNoDb }, async () => {
  const pool = await freshDb('session_pw');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const OLD = 'viewer-password-1'; const NEW = 'viewer-password-2';
    await c.post('/api/v1/admin/users', { login: 'v1', role: 'viewer', password: OLD });
    await c.post('/api/v1/admin/users', { login: 'w1', role: 'wall', password: 'wall-password-123' });
    const here = await signIn(app.base, 'v1', OLD); const other = await signIn(app.base, 'v1', OLD);
    const change = (cookie, b) => raw(app.base, 'POST', '/api/v1/me/password', { cookie, body: JSON.stringify(b) });
    assert.strictEqual((await change(null, { current_password: OLD, new_password: NEW })).status, 401);
    assert.strictEqual((await change(await signIn(app.base, 'w1', 'wall-password-123'), { current_password: 'wall-password-123', new_password: NEW })).status, 403, 'not a wall account');
    let r = await change(here, { current_password: OLD, new_password: 'short' });
    assert.ok(r.status === 400 && r.body.fields.new_password);
    r = await change(here, { current_password: OLD, new_password: OLD });
    assert.ok(r.status === 400 && r.body.fields.new_password, 'the same password');
    r = await change(here, { new_password: NEW });
    assert.ok(r.status === 400 && r.body.fields.current_password);
    r = await change(here, { current_password: 'not-the-password', new_password: NEW });
    assert.deepStrictEqual([r.status, r.body.error, !!r.body.fields.current_password], [400, 'wrong_password', true]);
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/me', { cookie: here })).status, 200, 'a wrong password changes nothing');

    r = await change(here, { current_password: OLD, new_password: NEW });
    assert.strictEqual(r.status, 200);
    assert.ok(r.cookie && r.cookie !== here, 'a new session for this browser');
    assert.deepStrictEqual([(await raw(app.base, 'GET', '/api/v1/me', { cookie: r.cookie })).status, (await raw(app.base, 'GET', '/api/v1/me', { cookie: here })).status, (await raw(app.base, 'GET', '/api/v1/me', { cookie: other })).status], [200, 401, 401],
      'the old cookie (and a copy of it) and the other sessions are over');
    assert.strictEqual((await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'v1', password: OLD }) })).status, 401);
    await signIn(app.base, 'v1', NEW);
    const audit = (await pool.request().query("SELECT action, actor, before_json, after_json FROM audit_log WHERE action LIKE 'password_change%' ORDER BY id")).recordset;
    assert.deepStrictEqual(audit.map(a => a.action), ['password_change_failed', 'password_change']);
    assert.ok(!JSON.stringify(audit).includes('viewer-password') && audit[1].before_json == null && audit[1].after_json == null, 'no values in the trail');

    // wrong current password five times: wait (the same counter as the sign-in, by account and source)
    const s2 = r.cookie;
    for (let i = 0; i < 5; i++) assert.strictEqual((await change(s2, { current_password: `wrong-${i}`, new_password: OLD })).status, 400);   // (the change that worked cleared the earlier failure)
    r = await change(s2, { current_password: NEW, new_password: OLD });
    assert.strictEqual(r.status, 429, 'even the right one now');
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  } finally { await app.close(); await pool.close(); }
});

test('Storage away: a signed-in screen gets 503, never 401, and goes on when the storage is back; the API pool is not the engine\'s', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('session_away');
  const proxy = dbProxy(); await proxy.up();
  const env = { MMP_DB_SERVER: '127.0.0.1', MMP_DB_PORT: String(proxy.port), MMP_DB_USER: 'sa', MMP_DB_PASSWORD: process.env.MMP_SA_PASSWORD, MMP_DB_TRUST_CERT: '1', MMP_DB_NAME: 'mmp_t_session_away' };
  const apiPool = await connect({ ...dbConfig(env), requestTimeout: 3000, connectionTimeout: 2000, pool: { max: 1, min: 0, acquireTimeoutMillis: 700 } }, { retries: 1 });
  const app = await startApp(pool, { api: { pool: apiPool } });
  try {
    const sid = await signIn(app.base);
    await proxy.down();
    const away = await raw(app.base, 'GET', '/api/v1/me', { cookie: sid });
    assert.deepStrictEqual([away.status, away.body.error], [503, 'storage_unavailable']);
    assert.ok(away.headers.get('retry-after'));
    assert.strictEqual((await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) })).status, 503, 'nor is a sign-in counted as a wrong password');
    assert.strictEqual(app.limiter.sizes().pair, 0);
    await proxy.up();
    let back = null;
    for (let i = 0; i < 40 && (!back || back.status !== 200); i++) { await sleep(250); back = await raw(app.base, 'GET', '/api/v1/me', { cookie: sid }); }
    assert.strictEqual(back.status, 200, 'the same session, when the storage is back');

    // the one API connection is taken by a slow read: a request waits its 700 ms for a connection and is told 503,
    // while the engine (its own pool) saves a cycle
    const slow = apiPool.request().query("WAITFOR DELAY '00:00:02'");
    await sleep(100);
    const t0 = Date.now();
    const [busy] = await Promise.all([raw(app.base, 'GET', '/api/v1/summary', { cookie: sid }), app.engine.runCycle()]);
    assert.deepStrictEqual([busy.status, busy.body.error], [503, 'storage_unavailable'], app.logLines.filter(l => /api_/.test(l)).join());
    assert.ok(Date.now() - t0 < 2500, 'refused by the wait for a connection, not by the slow read ending');
    assert.strictEqual(app.engine.health.lastSaveFailures, 0, 'the engine saved meanwhile');
    await slow;
  } finally { await app.close(); await apiPool.close(); await proxy.down(); await pool.close(); }
});

test('Summary: one computation at a time shared by the screens asking, never older than the request; each caller gets its own view', { skip: skipNoDb }, async () => {
  const pool = await freshDb('session_sum');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    await c.post('/api/v1/admin/boards', { uid: 'tiles-only', kind: 'board', title: 'Tiles', definition_json: { widgets: [{ id: 'a', kind: 'category_tiles' }] } });
    await c.post('/api/v1/admin/users', { login: 'w1', role: 'wall', password: 'wall-password-123', wall_board_uid: 'tiles-only' });
    const admin = await signIn(app.base); const wall = await signIn(app.base, 'w1', 'wall-password-123');
    await raw(app.base, 'GET', '/api/v1/summary', { cookie: wall });   // the wall's widget list is read once and kept
    let runs = 0; let active = 0; let most = 0;
    const orig = pool.request.bind(pool);
    pool.request = () => { const r = orig(); const q = r.query.bind(r); r.query = async (text, ...a) => { if (!/FROM heartbeat ORDER BY id DESC/.test(text)) return q(text, ...a); runs++; most = Math.max(most, ++active); try { return await q(text, ...a); } finally { active--; } }; return r; };
    for (const order of [[admin, wall], [wall, admin]]) {
      runs = 0; most = 0;
      const out = await Promise.all(Array.from({ length: 10 }, (_, i) => raw(app.base, 'GET', '/api/v1/summary', { cookie: order[i % 2] })));
      assert.ok(out.every(r => r.status === 200));
      assert.ok(runs >= 1 && runs < 10 && most === 1, `ten requests at once: ${runs} computation(s), ${most} at a time`);
      for (let i = 0; i < 10; i++) {
        const b = out[i].body; const isWall = order[i % 2] === wall;
        assert.deepStrictEqual([Array.isArray(b.tiles), 'red' in b, 'open_alerts' in b, 'restart_count' in b.platform, 'last_heartbeat_utc' in b.platform], isWall ? [true, false, false, false, true] : [true, true, true, true, true], `caller ${i}`);
      }
    }
    pool.request = orig;
    // never older than the request: a change made before asking is in the answer, also while another one is running
    // (the first computation has read its rows and is held before it answers; the change and the second request come then)
    let letGo; const held = new Promise(r => { letGo = r; }); let first = true; let read; const didRead = new Promise(r => { read = r; });
    pool.request = () => { const r = orig(); const q = r.query.bind(r); r.query = async (text, ...a) => { const out = await q(text, ...a); if (first && /FROM heartbeat ORDER BY id DESC/.test(text)) { first = false; read(); await held; } return out; }; return r; };
    const inFlight = raw(app.base, 'GET', '/api/v1/summary', { cookie: admin });
    await didRead;
    await orig().query("INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES ('k1', 1, 'open', SYSUTCDATETIME())");
    const after = raw(app.base, 'GET', '/api/v1/summary', { cookie: admin });
    await sleep(300);
    letGo();
    pool.request = orig;
    assert.deepStrictEqual([(await inFlight).body.open_alerts, (await after).body.open_alerts], [0, 1], 'the one that was running did not see it; the request that came after the change did');
  } finally { await app.close(); await pool.close(); }
});

test('Request time limit: a request that does not finish arriving is closed; one whose answer takes long is not', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('session_slow');
  const app = await startApp(pool, { api: { requestTimeoutMs: 1000 } });
  try {
    const port = Number(new URL(app.base).port);
    const closedAfter = bytes => new Promise(res => { const t0 = Date.now(); const s = net.connect(port, '127.0.0.1', () => s.write(bytes)); s.on('data', () => {}); s.on('error', () => {}); s.on('close', () => res(Date.now() - t0)); setTimeout(() => { s.destroy(); res(-1); }, 8000); });
    const head = await closedAfter('GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ');
    assert.ok(head >= 0 && head < 5000, `unfinished headers: closed after ${head} ms`);
    const body = await closedAfter('POST /api/v1/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"login":');
    assert.ok(body >= 0 && body < 5000, `unfinished body: closed after ${body} ms`);
    // an answer that takes longer than the limit still arrives (the limit is on the request arriving)
    const sid = await signIn(app.base);
    const orig = pool.request.bind(pool);
    pool.request = () => { const r = orig(); const q = r.query.bind(r); r.query = async (text, ...a) => { if (/FROM signal_category ORDER BY sort/.test(text)) await sleep(2500); return q(text, ...a); }; return r; };
    assert.strictEqual((await raw(app.base, 'GET', '/api/v1/admin/categories', { cookie: sid })).status, 200);
    pool.request = orig;
  } finally { await app.close(); await pool.close(); }
});

test('Login: a password reset that lands while the old password is being checked leaves no session', { skip: skipNoDb }, async () => {
  const pool = await freshDb('session_race');
  const { verifyPassword } = require('../src/server/auth');
  let during = null;
  const app = await startApp(pool, { api: { verify: async (pw, h) => { const ok = await verifyPassword(pw, h); if (during) { const f = during; during = null; await f(); } return ok; } } });
  try {
    const c = await client(app.base);
    const u = await c.post('/api/v1/admin/users', { login: 'race1', role: 'viewer', password: 'old-password-123' });
    during = () => c.put(`/api/v1/admin/users/${u.id}`, { password: 'new-password-123' });
    const r = await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'race1', password: 'old-password-123' }) });
    assert.deepStrictEqual([r.status, r.cookie], [401, null], 'the old password was right when it was checked, and is not any more');
    assert.strictEqual((await pool.request().input('u', sql.Int, u.id).query('SELECT COUNT(*) AS n FROM app_session WHERE user_id = @u')).recordset[0].n, 0);
    during = () => c.put(`/api/v1/admin/users/${u.id}`, { disabled: true });
    assert.strictEqual((await raw(app.base, 'POST', '/api/v1/login', { body: JSON.stringify({ login: 'race1', password: 'new-password-123' }) })).status, 401, 'switched off meanwhile');
    assert.strictEqual((await pool.request().input('u', sql.Int, u.id).query('SELECT COUNT(*) AS n FROM app_session WHERE user_id = @u')).recordset[0].n, 0);
  } finally { await app.close(); await pool.close(); }
});
