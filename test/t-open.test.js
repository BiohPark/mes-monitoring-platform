'use strict';
// T-OPEN: register a dummy source, signal, policy and board widget through the admin API only.
// With no restart and no code change, the next cycle collects it and it shows on the summary and the board.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, stateOf, sleep, ADMIN_PW } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

test('T-OPEN: admin API registration is picked up by the next cycle', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open');
  const fake = createFakeTarget(); const port = await fake.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    await app.engine.runCycle();   // the engine is already running with nothing registered
    const t = await c.post('/api/v1/admin/targets', { name: 'dummy-target' });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'dummy-http', interval_s: 1, timeout_ms: 2000,
      config_json: { url: `http://127.0.0.1:${port}/health`, conditions: [{ field: 'body.status', op: '==', value: 'UP' }], values: { queue: 'body.queue' } } });
    const sig = await c.post('/api/v1/admin/signals', { name: 'Dummy queue', category_id: cats.app, target_id: t.id, metric: 'queue', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'high', amber_on: 50, red_on: 100, enter_n: 1, exit_n: 1 });
    await c.post('/api/v1/admin/boards', { uid: 'dummy-board', title: 'Dummy', definition_json: { widgets: [{ id: 'all', kind: 'signal_table', w: 12 }] } });

    const before = fake.hits;
    await app.engine.runCycle();
    assert.ok(fake.hits > before, 'collected in the next cycle');
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'green');

    const sum = await c.get('/api/v1/summary');
    const tile = sum.tiles.find(x => x.code === 'app');
    assert.strictEqual(tile.state, 'green');
    assert.strictEqual(tile.counts.green, 1);
    const board = await c.get('/api/v1/boards/dummy-board');
    assert.strictEqual(board.definition.widgets[0].kind, 'signal_table');
    assert.ok((await c.get('/api/v1/signals')).some(s => s.id === sig.id && s.state === 'green'));

    // a policy change also applies on the next cycle (no restart)
    fake.setMode('ok', 150);
    await c.put(`/api/v1/admin/policies/${(await c.get('/api/v1/admin/policies')).find(p => p.signal_id === sig.id).id}`, { red_on: 120 });
    await sleep(1100);   // interval_s = 1
    await app.engine.runCycle();
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'red');

    // audit trail for every change; validation rejects bad input
    const audit = await c.get('/api/v1/admin/audit');
    for (const e of ['target', 'source', 'signal', 'rag_policy', 'board']) assert.ok(audit.some(a => a.entity === e), `audit for ${e}`);
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'bad', config_json: { server: 'x', database: 'y', user_env: 'U', password_env: 'P', query: 'DELETE FROM t' } }), e => e.status === 400);
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'bad2', config_json: { url: `http://127.0.0.1:${port}/`, password: 'literal' } }), e => e.status === 400);
    await assert.rejects(c.post('/api/v1/admin/channels', { name: 'mail', kind: 'email', enabled: true }), e => e.status === 400);
  } finally { await app.close(); await fake.close(); await pool.close(); }
});

// Review fix 3: a session carries only who logged in. Role changes apply to existing sessions at once,
// a disabled account or a changed password ends them, and viewers cannot use the admin API.
test('T-OPEN: role change, disable and password change reach existing sessions', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open2');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const PW1 = 'ops-first-password-1', PW2 = 'ops-second-password-2';
    const u = await c.post('/api/v1/admin/users', { login: 'ops1', role: 'admin', password: PW1 });
    const old = await client(app.base, 'ops1', PW1);
    assert.ok(Array.isArray(await old.get('/api/v1/admin/users')), 'admin session works');

    await c.put(`/api/v1/admin/users/${u.id}`, { role: 'viewer' });
    await assert.rejects(old.get('/api/v1/admin/users'), e => e.status === 403, 'demoted: the old session lost admin at once');
    await assert.rejects(old.put('/api/v1/admin/settings/cycle_s', { value: '5' }), e => e.status === 403, 'viewer cannot change settings');
    await assert.rejects(old.post('/api/v1/admin/targets', { name: 'x' }), e => e.status === 403, 'viewer cannot create');
    assert.strictEqual((await old.get('/api/v1/me')).role, 'viewer');
    assert.ok((await old.get('/api/v1/summary')).tiles, 'viewer still reads');
    const viewer = await client(app.base, 'ops1', PW1);
    await assert.rejects(viewer.get('/api/v1/admin/audit'), e => e.status === 403, 'new viewer session: admin refused');

    await c.put(`/api/v1/admin/users/${u.id}`, { disabled: true });
    await assert.rejects(old.get('/api/v1/summary'), e => e.status === 401, 'disabled: session ended');
    await assert.rejects(viewer.get('/api/v1/summary'), e => e.status === 401);
    await assert.rejects(client(app.base, 'ops1', PW1), e => e.status === 401, 'disabled: cannot log in');

    await c.put(`/api/v1/admin/users/${u.id}`, { disabled: false, role: 'admin' });
    const s3 = await client(app.base, 'ops1', PW1);
    await c.put(`/api/v1/admin/users/${u.id}`, { password: PW2 });
    await assert.rejects(s3.get('/api/v1/summary'), e => e.status === 401, 'password changed: old session ended');
    assert.ok(Array.isArray(await (await client(app.base, 'ops1', PW2)).get('/api/v1/admin/users')), 'new password works');
    await assert.rejects(client(app.base, 'ops1', PW1), e => e.status === 401);
  } finally { await app.close(); await pool.close(); }
});

test('Login: limited by account and source — one source cannot lock an account for the others; counted before the check; bounded memory and audit', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('open_login');
  let checks = 0;
  const { verifyPassword } = require('../src/server/auth');
  const app = await startApp(pool, { api: { sourceOf: req => req.headers['x-src'] || 'a', verify: (pw, h) => { checks++; return verifyPassword(pw, h); },
    limiter: { max: 20, sweepAt: 10, limits: { source: [12, 60e3], spill: [6, 60e3], account: [8, 600e3] } }, auditPerMin: 12, kdfPerSource: 16 } });   // (the line's own limit per source has its test below)
  try {
    const post = (body, src = 'a') => fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-src': src }, body: JSON.stringify(body) });
    const audits = async (action = 'login_failed') => (await pool.request().input('a', sql.NVarChar(32), action).query('SELECT COUNT(*) AS n FROM audit_log WHERE action = @a')).recordset[0].n;
    for (const login of ['x'.repeat(65), 'y'.repeat(100000), '']) assert.strictEqual((await post({ login, password: 'p' })).status, 401);
    assert.strictEqual((await post({ login: 'admin', password: 'p'.repeat(2000) })).status, 401);
    assert.deepStrictEqual([await audits(), app.limiter.sizes().pair, checks], [0, 0, 0], 'what cannot be an account is not audited, remembered or checked');

    // a name that is no account: the same work as a real one (a dummy hash is checked), five failures, then wait
    for (let i = 0; i < 5; i++) assert.strictEqual((await post({ login: 'nobody', password: 'wrong' })).status, 401);
    assert.strictEqual(checks, 5);
    const sixth = await post({ login: 'nobody', password: 'wrong' });
    assert.strictEqual(sixth.status, 429, 'five failures in a minute: wait');
    assert.ok(Number(sixth.headers.get('retry-after')) >= 1 && Number(sixth.headers.get('retry-after')) <= 60);
    assert.strictEqual(checks, 5, 'a refused attempt checks no password');
    // the same account whatever its case or trailing blanks (as the database compares names)
    for (const login of ['NOBODY', 'Nobody ', 'nobody  ', '\uff4eobody']) assert.strictEqual((await post({ login, password: 'wrong' })).status, 429, login);   // (the last: a full-width n)
    assert.deepStrictEqual([await audits(), await audits('login_throttled')], [1, 1], 'nine attempts: one failure row and one "refused from here on" row');
    const row = (await pool.request().query("SELECT after_json FROM audit_log WHERE action = 'login_failed'")).recordset[0];
    assert.deepStrictEqual(JSON.parse(row.after_json), { source: 'a' });

    // another source is not refused, and the administrator signs in while someone else's guesses at that account are refused
    assert.strictEqual((await post({ login: 'nobody', password: 'wrong' }, 'b')).status, 401);
    for (let i = 0; i < 5; i++) assert.strictEqual((await post({ login: 'admin', password: 'guess-guess-guess' }, 'c')).status, 401);
    assert.strictEqual((await post({ login: 'Admin', password: ADMIN_PW }, 'c')).status, 429, 'from the guessing source even the right password waits');
    assert.strictEqual((await post({ login: 'admin', password: ADMIN_PW }, 'd')).status, 200, 'from anywhere else the account works');
    // a right password takes its count back: any number of sign-ins from one source
    for (let i = 0; i < 8; i++) assert.strictEqual((await post({ login: 'admin', password: ADMIN_PW }, 'd')).status, 200);

    // sent together: counted when they begin, so at most five reach the password check
    checks = 0;
    const burst = await Promise.all(Array.from({ length: 12 }, () => post({ login: 'admin', password: 'guess-guess-guess' }, 'e').then(r => r.status)));
    assert.deepStrictEqual([burst.filter(x => x === 401).length, burst.filter(x => x === 429).length, checks], [5, 7, 5]);
    assert.strictEqual((await pool.request().query(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login_failed' AND after_json LIKE '%"source":"e"%'`)).recordset[0].n, 1, 'failures that ended together still left their row');

    // one source, many names: the source is refused (12 failures here)
    let st = [];
    for (let i = 0; i < 14; i++) st.push((await post({ login: `name${i}`, password: 'w' }, 'f')).status);
    assert.deepStrictEqual([st.slice(0, 12).every(x => x === 401), st[12], st[13]], [true, 429, 429]);
    assert.strictEqual((await pool.request().query(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login_failed' AND after_json LIKE '%"source":"f"%'`)).recordset[0].n, 3, 'twelve names from one source: three failure rows, not twelve');

    // many sources guessing one account: said once (log and trail); the account still works from a source of its own
    assert.ok(app.logLines.some(l => /login_many_failures/.test(l)) && (await audits('login_many_failures')) === 1, 'admin had 5 + 5 failures from two sources (8 is the number here)');
    assert.strictEqual((await post({ login: 'admin', password: ADMIN_PW }, 'g')).status, 200);

    // memory: bounded. Full: the oldest entry that is not refusing makes room — a machine that did nothing wrong is
    // not turned away, and a name being refused is not pushed out
    st = [];
    for (let i = 0; i < 40; i++) st.push((await post({ login: `u${i}`, password: 'w' }, `s${i}`)).status);
    const sizes = app.limiter.sizes();
    assert.ok(sizes.pair <= 20 && sizes.source <= 20, JSON.stringify(sizes));
    assert.ok(st.every(x => x === 401), st.join(' '));
    assert.strictEqual((await post({ login: 'nobody', password: 'wrong' })).status, 429, 'a name being refused was not pushed out');
    // the trail: at most 12 rows a minute for failed sign-ins on the whole platform, and the log says rows were left out
    const total = (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('login_failed', 'login_throttled')")).recordset[0].n;
    assert.ok(total <= 12, `${total} rows`);
    assert.ok(app.logLines.some(l => /login_audit_suppressed/.test(l)));

    // a password login would refuse cannot be set
    app.limiter.clear();
    const c = await client(app.base);
    await assert.rejects(c.post('/api/v1/admin/users', { login: 'longpw', role: 'viewer', password: 'p'.repeat(1025) }), e => e.status === 400);
    assert.strictEqual((await c.post('/api/v1/admin/users', { login: 'maxpw', role: 'viewer', password: 'p'.repeat(1024) })).login, 'maxpw');
    assert.strictEqual((await post({ login: 'maxpw', password: 'p'.repeat(1024) })).status, 200);
    // a switched-off account: the same answer and the same work as a wrong password
    const off = await c.post('/api/v1/admin/users', { login: 'offuser', role: 'viewer', password: 'off-password-123', disabled: true });
    checks = 0;
    assert.deepStrictEqual([(await post({ login: off.login, password: 'off-password-123' }, 'h')).status, checks], [401, 1]);
  } finally { await app.close(); await pool.close(); }
});

test('Login: a line for the password checks — a few at a time, a short wait, the rest are told to come back', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open_kdf');
  let release; const hold = new Promise(r => { release = r; }); let started = 0;
  const app = await startApp(pool, { api: { sourceOf: req => req.headers['x-src'], kdfMax: 1, kdfQueue: 2, verify: async () => { started++; await hold; return false; } } });
  try {
    const post = i => fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-src': `s${i}` }, body: JSON.stringify({ login: `n${i}`, password: 'w' }) }).then(r => r.status);
    const first = [post(0), post(1), post(2)];
    await sleep(300);
    assert.strictEqual(started, 1, 'one check runs, two wait');
    assert.strictEqual(await post(3), 429, 'the line is full');
    assert.strictEqual(app.limiter.sizes().pair, 3, 'and the one turned away is not counted as a failure');
    release();
    assert.deepStrictEqual(await Promise.all(first), [401, 401, 401]);
  } finally { await app.close(); await pool.close(); }
});

test('Login: one source holds a few places in that line, not all of it', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open_kdf2');
  let release; const hold = new Promise(r => { release = r; });
  const app = await startApp(pool, { api: { sourceOf: req => req.headers['x-src'], kdfMax: 1, kdfQueue: 16, kdfPerSource: 3, verify: async () => { await hold; return false; } } });
  try {
    const post = (src, i) => fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-src': src }, body: JSON.stringify({ login: `n${i}`, password: 'w' }) }).then(r => r.status);
    const mine = [post('one', 0), post('one', 1), post('one', 2)];
    await sleep(300);
    assert.strictEqual(await post('one', 3), 429, 'the fourth from the same machine');
    const other = post('two', 4);
    await sleep(100);
    release();
    assert.deepStrictEqual([await Promise.all(mine), await other], [[401, 401, 401], 401], 'another machine still gets its turn');
    assert.strictEqual(await post('one', 5), 401, 'and the places come back');
  } finally { await app.close(); await pool.close(); }
});

test('Login limit (unit): places held while checked; a right password clears its pair but not the places of guesses still being checked', () => {
  const { createLimiter, sourceKey } = require('../src/server/loginlimit');
  let t = 0;
  const lim = createLimiter({ now: () => t });
  const who = { name: 'admin', source: 's' };
  const a = lim.begin(who).token; const g = [lim.begin(who).token, lim.begin(who).token, lim.begin(who).token, lim.begin(who).token];
  assert.strictEqual(lim.begin(who).refused, 'pair', 'five are being checked');
  lim.ok(a);   // the right password ends first
  assert.ok(lim.begin(who).token, 'its place is free again');
  assert.strictEqual(lim.begin(who).refused, 'pair', 'the four guesses still hold theirs');
  for (const x of g) lim.fail(x, 1);
  assert.strictEqual(lim.begin(who).refused, 'pair');
  lim.fail(a); lim.ok(g[0]); lim.release(g[1]);   // a token is settled once
  assert.strictEqual(lim.begin(who).refused, 'pair');
  t = 60e3;
  const again = lim.begin(who);
  assert.ok(again.token, 'a new window');
  lim.release(again.token);
  assert.deepStrictEqual(lim.sizes(), { pair: 0, source: 0, account: 1 }, 'nothing is kept for an attempt that was given back');
  // full of entries that cannot make room (each holds a place): what cannot be remembered shares the spill allowance
  const small = createLimiter({ now: () => t, max: 2, sweepAt: 0, limits: { spill: [2, 60e3] } });
  const h1 = small.begin({ name: 'a', source: '1' }).token;   // pair and source maps: one entry each
  const h2 = small.begin({ name: 'b', source: '2' }).token;   // both full now, every entry holding a place
  const s1 = small.begin({ name: 'c', source: '3' }); const s2 = small.begin({ name: 'd', source: '4' });
  assert.ok(s1.token && s2.token, 'two unremembered attempts are let through');
  assert.strictEqual(small.begin({ name: 'e', source: '5' }).refused, 'spill', 'the third is not');
  small.fail(h1); small.release(h2);
  assert.ok(small.begin({ name: 'e', source: '5' }).token, 'room again: the entry that only failed once made way');
  // audit rows: one per pair and window, three per source, whatever ends together
  const au = createLimiter({ now: () => t });
  const toks = Array.from({ length: 5 }, () => au.begin({ name: 'x', source: 'z' }).token);
  assert.deepStrictEqual(toks.map(k => au.fail(k).audit), [true, false, false, false, false]);
  assert.deepStrictEqual(['y1', 'y2', 'y3', 'y4'].map(n => au.fail(au.begin({ name: n, source: 'z' }).token).audit), [true, true, false, false], 'the source\'s third row and no more');
  assert.deepStrictEqual(['::ffff:10.0.0.7', '10.0.0.7', 'fe80::1%eth0', '2001:db8:1:2:3:4:5:6', '2001:db8::1', '::1', undefined].map(sourceKey),
    ['10.0.0.7', '10.0.0.7', 'fe80:0:0:0::/64', '2001:db8:1:2::/64', '2001:db8:0:0::/64', '0:0:0:0::/64', 'unknown']);
});
