'use strict';
// S1: business services and the systems they run on (service_target), several things measured by one metric (instance).
// The rules without a database; then an upgrade from the release before, a real query with a row for each drive, the
// buffer, maintenance of a service, a changed instance, the forms' API, the bundle, and the two presets about disks.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, ensureReader, runtimeLogin, dbProxy, dbEnv, sql, sleep, ADMIN_PW } = require('./helpers');
const { byTarget, servicesOf, withServices, instanceKey, instanceError, pickSample } = require('../src/server/services');
const { applies } = require('../src/server/maintenance');
const { DMV } = require('../src/server/presets');
const sqlc = require('../src/server/collectors/sql');
const { dbConfig, connect, migrate, migrationFiles, runtimeObjectAccess } = require('../src/server/db');
const { prepare } = require('../src/server/bundle');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const one = async (pool, text) => (await q(pool, text))[0];
const DB = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };

test('instanceKey: this table is stored in the keys of alerts and states — a change of it orphans every open one', () => {
  for (const [v, want] of [['C:', 'c:'], [' c: ', 'c:'], ['', ''], [null, ''], [undefined, ''], ['LOT-01', 'lot-01'], ['/data/Log', '/data/log'], ['1라인', '1라인'],
    ['1라인', '1라인'], ['Ｃ:', 'ｃ:'], ['É', 'é'], ['a  b', 'a  b'], [7, '7'], ['x　', 'x']]) assert.strictEqual(instanceKey(v), want, JSON.stringify(v));
  for (const v of ['', 'C:', '1라인', 'a b', '/', 'x'.repeat(64)]) assert.strictEqual(instanceError(v), null, v);
  for (const v of [null, 5, ' a', 'a ', 'a\nb', 'a\u0000b', 'a b', 'x'.repeat(65)]) assert.strictEqual(typeof instanceError(v), 'string', JSON.stringify(v));
});

test('servicesOf: a signal of its own service, or of every service its system is linked to', () => {
  const links = [{ service_group_id: 2, target_id: 10 }, { service_group_id: 1, target_id: 10 }, { service_group_id: 3, target_id: 11 }];
  const ix = byTarget(links);
  assert.deepStrictEqual(servicesOf({ target_id: 10, service_group_id: null }, ix), [1, 2], 'a shared system counts for both, the same order always');
  assert.deepStrictEqual(servicesOf({ target_id: 10, service_group_id: 2 }, ix), [2], 'one that names its service is not the other\'s');
  assert.deepStrictEqual(servicesOf({ target_id: 12, service_group_id: 9 }, ix), [9], 'a named service needs no link');
  assert.deepStrictEqual(servicesOf({ target_id: 12, service_group_id: null }, ix), [], 'on its own');
  const [shared, own, only] = withServices([{ id: 1, target_id: 10, service_group_id: null }, { id: 2, target_id: 10, service_group_id: 2 }, { id: 3, target_id: 11, service_group_id: null }], links);
  const window = g => ({ scope: 'service_group', scope_id: g });
  assert.deepStrictEqual([applies(window(1), shared), applies(window(2), shared)], [false, false], 'the maintenance of one service does not silence what another also runs on');
  assert.deepStrictEqual([applies(window(1), own), applies(window(2), own), applies(window(3), only), applies(window(1), only)], [false, true, true, false]);
});

test('pickSample: the signal\'s own row, or the reason there is none', () => {
  const pick = (samples, metric, instance = '') => { const x = pickSample(samples, { metric, instance }, 'sql_scan'); return x.reason_code || x.value; };
  const v = (metric, instance, value) => ({ metric, instance, value, quality: 'ok' });
  const lost = (metric, reason_code) => ({ metric, instance: null, value: null, quality: 'collector_fail', reason_code });
  const drives = [{ metric: 'row_count', value: 2, quality: 'ok' }, v('used', 'C:', 40), v('used', 'D:', 91)];
  assert.deepStrictEqual([pick(drives, 'used', 'c:'), pick(drives, 'used', 'D:'), pick(drives, 'used', 'E:'), pick(drives, 'used'), pick(drives, 'free', 'C:'), pick(drives, 'row_count')], [40, 91, 'instance_missing', 'instance_missing', 'sql_result_shape', 2]);
  // a row that could not be placed may have been the one that is missing — and says nothing about those that are there
  const some = [...drives, lost('used', 'sql_result_shape')];
  assert.deepStrictEqual([pick(some, 'used', 'C:'), pick(some, 'used', 'E:')], [40, 'sql_result_shape']);
  assert.strictEqual(pick([{ metric: 'row_count', value: 3, quality: 'ok' }, lost('used', 'sql_result_shape')], 'used', 'C:'), 'sql_result_shape', 'no such column: not a drive that is gone');
  assert.strictEqual(pick([{ metric: 'row_count', value: 0, quality: 'ok' }], 'used', 'C:'), 'instance_missing', 'a query that found nothing');
  assert.strictEqual(pick([{ metric: '*', value: null, quality: 'target_fail', reason_code: 'sql_conn_fail' }], 'used', 'C:'), 'sql_conn_fail');
});

test('An upgrade from the release before: open alerts, acknowledgements, states and maintenance go on, nothing is sent again', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const name = 'mmp_t_svc_up';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().batch(`IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}] END; CREATE DATABASE [${name}]`);
  await m.close();
  const pool = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: name }), { retries: 1 });
  let app = null; let rt = null;
  try {
    const files = migrationFiles();
    await migrate(pool, { files: files.filter(f => Number(f.name.slice(0, 3)) <= 3), grants: false });
    // three signals that are red and stay red: one alert open, one acknowledged, one under a maintenance window
    await pool.request().batch(`
      INSERT service_group (name) VALUES (N'line'); INSERT target (name) VALUES (N'web'), (N'app'), (N'db');
      INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) VALUES ('http_check', 'agentless', N'dead', N'{"url":"http://127.0.0.1:1/health"}', 1, 2000, 100, 1048576);
      INSERT signal (name, category_id, target_id, metric, source_id, service_group_id) SELECT t.name, (SELECT id FROM signal_category WHERE code = 'app'), t.id, 'up', (SELECT id FROM source), CASE WHEN t.name = N'db' THEN (SELECT id FROM service_group) END FROM target t WHERE t.name IN (N'web', N'app', N'db');
      INSERT rag_policy (signal_id, enter_n, exit_n) SELECT s.id, 1, 1 FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name IN (N'web', N'app', N'db');
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, ack_utc, ack_by, assignee) SELECT CONCAT(s.id, ':', s.target_id, ':', s.metric), s.id, CASE s.name WHEN N'app' THEN 'ack' ELSE 'open' END, 'http_conn_fail', DATEADD(minute, -30, SYSUTCDATETIME()),
        CASE s.name WHEN N'app' THEN SYSUTCDATETIME() END, CASE s.name WHEN N'app' THEN N'admin' END, CASE s.name WHEN N'app' THEN N'admin' END FROM signal s WHERE s.name IN (N'web', N'app', N'db');
      INSERT notify_outbox (alert_id, kind, payload_json, state, done_utc) SELECT id, 'alert_open', N'{}', 'sent', SYSUTCDATETIME() FROM alert;
      INSERT signal_state (signal_id, state, since_utc, eval_key, raw_state, raw_since_utc, last_quality) SELECT s.id, 'red', DATEADD(minute, -30, SYSUTCDATETIME()), CONCAT(s.id, ':', s.target_id, ':', s.metric, '#v', s.config_version), 'red', DATEADD(minute, -30, SYSUTCDATETIME()), 'target_fail' FROM signal s WHERE s.name IN (N'web', N'app', N'db');
      INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, created_by) SELECT N'work', 'service_group', id, 'once', DATEADD(hour, -1, SYSUTCDATETIME()), DATEADD(hour, 1, SYSUTCDATETIME()), N'admin' FROM service_group;`);
    const alerts = () => q(pool, 'SELECT id, dedup_key, status, ack_by, assignee, repeat_count, resolved_reason FROM alert WHERE signal_id IN (SELECT signal_id FROM rag_policy) ORDER BY id');
    const before = { alerts: await alerts(), out: (await one(pool, 'SELECT COUNT(*) AS n FROM notify_outbox')).n, version: (await one(pool, 'SELECT MAX(config_version) AS v FROM signal')).v };
    assert.strictEqual(before.alerts.length, 3);

    await migrate(pool, { files });
    // (under the login a site runs it with: what the upgrade granted is enough, and is what a start asks for)
    rt = await (await runtimeLogin('svc_up', name)).pool();
    assert.deepStrictEqual(await runtimeObjectAccess(rt), { missing: [], denied: [] });
    app = await startApp(rt);
    await app.engine.runCycle({ force: true });

    assert.deepStrictEqual(await alerts(), before.alerts, 'the same alerts, under the same keys');
    assert.strictEqual((await one(pool, "SELECT COUNT(*) AS n FROM notify_outbox WHERE alert_id IN (SELECT id FROM alert WHERE signal_id IN (SELECT signal_id FROM rag_policy))")).n, 3, 'nothing is sent again');
    assert.strictEqual((await one(pool, 'SELECT MAX(config_version) AS v FROM signal')).v, before.version);
    const shown = Object.fromEntries((await q(pool, 'SELECT s.name, st.state, st.raw_state, st.hold_kind, DATEDIFF(minute, st.raw_since_utc, SYSUTCDATETIME()) AS min FROM signal s JOIN signal_state st ON st.signal_id = s.id JOIN rag_policy p ON p.signal_id = s.id JOIN target t ON t.id = s.target_id WHERE t.name <> N\'platform\'')).map(r => [r.name, [r.state, r.raw_state, r.hold_kind, r.min >= 29]]));
    assert.deepStrictEqual(shown, { web: ['red', 'red', null, true], app: ['red', 'red', null, true], db: ['gray', 'red', 'maintenance', true] });
  } finally { if (app) await app.close(); if (rt) await rt.close(); await pool.close(); }
});

// a table the test writes to stands for what the server's query returns; the source reads it with the read-only login
async function drives(name, opts = {}) {
  const env = await ensureReader(name);
  const direct = await freshDb(name);
  const R = env.MMP_SRC_READER_USER;
  await direct.request().batch(`CREATE TABLE dbo.vols (volume nvarchar(200) NULL, used float NULL); CREATE USER ${R} FOR LOGIN ${R}; GRANT SELECT ON dbo.vols TO ${R};`);
  const pool = opts.pool ? await opts.pool() : direct;
  const app = await startApp(pool, { env });
  const c = await client(app.base); const cats = await catIds(c);
  const src = await c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'disks', interval_s: 10, timeout_ms: 3000, max_rows: 50,
    config_json: { ...DB, database: `mmp_t_${name}`, query: 'SELECT volume, used FROM dbo.vols', values: { used: 'used' }, instance_column: 'volume' } });
  const tg = await c.post('/api/v1/admin/targets', { name: 'db1' });
  const mk = async (instance, extra = {}) => {
    const s = await c.post('/api/v1/admin/signals', { name: `disk ${instance}`, category_id: cats.db, target_id: tg.id, metric: 'used', instance, source_id: src.id, ...extra });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, amber_on: 80, red_on: 90, enter_n: 1, exit_n: 1 });
    return s;
  };
  const rows = async list => { await direct.request().query('DELETE dbo.vols'); for (const [v, u] of list) await direct.request().input('v', sql.NVarChar(200), v).input('u', sql.Float, u).query('INSERT dbo.vols VALUES (@v, @u)'); };
  const cyc = () => app.engine.runCycle({ force: true });
  const st = async id => { const s = await stateOf(direct, id); return s.state === 'gray' ? `gray/${s.last_reason_code}` : s.state; };
  return { env, direct, app, c, cats, src, tg, mk, rows, cyc, st, close: async () => { await app.close(); if (pool !== direct) await pool.close(); await direct.close(); } };
}

test('One query, a signal for each drive: each is judged on its own row, and only the one whose row is wrong is unknown', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await drives('svc_rows');
  try {
    const C = await t.mk('C:'); const D = await t.mk('D:'); const L = await t.mk('1라인');
    const all = async () => [await t.st(C.id), await t.st(D.id), await t.st(L.id)];
    await t.rows([['C:', 10], ['D:', 95], ['1라인', 85]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['green', 'red', 'amber'], 'not mixed up');
    await t.rows([['1라인', 5], ['d:', 95], ['c:', 85]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['amber', 'red', 'green'], 'another order, another letter case: the same drives');
    const al = await q(t.direct, "SELECT dedup_key, status FROM alert WHERE dedup_key LIKE '%:used:%'");
    assert.deepStrictEqual(al, [{ dedup_key: `${D.id}:${t.tg.id}:used:d:`, status: 'open' }], 'one alert, of that drive');
    await t.rows([['C:', 10], ['1라인', 5]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['green', 'gray/instance_missing', 'green'], 'a drive that is gone is not known to be well');
    await t.rows([['C:', 10], ['D:', 20], ['d:', 99], ['1라인', 5]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['green', 'gray/sql_result_shape', 'green'], 'two rows of one drive: which one is meant is not known');
    await t.rows([['C:', 10], [null, 99], ['1라인', 5]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['green', 'gray/sql_result_shape', 'green'], 'a row without a name may be the missing one');
    await t.rows([['C:', null], ['D:', 20], ['1라인', 5]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['gray/sql_result_shape', 'green', 'green'], 'a NULL value is no measurement of that drive');
    await t.rows([]); await t.cyc();
    assert.deepStrictEqual(await all(), ['gray/instance_missing', 'gray/instance_missing', 'gray/instance_missing']);
    // the column is written wrongly in the configuration: an answer nobody can read, not drives that are gone
    await t.rows([['C:', 10], ['D:', 20], ['1라인', 5]]);
    await t.c.put(`/api/v1/admin/sources/${t.src.id}`, { config_json: { ...JSON.parse((await one(t.direct, `SELECT config_json FROM source WHERE id = ${t.src.id}`)).config_json), instance_column: 'volum' } });
    await t.cyc();
    assert.deepStrictEqual(await all(), ['gray/sql_result_shape', 'gray/sql_result_shape', 'gray/sql_result_shape']);

    // the test of a source says what each row was, and what the signal of that row would show
    const probe = await t.c.post(`/api/v1/admin/diagnostics/sources/${t.src.id}/probe`, {});
    assert.deepStrictEqual(probe.samples.filter(x => x.metric === 'used').map(x => [x.instance, x.reason_code]), [[null, 'sql_result_shape']], 'said once, not once a row');
    assert.deepStrictEqual(probe.missing.map(x => [x.signal_id, x.reason_code]), [C, D, L].map(x => [x.id, 'sql_result_shape']), 'and what it means: these have no value');
    // a signal the answer has nothing for is named; of a long answer the rows a signal reads are not cut off, also a wrong one
    await t.c.put(`/api/v1/admin/sources/${t.src.id}`, { max_rows: 1000, config_json: { ...JSON.parse((await one(t.direct, `SELECT config_json FROM source WHERE id = ${t.src.id}`)).config_json), instance_column: 'volume' } });
    const long = async () => { const r = await t.c.post(`/api/v1/admin/diagnostics/sources/${t.src.id}/probe`, {}); return [r.samples.length, r.more, r.samples.filter(x => ['C:', 'D:'].includes(x.instance)).map(x => [x.instance, x.reason_code, (x.would || []).map(w => w.state).join()]), (r.missing || []).map(x => [x.signal_id, x.instance, x.reason_code])]; };
    await t.direct.request().query("DELETE dbo.vols; INSERT dbo.vols SELECT TOP 250 CONCAT('v', RIGHT(CONCAT('00', ROW_NUMBER() OVER (ORDER BY object_id)), 3)), 1 FROM sys.all_objects; INSERT dbo.vols VALUES ('x C:', 1), ('C:', NULL), ('D:', 95)");
    assert.deepStrictEqual(await long(), [202, 52, [['C:', 'sql_result_shape', ''], ['D:', null, 'red']], [[C.id, 'C:', 'sql_result_shape'], [L.id, '1라인', 'instance_missing']]], 'without a value: nothing there, or nothing that is a number');
    // too much for one answer: refused whole
    const many = await sqlc.collect({ ...DB, query: 'SELECT TOP 300 CAST(object_id AS varchar(20)) AS i, CAST(1 AS float) AS v FROM sys.all_objects', instance_column: 'i', values: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`m${i}`, 'v'])) }, { env: t.env, timeout_ms: 5000, max_rows: 1000, max_bytes: 1048576 });
    assert.deepStrictEqual(many.map(x => [x.metric, x.reason_code]), [['*', 'sql_row_limit']]);
  } finally { await t.close(); }
});

test('Rows of drives collected while the storage was away are stored under their own signals', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const px = dbProxy(); const port = await px.up();
  const t = await drives('svc_buf', { pool: () => connect({ ...dbConfig({ ...dbEnv(), MMP_DB_PORT: String(port), MMP_DB_NAME: 'mmp_t_svc_buf' }), connectionTimeout: 2000, requestTimeout: 5000 }, { retries: 1 }) });
  try {
    const C = await t.mk('C:'); const D = await t.mk('D:');
    await t.rows([['C:', 1], ['D:', 95]]); await t.cyc();
    await px.down();
    await t.rows([['D:', 96], ['C:', 2]]); await t.cyc();
    await t.rows([['C:', 3]]); await t.cyc();
    await px.up();
    for (let i = 0; i < 20 && (await one(t.direct, `SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = ${C.id}`)).n < 3; i++) { await t.cyc(); await sleep(200); }
    const raw = async id => (await q(t.direct, `SELECT TOP 3 value, quality, reason_code FROM sample_raw WHERE signal_id = ${id} ORDER BY ingest_seq`)).map(r => r.reason_code || r.value);
    assert.deepStrictEqual([await raw(C.id), await raw(D.id)], [[1, 2, 3], [95, 96, 'instance_missing']]);
  } finally { await t.close(); await px.down().catch(() => {}); }
});

test('Services through the API: links, a shared system in maintenance, an instance that changes, what is refused', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await drives('svc_api');
  try {
    const { c } = t; const A = '/api/v1/admin';
    const refused = async (p, re) => assert.rejects(p, e => (e.status === 400 || e.status === 409) && re.test(JSON.stringify(e.body)));
    const make = await c.post(`${A}/service_groups`, { name: 'Production', contact: 'MES desk, ext. 100' });
    const move = await c.post(`${A}/service_groups`, { name: 'Transport' });
    assert.strictEqual((await c.get(`${A}/service_groups`)).find(x => x.id === make.id).contact, 'MES desk, ext. 100');
    await refused(c.put(`${A}/service_groups/${make.id}`, { contact: 'a\nb' }), /contact/);
    assert.strictEqual((await c.put(`${A}/service_groups/${make.id}`, { contact: '' })).contact, null);
    const l1 = await c.post(`${A}/service_targets`, { service_group_id: make.id, target_id: t.tg.id, role: 'db' });
    const l2 = await c.post(`${A}/service_targets`, { service_group_id: move.id, target_id: t.tg.id });
    assert.deepStrictEqual([l1.role, l2.role, l2.enabled], ['db', 'other', true]);
    await refused(c.post(`${A}/service_targets`, { service_group_id: make.id, target_id: t.tg.id }), /already belongs/);
    await refused(c.post(`${A}/service_targets`, { service_group_id: make.id, target_id: 99999 }), /target/);
    await refused(c.post(`${A}/service_targets`, { service_group_id: make.id, target_id: t.tg.id, role: 'nope' }), /role/);

    // an instance where the source gives one value, none where it gives a value for each row
    await refused(t.mk(''), /instance is required/);
    await refused(t.mk(' C:'), /blank/);
    const C = await t.mk('C:'); const D = await t.mk('D:', { service_group_id: move.id });
    await refused(t.mk('c:'), /already exists/);
    await refused(c.post(`${A}/signals`, { name: 'x', category_id: t.cats.db, target_id: t.tg.id, metric: 'row_count', instance: 'C:', source_id: t.src.id }), /instance must be empty/);

    // maintenance of a service: what the other service also runs on goes on being watched
    await t.rows([['C:', 95], ['D:', 95]]); await t.cyc();
    assert.deepStrictEqual([await t.st(C.id), await t.st(D.id)], ['red', 'red']);
    const w = await c.post(`${A}/maintenance`, { name: 'patch', reason: 'monthly patch', scope: 'service_group', scope_id: make.id, kind: 'once', start_utc: new Date(Date.now() - 60e3).toISOString(), end_utc: new Date(Date.now() + 3600e3).toISOString() });
    await t.cyc();
    const held = async () => (await q(t.direct, `SELECT signal_id FROM signal_state WHERE hold_kind = 'maintenance' ORDER BY signal_id`)).map(r => r.signal_id);
    assert.deepStrictEqual(await held(), []);
    // the other service has the system no more: now it is this service's alone, and held — the other's own signal is not
    await c.put(`${A}/service_targets/${l2.id}`, { enabled: false }); await t.cyc();
    assert.deepStrictEqual(await held(), [C.id]);
    await c.put(`${A}/service_targets/${l2.id}`, { enabled: true }); await t.cyc();
    assert.deepStrictEqual(await held(), []);
    await c.put(`${A}/maintenance/${w.id}`, { enabled: false }); await t.cyc();

    // another instance is another thing: its alert closes, its past does not go on under the new name; a letter case is none
    const openOf = async id => (await q(t.direct, `SELECT dedup_key, resolved_reason FROM alert WHERE signal_id = ${id} ORDER BY id`)).map(a => [a.dedup_key.split(':used:')[1], a.resolved_reason]);
    const version = async id => (await one(t.direct, `SELECT config_version AS v FROM signal WHERE id = ${id}`)).v;
    const v0 = await version(D.id);
    await c.put(`${A}/signals/${D.id}`, { instance: 'd:' }); assert.strictEqual(await version(D.id), v0);
    const listed = async id => { const r = (await c.get('/api/v1/signals')).find(x => x.id === id); return [r.state, r.gray_kind, r.last_reason_code, r.raw_state, r.last_value, r.value_current, r.since_utc && 'since', r.alert && r.alert.status]; };
    assert.deepStrictEqual(await listed(D.id), ['red', null, null, null, 95, true, 'since', 'open']);
    await c.put(`${A}/signals/${D.id}`, { instance: 'E:' }); assert.strictEqual(await version(D.id), v0 + 1);
    // (before the engine's next cycle too: what was red was the other drive)
    assert.deepStrictEqual(await listed(D.id), ['gray', 'unknown', 'key_changed', null, null, false, null, null]);
    assert.ok((await c.get('/api/v1/signals')).every(r => !('eval_key' in r) && !('config_version' in r)));
    await t.cyc();
    assert.deepStrictEqual([await openOf(D.id), await t.st(D.id)], [[['d:', 'key_changed']], 'gray/instance_missing']);
    // another category: what a failure counts for can be another thing — judged anew, from the next value on
    const vc = await version(C.id); await c.put(`${A}/signals/${C.id}`, { category_id: t.cats.app });
    assert.deepStrictEqual([await version(C.id), (await listed(C.id)).slice(0, 3)], [vc + 1, ['gray', 'unknown', 'key_changed']]);
    await t.cyc();
    assert.deepStrictEqual([await version(C.id), await t.st(C.id), (await listed(C.id))[0]], [vc + 1, 'red', 'red']);

    // the runtime login changes a link and cannot delete one
    const rt = await runtimeLogin('svc_api', 'mmp_t_svc_api'); const p = await rt.pool();
    try {
      await p.request().query(`UPDATE service_target SET enabled = 1 WHERE id = ${l1.id}`);
      await assert.rejects(p.request().query(`DELETE service_target WHERE id = ${l1.id}`), e => e.number === 229);
    } finally { await p.close(); }

    // the bundle: out, and in again — the same, also after someone wrote the drive in the other case
    await c.put(`${A}/service_groups/${make.id}`, { contact: 'MES desk' });
    const b = await c.post(`${A}/config/export`, {});
    assert.strictEqual(b.requires_schema, 4);
    assert.deepStrictEqual(b.service_targets.map(x => [x.service_group, x.target, x.role, x.enabled]), [['Production', 'db1', 'db', true], ['Transport', 'db1', 'other', true]]);
    assert.deepStrictEqual(b.signals.filter(s => s.metric === 'used').map(s => s.instance).sort(), ['C:', 'E:']);
    for (const s of b.signals) if (s.instance === 'C:') s.instance = 'c:';
    b.service_groups.find(g => g.name === 'Transport').contact = '';   // (none, as it is stored)
    const plan = await c.post(`${A}/config/preview`, { bundle: b, mode: 'update' });
    assert.deepStrictEqual([plan.ok, plan.plan.filter(x => x.action === 'create')], [true, []], JSON.stringify(plan).slice(0, 900));
    assert.deepStrictEqual(plan.plan.filter(x => x.action === 'update'), [], 'the same drives');
    // a bundle made when POST was allowed: said before anything is written, at the source it is in
    const old = { mmp_bundle: 1, sources: [{ name: 'page', source_type: 'http_check', interval_s: 30, config_json: { url: 'http://web.plant.example/health', method: 'POST', body: '{}' } }] };
    const no = await c.post(`${A}/config/preview`, { bundle: old, mode: 'update' });
    assert.strictEqual(no.ok, false); assert.match(JSON.stringify(no), /page.*method must be GET or HEAD/);
  } finally { await t.close(); }
});

// A collection waits for a row another session holds; what is saved meanwhile is there when it is judged.
async function whileCollecting(t, rows, save) {
  const tx = new sql.Transaction(t.direct); await tx.begin();
  let cycle;
  try {
    await new sql.Request(tx).query(`DELETE dbo.vols; INSERT dbo.vols VALUES ${rows}`);
    cycle = t.cyc();
    const waits = "SELECT COUNT(*) AS n FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND wait_type LIKE 'LCK%' AND database_id = DB_ID()";
    for (let i = 0; i < 100 && !(await one(t.direct, waits)).n; i++) await sleep(20);
    await save();
  } finally { await tx.commit(); }
  await cycle;
}
// holds the storage lock (as a cycle at work does) while fn runs; waits: how many ask for it meanwhile
const waitsForLock = async pool => (await one(pool, "SELECT COUNT(*) AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()")).n;
async function withStorageLock(pool, fn) {
  const tx = new sql.Transaction(pool); await tx.begin();
  try {
    await new sql.Request(tx).query("DECLARE @r int; EXEC @r = sp_getapplock @Resource = 'mmp_storage_writer', @LockMode = 'Exclusive', @LockTimeout = 5000; IF @r < 0 THROW 50000, 'lock', 1");
    await fn(() => new sql.Request(tx));
  } finally { await tx.commit(); }
}
test('Saved while a collection is on its way — a window, a system that got its own service, a hold — nothing opens against it', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await drives('svc_race');
  try {
    const { c } = t; const A = '/api/v1/admin';
    const make = await c.post(`${A}/service_groups`, { name: 'Production' }); const move = await c.post(`${A}/service_groups`, { name: 'Transport' });
    await c.post(`${A}/service_targets`, { service_group_id: make.id, target_id: t.tg.id, role: 'db' });
    const l2 = await c.post(`${A}/service_targets`, { service_group_id: move.id, target_id: t.tg.id });
    await c.post(`${A}/maintenance`, { name: 'patch', reason: 'monthly patch', scope: 'service_group', scope_id: make.id, kind: 'once', start_utc: new Date(Date.now() - 60e3).toISOString(), end_utc: new Date(Date.now() + 3600e3).toISOString() });
    const other = { service_group_id: move.id };   // (not under that window, whatever happens to the link)
    const C = await t.mk('C:'); const D = await t.mk('D:', other); const E = await t.mk('E:', other); const F = await t.mk('F:', other);
    const all = async () => Promise.all([C, D, E, F].map(x => t.st(x.id)));
    await t.rows([['C:', 1], ['D:', 1], ['E:', 1], ['F:', 1]]); await t.cyc();
    assert.deepStrictEqual(await all(), ['green', 'green', 'green', 'green']);
    await whileCollecting(t, "('C:', 95), ('D:', 95), ('E:', 95), ('F:', 95)", async () => {
      await c.put(`${A}/service_targets/${l2.id}`, { enabled: false });
      await c.post('/api/v1/maintenance/quick', { scope: 'signal', scope_id: D.id, minutes: 30, reason: 'disk swap' });
      await c.put(`${A}/signals/${E.id}`, { hold_reason: 'being moved' });
    });
    const rows = await q(t.direct, 'SELECT signal_id AS id, state, hold_kind, raw_state, hold_window_id FROM signal_state WHERE signal_id IN (SELECT signal_id FROM rag_policy WHERE red_on = 90)');
    assert.deepStrictEqual(rows.map(r => [r.id, r.state, r.hold_kind, r.raw_state, r.hold_window_id != null]), [[C.id, 'gray', 'maintenance', 'red', true], [D.id, 'gray', 'maintenance', 'red', true], [E.id, 'gray', 'hold', 'red', false], [F.id, 'red', null, 'red', false]]);
    assert.deepStrictEqual((await q(t.direct, "SELECT signal_id FROM alert WHERE dedup_key LIKE '%:used:%'")).map(a => a.signal_id), [F.id], 'one alert, of the one nobody held');
    assert.strictEqual((await one(t.direct, `SELECT COUNT(*) AS n FROM notify_outbox WHERE alert_id IN (SELECT id FROM alert WHERE signal_id <> ${F.id} AND dedup_key LIKE '%:used:%')`)).n, 0);
    // under a hold it is the raw state that is another drive's
    await c.put(`${A}/signals/${E.id}`, { instance: 'G:' });
    const e = (await c.get('/api/v1/signals')).find(x => x.id === E.id);
    assert.deepStrictEqual([e.state, e.hold_kind, e.raw_state, e.last_value], ['gray', 'hold', 'gray', null]);
    // the same where alerts are listed, and where a window says what its end will bring
    const said = async () => { const a = (await c.get('/api/v1/alerts')).find(x => x.signal_id === F.id); const w = (await c.get('/api/v1/maintenance')).windows.find(x => x.name === 'patch'); return [a.state, a.gray_kind, w.will_alert]; };
    assert.deepStrictEqual(await said(), ['red', null, 1]);
    for (const [x, drive] of [[C, 'C'], [F, 'F']]) await c.put(`${A}/signals/${x.id}`, { instance: `${drive}2:` });
    assert.deepStrictEqual(await said(), ['gray', 'unknown', 0]);
    for (const [x, drive] of [[C, 'C'], [F, 'F']]) await c.put(`${A}/signals/${x.id}`, { instance: `${drive}:` });
    // what holds a signal is saved in turn with the engine's writes: not between its decision and its commit
    const turns = {
      link: () => c.put(`${A}/service_targets/${l2.id}`, { role: 'app' }), system: () => c.put(`${A}/targets/${t.tg.id}`, { contact: 'DB desk' }),
      window: () => c.post(`${A}/maintenance`, { name: 'w2', reason: 'test', scope: 'signal', scope_id: F.id, kind: 'once', start_utc: new Date(Date.now() + 3600e3).toISOString(), end_utc: new Date(Date.now() + 7200e3).toISOString() }) };
    for (const [what, save] of Object.entries(turns)) {
      let done = false; let going;
      await withStorageLock(t.direct, async () => {
        going = save().then(() => { done = true; });
        for (let i = 0; i < 100 && !done && !(await waitsForLock(t.direct)); i++) await sleep(20);
        assert.strictEqual(done, false, `${what}: waits for the storage lock`);
      });
      await going;
    }
    // an import that only creates has rows of these tables that are not saved yet: what was collected is stored meanwhile
    const tx = new sql.Transaction(t.direct);
    try {
      const done = whileCollecting(t, "('C:', 95), ('D:', 95), ('F:', 1)", async () => { await tx.begin(); await new sql.Request(tx).query("INSERT target (name) VALUES (N'later'); INSERT service_target (service_group_id, target_id, role) SELECT 1, id, 'app' FROM target WHERE name = N'later'"); });
      assert.strictEqual(await Promise.race([done.then(() => 'stored'), sleep(6000).then(() => 'waits')]), 'stored');
      assert.strictEqual(await t.st(F.id), 'green');
    } finally { await tx.rollback(); }
  } finally { await t.close(); }
});

test('Switched off while a collection is on its way — a signal, a system, a source — and a window that starts after the cycle began to write: nothing opens', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await drives('svc_off');
  try {
    const { c } = t; const A = '/api/v1/admin';
    const tg2 = await c.post(`${A}/targets`, { name: 'db2' });
    const C = await t.mk('C:'); const D = await t.mk('D:', { target_id: tg2.id }); const E = await t.mk('E:'); const F = await t.mk('F:');
    const alerts = async () => (await q(t.direct, "SELECT signal_id FROM alert WHERE dedup_key LIKE '%:used:%' ORDER BY signal_id")).map(a => a.signal_id);
    await t.rows([['C:', 1], ['D:', 1], ['E:', 1], ['F:', 1]]); await t.cyc();
    await whileCollecting(t, "('C:', 95), ('D:', 95), ('E:', 1), ('F:', 1)", async () => {
      await c.put(`${A}/signals/${C.id}`, { enabled: false }); await c.put(`${A}/targets/${tg2.id}`, { enabled: false });
    });
    assert.deepStrictEqual([await t.st(C.id), await t.st(D.id), await alerts()], ['green', 'green', []], 'what came for them is left out');
    // the cycle has its time and waits for its turn to write: what somebody starts now is after that time, and holds
    await t.direct.request().query("UPDATE dbo.vols SET used = 95 WHERE volume = 'E:'");
    let cycle;
    await withStorageLock(t.direct, async req => {
      cycle = t.cyc();
      for (let i = 0; i < 100 && !(await waitsForLock(t.direct)); i++) await sleep(20);
      await sleep(1000);   // (a window starts at a whole second: one that has begun since)
      const start = new Date(Math.floor(Date.now() / 1000) * 1000);
      await req().input('id', sql.Int, E.id).input('s', sql.DateTime2(3), start).input('e', sql.DateTime2(3), new Date(start.getTime() + 3600e3))
        .query("INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, tz, reason, created_by) VALUES ('quick', 'signal', @id, 'once', @s, @e, 'Asia/Seoul', 'swap', 'op1')");
    });
    await cycle;
    const e = await one(t.direct, `SELECT state, hold_kind, raw_state, hold_window_id FROM signal_state WHERE signal_id = ${E.id}`);
    assert.deepStrictEqual([e.state, e.hold_kind, e.raw_state, e.hold_window_id != null, await alerts()], ['gray', 'maintenance', 'red', true, []]);
    await whileCollecting(t, "('E:', 1), ('F:', 95)", () => c.put(`${A}/sources/${t.src.id}`, { enabled: false }));
    assert.deepStrictEqual([await t.st(F.id), await alerts()], ['green', []]);
  } finally { await t.close(); }
});

test('An import that links a system to a service waits for its turn like the form does; one that links nothing holds nobody up', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const t = await drives('svc_turn');
  try {
    const { c } = t; const A = '/api/v1/admin';
    await c.post(`${A}/service_groups`, { name: 'Production' });
    const apply = async bundle => { const p = await c.post(`${A}/config/preview`, { bundle }); assert.ok(p.ok, JSON.stringify(p).slice(0, 500)); return () => c.post(`${A}/config/apply`, { bundle, plan: p.fingerprint }); };
    const plain = await apply({ mmp_bundle: 1, targets: [{ name: 'db8' }] });
    const linked = await apply({ mmp_bundle: 1, requires_schema: 4, service_groups: [{ name: 'Production' }], targets: [{ name: 'db1' }], service_targets: [{ service_group: 'Production', target: 'db1', role: 'db' }] });
    let going; let early = null;
    await withStorageLock(t.direct, async () => {
      assert.strictEqual((await plain()).applied, true);
      going = linked().then(r => { early ??= 'applied'; return r; });
      for (let i = 0; i < 100 && !(await waitsForLock(t.direct)) && !early; i++) await sleep(20);
      await sleep(200); early ??= 'waits';
    });
    assert.deepStrictEqual([early, (await going).applied, (await q(t.direct, 'SELECT enabled FROM service_target')).length], ['waits', true, 1]);
  } finally { await t.close(); }
});

test('A query that waits for a lock until its time is up: of the database itself that counts as its trouble, of anything else nothing is known', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const t = await drives('svc_lock');
  try {
    const C = await t.mk('C:'); const D = await t.mk('D:', { category_id: t.cats.app }); await t.rows([['C:', 1], ['D:', 1]]); await t.cyc();
    const seen = async () => (await q(t.direct, `SELECT state, last_quality, last_reason_code FROM signal_state WHERE signal_id IN (${C.id}, ${D.id}) ORDER BY signal_id`)).map(r => Object.values(r).join(' '));
    const tx = new sql.Transaction(t.direct); await tx.begin();
    try { await new sql.Request(tx).query("UPDATE dbo.vols SET used = 96"); await t.cyc(); } finally { await tx.rollback(); }
    assert.deepStrictEqual(await seen(), ['red target_fail sql_blocked', 'gray collector_fail sql_blocked']);
    assert.deepStrictEqual((await q(t.direct, "SELECT signal_id, reason_code FROM alert WHERE dedup_key LIKE '%:used:%'")), [{ signal_id: C.id, reason_code: 'sql_blocked' }]);
    await t.cyc();
    assert.deepStrictEqual(await seen(), ['green ok ', 'green ok ']);
  } finally { await t.close(); }
});

test('Of SQL Server\'s own words, the two about locks are one reason of ours', () => {
  assert.deepStrictEqual([1222, 1205].map(number => sqlc.failReason({ number, code: 'EREQUEST' })), ['sql_blocked', 'sql_blocked']);
  assert.strictEqual(sqlc.failReason({ name: 'RequestError', code: 'ETIMEOUT' }), 'sql_query_timeout');
});

test('A bundle out of one database into an empty one, and in again: the same, also a signal a form would refuse today', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await drives('svc_from'); let to = null;
  try {
    const { c } = t; const A = '/api/v1/admin';
    const cfg = JSON.parse((await one(t.direct, `SELECT config_json FROM source WHERE id = ${t.src.id}`)).config_json);
    assert.strictEqual((await c.post(`${A}/config/export`, {})).requires_schema, 4, 'a query of a row for each thing is new by itself');
    const whole = { ...cfg }; delete whole.instance_column;
    const old = await c.post(`${A}/sources`, { source_type: 'sql_scan', name: 'was one row', interval_s: 10, timeout_ms: 3000, max_rows: 50, config_json: whole });
    await c.post(`${A}/signals`, { name: 'worst disk', category_id: t.cats.db, target_id: t.tg.id, metric: 'used', source_id: old.id });
    await c.put(`${A}/sources/${old.id}`, { config_json: cfg });   // its source was changed later: the signal has no value there any more
    await t.mk('C:'); await t.mk('1라인'); await t.mk('각');
    await c.post(`${A}/service_groups`, { name: 'Production' });
    // a body left beside GET, from when POST could be chosen: never sent, so it is not in the bundle either
    const page = await c.post(`${A}/sources`, { source_type: 'http_check', name: 'page', interval_s: 30, config_json: { url: 'http://web.plant.example/health', method: 'GET' } });
    await t.direct.request().query(`UPDATE source SET config_json = JSON_MODIFY(config_json, '$.body', '{}') WHERE id = ${page.id}`);
    const b = await c.post(`${A}/config/export`, {});
    assert.deepStrictEqual(b.sources.find(s => s.name === 'page').config_json, { url: 'http://web.plant.example/health', method: 'GET' });
    assert.deepStrictEqual((await c.post(`${A}/config/preview`, { bundle: b, mode: 'update' })).plan.filter(x => x.action !== 'same'), [], 'nor a difference');
    // such a one is switched off from the form, which does not send the body back — also when its address is one that is refused now
    await t.direct.request().query(`UPDATE source SET config_json = JSON_MODIFY(config_json, '$.url', 'ftp://web.plant.example/x') WHERE id = ${page.id}`);
    const bad = { url: 'ftp://web.plant.example/x', method: 'GET' };
    await assert.rejects(c.put(`${A}/sources/${page.id}`, { config_json: bad }), e => e.status === 400);
    assert.strictEqual((await c.put(`${A}/sources/${page.id}`, { config_json: bad, enabled: false })).enabled, false);
    const pool = await freshDb('svc_to'); const app = await startApp(pool); to = { pool, app };
    const c2 = await client(app.base);
    const plan = await c2.post(`${A}/config/preview`, { bundle: b });
    assert.deepStrictEqual([plan.ok, plan.plan.filter(x => x.action !== 'create')], [true, []], JSON.stringify(plan.plan.filter(x => x.action !== 'create')));
    assert.deepStrictEqual(plan.plan.filter(x => x.notes).map(x => [x.key, /instance is required/.test(x.notes[0])]), [['db1/db/used', true]], 'said, not refused');
    await c2.post(`${A}/config/apply`, { bundle: b, plan: plan.fingerprint });
    assert.deepStrictEqual(await c2.post(`${A}/config/export`, {}), b, 'out of there it is the same');
    // (names written in parts, as a Mac does)
    const parts = JSON.parse(JSON.stringify(b)); for (const s of parts.signals) if (s.instance) s.instance = s.instance.normalize('NFD');
    assert.notDeepStrictEqual(parts, b);
    const again = await c2.post(`${A}/config/preview`, { bundle: parts, mode: 'update' });
    assert.deepStrictEqual([again.ok, again.plan.filter(x => x.action !== 'same')], [true, []]);
  } finally { await t.close(); if (to) { await to.app.close(); await to.pool.close(); } }
});

test('A query saved under an earlier release that is refused now: unknown, with the word for it, and it can be switched off or put right', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const t = await drives('svc_old');
  try {
    const C = await t.mk('C:'); await t.rows([['C:', 10]]);
    const cfg = JSON.parse((await one(t.direct, `SELECT config_json FROM source WHERE id = ${t.src.id}`)).config_json);
    await t.direct.request().input('c', sql.NVarChar(sql.MAX), JSON.stringify({ ...cfg, query: 'SELECT volume, used FROM dbo.vols WITH (TABLOCKX)' })).query(`UPDATE source SET config_json = @c WHERE id = ${t.src.id}`);
    await t.cyc();
    assert.strictEqual(await t.st(C.id), 'gray/sql_guard_reject');
    const p = `/api/v1/admin/sources/${t.src.id}`;
    await assert.rejects(t.c.put(p, { config_json: { ...cfg, query: 'SELECT volume, used FROM dbo.vols WITH (TABLOCKX)' } }), e => e.status === 400 && /lock hint/.test(JSON.stringify(e.body)));
    assert.strictEqual((await t.c.put(p, { enabled: false })).enabled, false);
    await t.c.put(p, { enabled: true, config_json: cfg });
    await t.cyc();
    assert.strictEqual(await t.st(C.id), 'green');
  } finally { await t.close(); }
});

test('A bundle: instances and links are looked at before anything is written; one from before them still goes in', () => {
  const base = () => ({ mmp_bundle: 1, requires_schema: 4, service_groups: [{ name: 'g' }], targets: [{ name: 't' }], service_targets: [{ service_group: 'g', target: 't', role: 'db' }], sources: [], signals: [
    { name: 'a', category: 'db', target: 't', metric: 'used', instance: 'C:' }, { name: 'b', category: 'db', target: 't', metric: 'used', instance: 'D:' }] });
  const errs = (edit, schemaVersion = 4) => { const b = base(); edit(b); return prepare(b, {}, { schemaVersion }).errors.map(e => e.code); };
  assert.deepStrictEqual(errs(() => {}), []);
  assert.deepStrictEqual(errs(() => {}, 3), ['bundle_needs_newer_release']);
  assert.deepStrictEqual(errs(b => { delete b.requires_schema; delete b.service_targets; b.signals = [{ name: 'a', category: 'db', target: 't', metric: 'used' }]; }), []);
  assert.deepStrictEqual(errs(b => { b.service_targets[0].owner = 'x'; }), ['unknown_field']);
  assert.deepStrictEqual(errs(b => { b.signals[0].instance = 5; }), ['wrong_type']);
});

// The real server, with three logins: what each preset needs, and what it says without it.
test('The SQL presets on a real server: every one passes the guard and runs; the two about disks say when their right is missing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const env = await ensureReader('svc_dmv');   // VIEW SERVER STATE and VIEW ANY DEFINITION
  const R = env.MMP_SRC_READER_USER;
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  const run = p => sqlc.collect({ ...DB, query: DMV[p].query, values: DMV[p].values, ...(DMV[p].instance_column ? { instance_column: DMV[p].instance_column } : {}) }, { env, timeout_ms: 10000, max_rows: 100, max_bytes: 1048576 });
  try {
    // (with a column that tells the rows apart, the number of rows is still the whole answer's)
    assert.match(sqlc.validate({ ...DB, query: 'SELECT 1 AS a', instance_column: 'a', values: { row_count: 'a' } }).join(), /row_count/);
    for (const p of Object.keys(DMV)) {
      assert.strictEqual(sqlc.guard(DMV[p].query), null, p);
      const r = await run(p);
      assert.ok(!r.some(x => x.metric === '*'), `${p}: ${JSON.stringify(r)}`);
      if (p.startsWith('os_disk')) for (const k of Object.keys(DMV[p].values)) assert.ok(r.some(x => x.metric === k && x.quality === 'ok'), `${p} ${k}: ${JSON.stringify(r)}`);
    }
    const each = (await run('os_disk_each')).filter(x => x.metric === 'disk_used_pct');
    assert.ok(each.every(x => x.instance && x.value >= 0 && x.value <= 100), JSON.stringify(each));
    // only VIEW SERVER STATE: no file is seen, and that is said — not a disk without files, nor an answer of so many rows
    await m.request().batch(`REVOKE VIEW ANY DEFINITION FROM ${R}`);
    for (const p of ['os_disk', 'os_disk_each']) assert.deepStrictEqual((await run(p)).map(x => [x.metric, x.quality, x.reason_code]), [['*', 'collector_fail', 'sql_permission']], p);
    // (any other text that is no number is what it was: a query to be looked at)
    assert.deepStrictEqual((await sqlc.collect({ ...DB, query: "SELECT CONVERT(int, N'x') AS v", values: { v: 'v' } }, { env, timeout_ms: 10000, max_rows: 100, max_bytes: 1048576 })).map(x => x.reason_code), ['sql_syntax']);
    // the other way round: the view of the volumes is refused
    await m.request().batch(`GRANT VIEW ANY DEFINITION TO ${R}; REVOKE VIEW SERVER STATE FROM ${R}`);
    for (const p of ['os_disk', 'os_disk_each', 'os_memory']) assert.deepStrictEqual((await run(p)).map(x => [x.metric, x.reason_code]), [['*', 'sql_permission']], p);
  } finally { await m.request().batch(`GRANT VIEW ANY DEFINITION TO ${R}; GRANT VIEW SERVER STATE TO ${R}`); await m.close(); }
});
