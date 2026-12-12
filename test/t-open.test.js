'use strict';
// T-OPEN: register a dummy source, signal, policy and board widget through the admin API only.
// With no restart and no code change, the next cycle collects it and it shows on the summary and the board.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, sleep } = require('./helpers');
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

test('Login: a name longer than an account can be is refused without being remembered or audited; the throttle still works', { skip: skipNoDb }, async () => {
  const pool = await freshDb('open_login');
  const app = await startApp(pool, { api: { failsSweep: 10, failsMax: 20 } });
  try {
    const post = body => fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const audits = async () => (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login_failed'")).recordset[0].n;
    for (const login of ['x'.repeat(65), 'y'.repeat(100000), '']) assert.strictEqual((await post({ login, password: 'p' })).status, 401);
    assert.strictEqual((await post({ login: 'admin', password: 'p'.repeat(2000) })).status, 401);
    assert.strictEqual(await audits(), 0, 'nothing that cannot be an account reaches the audit trail');
    assert.deepStrictEqual([app.fails.size, app.userFails.size], [0, 0], 'nor the memory of failures');
    for (let i = 0; i < 5; i++) assert.strictEqual((await post({ login: 'nobody', password: 'wrong' })).status, 401);
    assert.strictEqual((await post({ login: 'nobody', password: 'wrong' })).status, 429, 'five failures in a minute: wait');
    assert.strictEqual(await audits(), 5);
    // the same account whatever its case or trailing blanks (as the database compares names)
    for (const login of ['NOBODY', 'Nobody ', 'nobody  ']) assert.strictEqual((await post({ login, password: 'wrong' })).status, 429, login);
    // many different names: the memory stays bounded, and the name being throttled is not pushed out to make room
    for (let i = 0; i < 60; i++) assert.strictEqual((await post({ login: `n${i}`, password: 'w' })).status, 401);
    assert.ok(app.fails.size <= 20, `remembered ${app.fails.size} names`);
    assert.strictEqual((await post({ login: 'nobody', password: 'wrong' })).status, 429, 'still throttled after 60 other names');
    // an account that exists is throttled even while the memory for unknown names is full
    assert.strictEqual(app.fails.size, 20);
    for (let i = 0; i < 5; i++) assert.strictEqual((await post({ login: 'admin', password: 'wrong-password' })).status, 401);
    assert.strictEqual((await post({ login: 'Admin', password: 'wrong-password' })).status, 429, 'a real account is counted whatever else is remembered');
    assert.strictEqual(app.fails.size, 20);
    app.userFails.clear();
    // a password login would refuse cannot be set
    const c = await client(app.base);
    await assert.rejects(c.post('/api/v1/admin/users', { login: 'longpw', role: 'viewer', password: 'p'.repeat(1025) }), e => e.status === 400);
    assert.strictEqual((await c.post('/api/v1/admin/users', { login: 'maxpw', role: 'viewer', password: 'p'.repeat(1024) })).login, 'maxpw');
    assert.strictEqual((await post({ login: 'maxpw', password: 'p'.repeat(1024) })).status, 200);
  } finally { await app.close(); await pool.close(); }
});
