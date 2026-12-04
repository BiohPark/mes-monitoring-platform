'use strict';
// Review fixes 4, 5 and the SQL size cap: HTTP status beats the body cap, null / missing / text values are parse failures,
// unknown request errors are not "connection refused"; collector credentials only from EMS_SRC_ variables;
// SQL size counted in bytes and capped on the server; the engine deadline cancels a running query.
const test = require('node:test');
const assert = require('node:assert');
const http = require('../src/server/collectors/http');
const sqlc = require('../src/server/collectors/sql');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, ensureReader, sql, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const ctx = (extra = {}) => ({ env: {}, timeout_ms: 3000, max_rows: 100, max_bytes: 4096, ...extra });
const star = out => out.find(x => x.metric === '*');

test('HTTP: failure status before body cap, strict numbers, unknown errors', async () => {
  const f = createFakeTarget(); const port = await f.listen();
  const url = `http://127.0.0.1:${port}/health`;
  try {
    f.setMode('big500');
    assert.deepStrictEqual([star(await http.collect({ url }, ctx())).quality, star(await http.collect({ url }, ctx())).reason_code], ['target_fail', 'http_5xx'], 'big 500 is a 5xx, not too large');
    f.setMode('big');
    assert.strictEqual(star(await http.collect({ url }, ctx())).reason_code, 'http_too_large', 'big 200 is still too large');
    for (const mode of ['nullval', 'textval']) {
      f.setMode(mode);
      const q = (await http.collect({ url, values: { queue: 'body.queue' } }, ctx())).find(x => x.metric === 'queue');
      assert.deepStrictEqual([q.quality, q.reason_code, q.value], ['collector_fail', 'http_body_parse', null], `${mode}: no value 0`);
    }
    f.setMode('ok');
    const missing = (await http.collect({ url, values: { lag: 'body.lag' } }, ctx())).find(x => x.metric === 'lag');
    assert.strictEqual(missing.reason_code, 'http_body_parse', 'missing field');
    assert.strictEqual((await http.collect({ url, values: { queue: 'body.queue' } }, ctx())).find(x => x.metric === 'queue').value, 5);
    assert.strictEqual(http.numberOf('7.5'), 7.5);
    for (const v of [null, undefined, true, '', 'n/a', [], {}]) assert.strictEqual(http.numberOf(v), null, JSON.stringify(v));

    assert.strictEqual(http.failReason(new TypeError('Invalid header value')), 'http_request_error');
    assert.strictEqual(http.failReason(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_SOMETHING_NEW' } })), 'http_request_error');
    assert.strictEqual(http.failReason(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'http_conn_refused');
    assert.strictEqual(http.failReason(undefined), 'http_request_error');
  } finally { await f.close(); }
});

test('Credentials: only EMS_SRC_ variables, headers from the allow list', async () => {
  const f = createFakeTarget(); const port = await f.listen();
  const url = `http://127.0.0.1:${port}/health`;
  const env = { EMS_DB_PASSWORD: 'platform-db-secret', EMS_ADMIN_PASSWORD: 'admin-secret', EMS_SRC_APP_TOKEN: 'collector-token' };
  try {
    assert.ok(http.validate({ url, auth: { type: 'bearer', token_env: 'EMS_DB_PASSWORD' } }).some(e => /EMS_SRC_/.test(e)));
    assert.ok(http.validate({ url, headers: { 'x-api-key': 'k' } }).some(e => /not allowed/.test(e)));
    assert.ok(http.validate({ url, headers: { accept: 'a\r\nx-evil: 1' } }).some(e => /single-line/.test(e)));
    assert.deepStrictEqual(http.validate({ url, headers: { accept: 'application/json' }, auth: { type: 'bearer', token_env: 'EMS_SRC_APP_TOKEN' } }), []);
    assert.ok(sqlc.validate({ server: 'x', database: 'y', user_env: 'EMS_DB_USER', password_env: 'EMS_DB_PASSWORD', query: 'SELECT 1 AS v' }).filter(e => /EMS_SRC_/.test(e)).length === 2);

    // a config written around the API: the forbidden variable is not read and nothing is sent
    const out = await http.collect({ url, auth: { type: 'bearer', token_env: 'EMS_DB_PASSWORD' } }, ctx({ env }));
    assert.deepStrictEqual([star(out).quality, star(out).reason_code], ['collector_fail', 'secret_env_forbidden']);
    assert.strictEqual(f.hits, 0, 'no request made');
    const s = await sqlc.collect({ server: '127.0.0.1', database: 'master', user_env: 'EMS_DB_USER', password_env: 'EMS_ADMIN_PASSWORD', query: 'SELECT 1 AS v' }, ctx({ env }));
    assert.strictEqual(star(s).reason_code, 'secret_env_forbidden');

    // allowed token is sent; headers outside the allow list are dropped
    await http.collect({ url, headers: { accept: 'application/json', 'x-secret': 'v', authorization: 'Basic abc' }, auth: { type: 'bearer', token_env: 'EMS_SRC_APP_TOKEN' } }, ctx({ env }));
    assert.strictEqual(f.lastHeaders.authorization, 'Bearer collector-token');
    assert.strictEqual(f.lastHeaders.accept, 'application/json');
    assert.strictEqual(f.lastHeaders['x-secret'], undefined);
  } finally { await f.close(); }
});

test('Credentials in the running platform: API refuses, a hand-written row goes Gray', { skip: skipNoDb }, async () => {
  const pool = await freshDb('cred');
  const f = createFakeTarget(); const port = await f.listen();
  const app = await startApp(pool, { env: { ...process.env, EMS_DB_PASSWORD: 'platform-db-secret' } });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const url = `http://127.0.0.1:${port}/health`;
    for (const cfg of [{ url, auth: { type: 'bearer', token_env: 'EMS_DB_PASSWORD' } }, { url, auth: { type: 'basic', user_env: 'EMS_SRC_U', password_env: 'EMS_ADMIN_PASSWORD' } }, { url, headers: { cookie: 'a=b' } }]) {
      await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'bad-cred', config_json: cfg }), e => e.status === 400, JSON.stringify(cfg));
    }
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'bad-sql', config_json: { server: 'x', database: 'y', user_env: 'EMS_DB_USER', password_env: 'EMS_DB_PASSWORD', query: 'SELECT 1 AS v' } }), e => e.status === 400);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'ok-src', interval_s: 1, config_json: { url } });
    const t = await c.post('/api/v1/admin/targets', { name: 't-cred' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'cred', category_id: cats.app, target_id: t.id, metric: 'up', source_id: src.id });
    await pool.request().input('id', sql.Int, src.id).input('j', JSON.stringify({ url, auth: { type: 'bearer', token_env: 'EMS_DB_PASSWORD' } })).query('UPDATE source SET config_json = @j WHERE id = @id');
    await app.engine.runCycle({ force: true });
    const st = await stateOf(pool, sig.id);
    assert.deepStrictEqual([st.state, st.gray_kind, st.last_reason_code], ['gray', 'unknown', 'secret_env_forbidden']);
    assert.strictEqual(f.hits, 0, 'the platform DB password never left the process');
  } finally { await app.close(); await f.close(); await pool.close(); }
});

test('SQL: size cap in bytes, TEXTSIZE, deadline cancels the query', { skip: skipNoDb }, async () => {
  const env = await ensureReader('collect');
  const db = { server: '127.0.0.1', port: Number(process.env.EMS_TEST_DB_PORT || 14330), database: 'master', user_env: 'EMS_SRC_READER_USER', password_env: 'EMS_SRC_READER_PASSWORD', trust_cert: true };
  // 2000 Hangul characters: ~2 KB as a string length, ~6 KB in UTF-8
  const mb = await sqlc.collect({ ...db, query: "SELECT REPLICATE(N'가', 2000) AS s, CAST(1 AS float) AS v", values: { v: 'v' } }, ctx({ env, max_bytes: 4096 }));
  assert.strictEqual(star(mb) && star(mb).reason_code, 'sql_row_limit', 'multibyte row over the byte cap is cut');
  const small = await sqlc.collect({ ...db, query: "SELECT REPLICATE(N'가', 500) AS s, CAST(1 AS float) AS v", values: { v: 'v' } }, ctx({ env, max_bytes: 4096 }));
  assert.strictEqual(small.find(x => x.metric === 'v').value, 1);
  // one 3,000,000-character value: TEXTSIZE truncates it on the server to about max_bytes, so it never arrives whole —
  // without TEXTSIZE this row would be ~3 MB and cut as sql_row_limit; with it the numeric column still comes through
  const t0 = Date.now();
  const huge = await sqlc.collect({ ...db, query: "SELECT REPLICATE(CAST(N'x' AS nvarchar(max)), 3000000) AS s, CAST(1 AS float) AS v", values: { v: 'v' } }, ctx({ env, max_bytes: 65536 }));
  assert.strictEqual(huge.find(x => x.metric === 'v').value, 1, 'value truncated on the server, below the byte cap');
  assert.ok(Date.now() - t0 < 3000);
  // engine deadline: abort stops a long query instead of only stopping the wait. The query waits on a row lock held by
  // another session, so it runs as long as we like without using database CPU.
  const lockDb = await freshDb('collect_lock');
  const lockTx = new sql.Transaction(lockDb);
  try {
    await lockDb.request().batch(`CREATE TABLE lockme (v float); INSERT lockme VALUES (1);
      CREATE USER ${env.EMS_SRC_READER_USER} FOR LOGIN ${env.EMS_SRC_READER_USER}; GRANT SELECT ON lockme TO ${env.EMS_SRC_READER_USER};`);
    await lockTx.begin();
    await new sql.Request(lockTx).query('UPDATE lockme SET v = 2');
    const ac = new AbortController();
    const t1 = Date.now();
    setTimeout(() => ac.abort(), 300);
    const long = await sqlc.collect({ ...db, database: 'ems_t_collect_lock', query: 'SELECT v /* ems-cancel-probe */ FROM lockme', values: { v: 'v' } }, ctx({ env, timeout_ms: 20000, signal: ac.signal }));
    assert.ok(Date.now() - t1 < 3000, `cancelled in ${Date.now() - t1} ms`);
    assert.ok(star(long), 'reported as a failure');
    await sleep(500);
    const still = (await lockDb.request().query("SELECT COUNT(*) AS n FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE '%ems-cancel-probe%' AND r.session_id <> @@SPID")).recordset[0].n;
    assert.strictEqual(still, 0, 'the query is no longer running on the server');
  } finally { await lockTx.rollback().catch(() => {}); await lockDb.close(); }
});
