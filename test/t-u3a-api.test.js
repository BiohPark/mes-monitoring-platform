'use strict';
// U3a (server side): errors say which form field they are about; what a collected value would be under a signal's
// thresholds; the policy preview replays the collected values with the evaluator the engine uses; a request can set
// neither the password hash nor a version counter.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const bad = async (p, want) => { try { await p; } catch (e) { assert.strictEqual(e.status, want, e.message); return e.body; } assert.fail(`expected ${want}`); };

test('U3a API: a refused save names the fields; duplicates name the real key; hash and version cannot be sent', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u3a_fields');
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    let b = await bad(c.post('/api/v1/admin/sources', { source_type: 'http_check', name: '', interval_s: 0, config_json: { url: 'ftp://x', method: 'PUT', auth: { type: 'bearer', token_env: 'HOME' }, conditions: [{ field: 'nope', op: '==' }], values: { q: 'x' } } }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['config_json.auth.token_env', 'config_json.conditions', 'config_json.method', 'config_json.url', 'config_json.values', 'interval_s', 'name']);
    assert.ok(b.errors.length >= 7 && b.fields.name[0] === 'name is required');
    b = await bad(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 's', config_json: { server: '', database: 'd', user_env: 'MMP_SRC_U', password_env: 'MMP_SRC_P', port: 70000, query: 'DELETE x' } }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['config_json.port', 'config_json.query', 'config_json.server']);
    b = await bad(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 's', config_json: { server: 'x', database: 'd', user_env: 'MMP_SRC_U', query: 'SELECT 1 AS v' } }), 400);
    assert.deepStrictEqual(Object.keys(b.fields), ['config_json.password_env']);
    assert.deepStrictEqual(Object.keys((await bad(c.post('/api/v1/admin/channels', { name: 'c2', kind: 'log', group_wait_s: null }), 400)).fields), ['group_wait_s'], 'not a database error');
    b = await bad(c.post('/api/v1/admin/targets', { name: 'x'.repeat(129) }), 400);
    assert.match(b.fields.name[0], /at most 128/);
    const t = await c.post('/api/v1/admin/targets', { name: 't1' });
    assert.strictEqual(t.kind, 'system', 'a kind that was not given is the default, not a database error');
    assert.deepStrictEqual((await bad(c.post('/api/v1/admin/targets', { name: 't1' }), 400)).fields, { name: ['name already exists'] });
    const sig = await c.post('/api/v1/admin/signals', { name: 's1', category_id: cats.app, target_id: t.id, metric: 'm' });
    b = await bad(c.post('/api/v1/admin/signals', { name: 'other name', category_id: cats.app, target_id: t.id, metric: 'm' }), 400);
    assert.deepStrictEqual(Object.keys(b.fields), ['metric']); assert.match(b.errors[0], /category, target, metric and instance/);
    const pol = await c.post('/api/v1/admin/policies', { signal_id: sig.id, red_on: 10, version: 99 });
    assert.strictEqual(pol.version, 1, 'a version in the request is not taken');
    assert.deepStrictEqual(Object.keys((await bad(c.post('/api/v1/admin/policies', { signal_id: sig.id }), 400)).fields), ['signal_id']);
    b = await bad(c.post('/api/v1/admin/policies', { signal_id: 999999, enter_n: 0, direction: 'up' }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['direction', 'enter_n', 'signal_id']);
    assert.deepStrictEqual(Object.keys((await bad(c.post('/api/v1/admin/policies', { signal_id: 999999, exit_n: 0 }), 400)).fields).sort(), ['exit_n', 'signal_id']);
    // a port saved as digits in text (rows from before the check) can still be saved
    assert.strictEqual((await c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'text-port', config_json: { server: 'db', database: 'd', user_env: 'MMP_SRC_U', password_env: 'MMP_SRC_P', port: '1433', query: 'SELECT 1 AS v' } })).config_json.port, '1433');
    b = await bad(c.post('/api/v1/admin/maintenance', { name: 'w', reason: 'planned work', kind: 'weekly', weekdays: 0, local_start: '25:00', duration_min: 0, tz: 'Nowhere/X', scope: 'target', scope_id: 12345 }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['duration_min', 'local_start', 'scope_id', 'tz', 'weekdays']);
    b = await bad(c.post('/api/v1/admin/users', { login: 'bad login', role: 'x', password: 'short' }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['login', 'password', 'role']);
    // the hash column is not writable through the API
    const u = await c.post('/api/v1/admin/users', { login: 'ops', role: 'operator', password: 'operator-password-1' });
    const hash = async () => (await pool.request().query(`SELECT pw_hash FROM app_user WHERE id = ${u.id}`)).recordset[0].pw_hash;
    const h0 = await hash();
    await c.put(`/api/v1/admin/users/${u.id}`, { pw_hash: 'x', role: 'viewer' });
    assert.strictEqual(await hash(), h0);
    assert.strictEqual((await (await client(app.base, 'ops', 'operator-password-1')).get('/api/v1/me')).role, 'viewer');
    // the draft test answers the same shape
    b = await bad(c.post('/api/v1/admin/sources/test', { source_type: 'http_check', config_json: { url: 'nope' }, timeout_ms: 5 }), 400);
    assert.deepStrictEqual([Object.keys(b.fields).sort(), b.errors.length], [['config_json.url', 'timeout_ms'], 2]);
    assert.strictEqual((await bad(c.post('/api/v1/admin/sources/test', { source_type: 'http_check', config_json: { url: 'http://127.0.0.1:1/' }, source_id: 424242 }), 400)).errors[0], 'source_id does not exist');
  } finally { await app.close(); await pool.close(); }
});

test('U3a API: a test collection says what each value would be under the thresholds of the signals that read it', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u3a_would');
  const fake = createFakeTarget(); const port = await fake.listen();
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const cfg = { url: `http://127.0.0.1:${port}/health`, values: { queue: 'body.queue' } };
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h', interval_s: 3600, config_json: cfg });
    const t1 = await c.post('/api/v1/admin/targets', { name: 't1' }); const t2 = await c.post('/api/v1/admin/targets', { name: 't2', enabled: false });
    const a = await c.post('/api/v1/admin/signals', { name: 'A', category_id: cats.app, target_id: t1.id, metric: 'queue', source_id: src.id });
    const noPolicy = await c.post('/api/v1/admin/signals', { name: 'B', category_id: cats.db, target_id: t1.id, metric: 'queue', source_id: src.id });
    await c.post('/api/v1/admin/signals', { name: 'off', category_id: cats.os, target_id: t1.id, metric: 'queue', source_id: src.id, enabled: false });
    await c.post('/api/v1/admin/signals', { name: 'target off', category_id: cats.app, target_id: t2.id, metric: 'queue', source_id: src.id });
    await c.post('/api/v1/admin/signals', { name: 'other metric', category_id: cats.app, target_id: t1.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: a.id, direction: 'high', amber_on: 5, red_on: 50 });
    const q = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).queue;
    const want = q >= 50 ? 'red' : q >= 5 ? 'amber' : 'green';
    const saved = await c.post(`/api/v1/admin/diagnostics/sources/${src.id}/probe`, {});
    const row = saved.samples.find(x => x.metric === 'queue');
    assert.deepStrictEqual(row.would, [{ signal_id: a.id, name: 'A', state: want, default: false, held: false }, { signal_id: noPolicy.id, name: 'B', state: 'green', default: true, held: false }]);
    const draft = await c.post('/api/v1/admin/sources/test', { source_type: 'http_check', config_json: cfg, source_id: src.id });
    assert.deepStrictEqual(draft.samples.find(x => x.metric === 'queue').would.map(x => x.signal_id), [a.id, noPolicy.id]);
    const fresh = await c.post('/api/v1/admin/sources/test', { source_type: 'http_check', config_json: cfg });
    assert.ok(fresh.samples.every(x => x.would === undefined), 'a source that is not saved has no signals');
    // two samples with one metric name (the HTTP status, and a body value given the same name): the engine reads the
    // first, so only that one is judged
    const two = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'two', interval_s: 3600, config_json: { url: cfg.url, values: { status: 'body.queue' } } });
    const st = await c.post('/api/v1/admin/signals', { name: 'status', category_id: cats.app, target_id: t1.id, metric: 'status', source_id: two.id });
    await c.post('/api/v1/admin/policies', { signal_id: st.id, red_on: 100 });
    const both = (await c.post(`/api/v1/admin/diagnostics/sources/${two.id}/probe`, {})).samples.filter(x => x.metric === 'status');
    assert.deepStrictEqual(both.map(x => [x.value, (x.would || []).map(w => w.state)]), [[200, ['red']], [q, []]]);
    // a failure has no value to judge
    const down = await c.post('/api/v1/admin/sources/test', { source_type: 'http_check', config_json: { url: 'http://127.0.0.1:1/' }, source_id: src.id });
    assert.ok(down.samples.every(x => x.quality !== 'ok' && x.would === undefined));
  } finally { await app.close(); await fake.close(); await pool.close(); }
});

test('U3a API: the policy preview replays the collected values with the draft and with the saved thresholds', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u3a_preview');
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const t = await c.post('/api/v1/admin/targets', { name: 't' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'S', category_id: cats.app, target_id: t.id, metric: 'v' });
    const P = '/api/v1/admin/policies/preview';
    assert.deepStrictEqual(await c.post(P, { signal_id: sig.id, red_on: 10 }).then(x => [x.samples, x.draft, x.current, x.baseline, x.points]), [0, { amber: 0, red: 0 }, { amber: 0, red: 0 }, 'default', []]);
    // a hand-made history, one sample a minute: values, then a target failure, then quiet
    //            0  1  2   3   4   5  6  7   8   9  10  11 12 13    14    15    16 17
    const vals = [1, 1, 12, 12, 12, 1, 1, 12, 12, 1, 12, 6, 6, 6, 'tf', 'tf', 'tf', 1, 1, 'cf', 1];
    const now = Date.now();
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      await pool.request().input('s', sql.Int, sig.id).input('t', sql.DateTime2(3), new Date(now - (vals.length - i) * 60000)).input('v', sql.Float, typeof v === 'number' ? v : null).input('q', sql.TinyInt, v === 'tf' ? 1 : v === 'cf' ? 2 : 0)
        .query('INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, @t, 1, 1, @v, @q)');
    }
    // older than a day, and another meaning of the signal: neither is counted
    await pool.request().query(`INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${sig.id}, DATEADD(hour, -30, SYSUTCDATETIME()), 1, 1, 99, 0), (${sig.id}, DATEADD(minute, -5, SYSUTCDATETIME()), 1, 2, 99, 0)`);
    // enter 3, exit 2 (the defaults): red after 12,12,12 (once); 12,12 is not enough; the three target failures are red again
    let r = await c.post(P, { signal_id: sig.id, red_on: 10, amber_on: 5 });
    assert.deepStrictEqual([r.samples, r.truncated, r.draft, r.current, r.baseline, r.config_version], [vals.length, false, { amber: 1, red: 2 }, { amber: 0, red: 1 }, 'default', 1]);
    assert.strictEqual(r.points.length, vals.length); assert.deepStrictEqual(r.points.slice(13, 16).map(p => p[1]), [6, null, null]);
    // enter 2: 12,12 counts too; the boundary value counts only when inclusive
    r = await c.post(P, { signal_id: sig.id, red_on: 12, enter_n: 2, target_fail_state: 'amber' });
    assert.deepStrictEqual(r.draft, { amber: 1, red: 2 });
    r = await c.post(P, { signal_id: sig.id, red_on: 12, enter_n: 2, inclusive: false, target_fail_state: 'amber' });
    assert.deepStrictEqual(r.draft, { amber: 1, red: 0 });
    // a saved policy is the baseline, and the draft starts from it
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, red_on: 10, enter_n: 2 });
    r = await c.post(P, { signal_id: sig.id, amber_on: 5 });
    assert.deepStrictEqual([r.baseline, r.current.red, r.draft.red, r.draft.amber > 0], ['saved', 3, 3, true]);
    // refused like a save, for administrators only, and nothing is written
    const b = await bad(c.post(P, { signal_id: sig.id, enter_n: 0, amber_on: 20, red_on: 10 }), 400);
    assert.deepStrictEqual(Object.keys(b.fields).sort(), ['amber_on', 'enter_n']);
    await bad(c.post(P, { signal_id: 31337 }), 400);
    await c.post('/api/v1/admin/users', { login: 'view', role: 'viewer', password: 'viewer-password-1' });
    await bad((await client(app.base, 'view', 'viewer-password-1')).post(P, { signal_id: sig.id }), 403);
    assert.strictEqual((await c.get('/api/v1/admin/policies')).find(x => x.signal_id === sig.id).version, 1);
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'rag_policy'")).recordset[0].n, 1);
  } finally { await app.close(); await pool.close(); }
});
