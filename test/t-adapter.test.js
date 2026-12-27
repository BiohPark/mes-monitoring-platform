'use strict';
// T-ADAPTER (collector contract, B4): every registered adapter passes the same checks — a new adapter adds a fixture
// below and nothing else. And the draft test collection ("collect once now"): read-only requests only, refused before
// anything is sent; nothing stored.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { adapters } = require('../src/server/collectors');
const sqlc = require('../src/server/collectors/sql');
const { DMV } = require('../src/server/presets');
const { isReason } = require('../src/server/reasons');
const { makeClassifier } = require('../src/server/classify');
const { skipNoDb, freshDb, startApp, client, ensureReader, sql, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const QUALITY = ['ok', 'target_fail', 'collector_fail'];
const SECRET = 'contract-secret-value-9a';
const ctx = (env, extra = {}) => ({ env, timeout_ms: 3000, max_rows: 100, max_bytes: 65536, ...extra });
const MALFORMED = [{ conditions: [{ field: { toString: 1 }, op: { toString: 1 } }], method: { toString: 1 } }, null, undefined, [], 'text', 5, {}, { conditions: 5 }, { conditions: [null] }, { values: [] }, { values: { a: 1 } }, { headers: null, auth: 3 }, { url: 7, query: {} }, { conditions: [{ field: 'status', op: 'toString' }] }];

function shape(out, label) {
  assert.ok(Array.isArray(out) && out.length > 0, `${label}: a non-empty list`);
  for (const x of out) {
    assert.strictEqual(typeof x.metric, 'string', `${label}: metric`);
    assert.ok(QUALITY.includes(x.quality), `${label}: quality ${x.quality}`);
    if (x.quality === 'ok') { assert.ok(Number.isFinite(x.value), `${label}: an ok value is a finite number (${x.value})`); assert.ok(x.reason_code == null, `${label}: ok has no reason`); }
    else { assert.strictEqual(x.value, null, `${label}: a failure has no value`); assert.ok(typeof x.reason_code === 'string' && x.reason_code, `${label}: a failure has a reason`); assert.ok(isReason(x.reason_code), `${label}: reason ${x.reason_code} is a known one`); }
    assert.ok(!JSON.stringify(x).includes(SECRET), `${label}: no secret in a result`);
  }
  return out;
}

test('T-ADAPTER: validators, result shape, reasons, secrets, limits, deadline and cancel — the same for every adapter', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const f = createFakeTarget(); const port = await f.listen();
  const rd = await ensureReader('adapter');
  const env = { ...rd, MMP_SRC_TOKEN: SECRET, MMP_DB_PASSWORD: SECRET };
  const lockDb = await freshDb('adapter_lock');
  const lockTx = new sql.Transaction(lockDb);
  const url = `http://127.0.0.1:${port}/health`;
  const db = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };
  // per adapter: good config, configs that must fail (never throw), one that goes over a limit, one that hangs, a write
  const FIX = {
    http_check: {
      good: { url, values: { queue: 'body.queue' }, auth: { type: 'bearer', token_env: 'MMP_SRC_TOKEN' } },
      bad: [{ url: 'http://127.0.0.1:1/' }, { url, auth: { type: 'bearer', token_env: 'MMP_DB_PASSWORD' } }, { url, conditions: [{ field: 'body.status', op: '==', value: 'NOPE' }] }],
      over: () => { f.setMode('big'); return { cfg: { url }, reason: 'http_too_large', after: () => f.setMode('ok') }; },
      hang: () => { f.setMode('hang'); return { cfg: { url }, after: () => f.setMode('ok') }; },
      write: { url, method: 'POST', body: '{}' }, read: [{ url }, { url, method: 'HEAD' }],
    },
    sql_scan: {
      good: { ...db, query: 'SELECT CAST(7 AS float) AS v', values: { v: 'v' } },
      bad: [{ ...db, query: "SELECT '' AS v", values: { v: 'v' } }, { ...db, query: 'SELECT SYSUTCDATETIME() AS v', values: { v: 'v' } }, { ...db, port: 1, query: 'SELECT 1 AS v' }, { ...db, password_env: 'MMP_DB_PASSWORD', query: 'SELECT 1 AS v' }, { ...db, query: 'SELECT no_such_column FROM sys.objects' }, { ...db, query: 'DELETE FROM t' }, { ...db, query: "SELECT 'x' AS v", values: { v: 'v' } }],
      over: () => ({ cfg: { ...db, query: 'SELECT TOP 500 name FROM sys.all_objects' }, reason: 'sql_row_limit', after: () => {} }),
      hang: () => ({ cfg: { ...db, database: 'mmp_t_adapter_lock', query: 'SELECT v FROM lockme', values: { v: 'v' } }, after: () => {} }),
      write: { ...db, query: 'SELECT 1; DELETE FROM t' }, read: [{ ...db, query: 'SELECT 1 AS v' }],
    },
  };
  try {
    await lockDb.request().batch(`CREATE TABLE lockme (v float); INSERT lockme VALUES (1);
      CREATE USER ${env.MMP_SRC_READER_USER} FOR LOGIN ${env.MMP_SRC_READER_USER}; GRANT SELECT ON lockme TO ${env.MMP_SRC_READER_USER};`);
    await lockTx.begin();
    await new sql.Request(lockTx).query('UPDATE lockme SET v = 2');
    assert.deepStrictEqual([...adapters.keys()].sort(), Object.keys(FIX).sort(), 'every registered adapter has a fixture here');
    for (const [type, a] of adapters) {
      const fx = FIX[type];
      // 1. validate: a list of strings, never a throw
      for (const c of [...MALFORMED, fx.good, ...fx.bad]) {
        const errs = a.validate(c);
        assert.ok(Array.isArray(errs) && errs.every(e => typeof e === 'string'), `${type} validate(${JSON.stringify(c)})`);
      }
      assert.deepStrictEqual(a.validate(fx.good), [], `${type}: the good fixture is valid`);
      for (const c of MALFORMED) assert.ok(a.validate(c).length > 0, `${type}: ${JSON.stringify(c)} is not valid`);
      // 2. collect: the shape, for a good config and for failing ones
      const good = shape(await a.collect(fx.good, ctx(env)), `${type} good`);
      assert.ok(good.every(x => x.quality === 'ok'), `${type}: the good fixture collects (${JSON.stringify(good)})`);
      for (const c of fx.bad) { const out = shape(await a.collect(c, ctx(env, { timeout_ms: 1500 })), `${type} bad ${JSON.stringify(c).slice(0, 60)}`); assert.ok(out.some(x => x.quality !== 'ok')); }
      // 3. limits
      const ov = fx.over();
      try { const out = shape(await a.collect(ov.cfg, ctx(env, { max_bytes: 4096, max_rows: 10 })), `${type} over`); assert.ok(out.some(x => x.reason_code === ov.reason), `${type}: over the limit is ${ov.reason}`); } finally { ov.after(); }
      // 4. its own deadline, then a cancel from outside: the call returns within a second of either
      const hg = fx.hang();
      try {
        let t0 = Date.now();
        const late = shape(await a.collect(hg.cfg, ctx(env, { timeout_ms: 700 })), `${type} deadline`);
        assert.ok(late.every(x => x.quality !== 'ok') && Date.now() - t0 < 700 + 1500, `${type}: ended ${Date.now() - t0} ms after a 700 ms deadline`);
        const ac = new AbortController(); t0 = Date.now();
        setTimeout(() => ac.abort(), 300);
        const cut = shape(await a.collect(hg.cfg, ctx(env, { timeout_ms: 20000, signal: ac.signal })), `${type} cancel`);
        assert.ok(cut.every(x => x.quality !== 'ok') && Date.now() - t0 < 300 + 1500, `${type}: ended ${Date.now() - t0} ms after a cancel at 300 ms`);
        const gone = new AbortController(); gone.abort();
        t0 = Date.now();
        shape(await a.collect(hg.cfg, ctx(env, { timeout_ms: 20000, signal: gone.signal })), `${type} cancelled before it starts`);
        assert.ok(Date.now() - t0 < 1500, `${type}: an already cancelled call returns at once`);
      } finally { hg.after(); }
      // 5. the read-only rule of a test collection
      assert.strictEqual(typeof a.readOnly, 'function', `${type} has a read-only rule`);
      for (const c of fx.read) assert.strictEqual(a.readOnly(c), null, `${type}: ${JSON.stringify(c).slice(0, 60)} only reads`);
      assert.ok(typeof a.readOnly(fx.write) === 'string', `${type}: a write is named`);
      for (const c of MALFORMED) assert.doesNotThrow(() => a.readOnly(c));
      // 6. every reason the adapter can write is a known one (the map of the migrations, or ours)
      const src = fs.readFileSync(path.join(__dirname, '../src/server/collectors', type === 'http_check' ? 'http.js' : 'sql.js'), 'utf8');
      const literals = new Set([...src.matchAll(/'((?:http|sql|plat|secret)_[a-z0-9_]+)'/g)].map(m => m[1]));
      assert.ok(literals.size > 3);
      for (const r of literals) assert.ok(isReason(r) || /_env$/.test(r) || adapters.has(r), `${type}: reason ${r} is not in failure_class_map or the platform's list`);
      // ... and the classifier keeps it (a reason it does not know is recorded as 'unclassified' and the cause is lost)
      const classify = makeClassifier((await lockDb.request().query('SELECT * FROM failure_class_map')).recordset);
      for (const r of literals) if (!/_env$/.test(r) && !adapters.has(r)) assert.strictEqual(classify(type, r, null, null).reason_code, r, `${type}: ${r} is classified as itself`);
    }
    // a query that meets a lock gives up by itself before its time is out, and says so: the writers are not kept waiting behind it
    const locked = { ...db, database: 'mmp_t_adapter_lock', query: 'SELECT v FROM lockme', values: { v: 'v' } };
    const t1 = Date.now();
    assert.deepStrictEqual((await sqlc.collect(locked, ctx(env, { timeout_ms: 2500 }))).map(x => [x.metric, x.quality, x.reason_code]), [['*', 'collector_fail', 'sql_blocked']]);
    assert.ok(Date.now() - t1 < 2500, 'before the deadline');
    // a second statement the guard cannot tell from the first: its rows are not taken for the answer
    const two = 'SELECT 1 AS v (SELECT 0 AS v)';
    assert.strictEqual(sqlc.guard(two), null, 'if the guard refuses this one day, find another that gets through');
    assert.deepStrictEqual((await sqlc.collect({ ...db, query: two, values: { v: 'v' } }, ctx(env))).map(x => [x.metric, x.reason_code]), [['*', 'sql_result_shape']]);
    // the cancelled query leaves the server (the lock it waits for is still held: one that was not cancelled stays)
    const running = async () => (await lockDb.request().query("SELECT COUNT(*) AS n FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE '%FROM lockme%' AND r.session_id <> @@SPID")).recordset[0].n;
    for (let i = 0; i < 25 && await running(); i++) await sleep(200);
    assert.strictEqual(await running(), 0, 'no cancelled query is left running');
  } finally { await lockTx.rollback().catch(() => {}); await lockDb.close(); await f.close(); }
});

test('SQL statement guard: comments and strings cannot hide each other; sequences, open quotes', () => {
  const ok = ['select iif(a > 1, 1, 0) v from t', 'select case when x = 1 then 1 end v from t', 'select [while], [send] from t', 'select 1', 'SELECT a FROM t -- note\n', "select 'a''b; delete', [in]]to] from t", 'with c as (select 1 a) select a from c;', 'select "insert" from t', "select '--' as dash, v from t", 'select 1 /* outer /* inner */ still a comment */'];
  const no = ['SELECT 1 RECEIVE TOP(1) * FROM q', 'select 1 while 1=1 select 1', 'SELECT 1 CHECKPOINT', "SELECT 1 WRITETEXT t.c 0x01 'x'", 'SELECT 1 DISABLE TRIGGER ALL ON DATABASE', 'select 1 -- note\rdelete from t', "select '--' ; delete from t", "select 1 /* ' */ ; drop table t --'", "select 1 -- ' \n; delete from t --'", 'select next value for dbo.seq', 'SELECT NEXT  VALUE\nFOR s', "select 'open", 'select [open', 'select 1 /* open', 'select 1 /* a /* b */ ; delete from t', 'select * into x from t', '', null, {}, 'exec sp_who'];
  // what people write against an MES database, and must go through
  ok.push(';WITH c AS (SELECT 1 AS a) SELECT a FROM c;', 'SELECT USE여부, IF상태, SP_QTY FROM dbo.SP_STOCK', 'SELECT a FROM t UNION ALL SELECT b FROM u EXCEPT SELECT c FROM w', 'SELECT (SELECT MAX(x) FROM u) AS m FROM t WHERE a IN (SELECT a FROM w)',
    'WITH c AS (SELECT 1 AS a), d AS (SELECT a FROM c) SELECT a FROM d', "SELECT n.value('(a)[1]', 'int') AS v FROM dbo.TB_IF CROSS APPLY dbo.TB_IF.MSG.nodes('/r') AS r(n)", 'SELECT COUNT(*) AS v FROM MES.dbo.T_LOT WITH (NOLOCK)',
    'SELECT a FROM t ORDER BY a OFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY', "SELECT N'\u200b' AS v", 'SELECT\u00a01 AS v', ...Object.values(DMV).map(p => p.query));
  // a lock word that is not a hint; the methods of an xml column named in full; the name of a file function where it is only a text
  ok.push('SELECT 1 AS rowlock', 'SELECT rowlock, a FROM t', 'SELECT a FROM t AS tablock WHERE a = 1', "SELECT dbo.T.MSG.value('(/a)[1]', 'int') AS v FROM dbo.T", "SELECT x.T.MSG.value(N'(/a)[1]', 'int') AS v FROM x.T", "SELECT 'fn_trace_gettable' AS v");
  no.push('SELECT a FROM t WITH (INDEX = 1 HOLDLOCK)', 'SELECT a FROM t WITH (INDEX(ix_a, ix_b) XLOCK)', 'SELECT a FROM t WITH (NOLOCK HOLDLOCK)', 'SELECT a FROM t WITH (INDEX(1) TABLOCK)', 'SELECT a FROM t OPTION (TABLE HINT(t, UPDLOCK))', 'SELECT a FROM srv.db.dbo.value (NOLOCK)', 'SELECT a FROM srv.db.dbo.query (n)',
    "SELECT * FROM sys.[fn_xe_file_target_read_file](N'x', NULL, NULL, NULL)", "SELECT * FROM sys.[FN_GET_AUDIT_FILE](N'x', NULL, NULL)", "SELECT * FROM \"fn_trace_gettable\"(N'x', 1)");
  // two statements without a semicolon; a second one that is no SELECT; lock hints; another server; files read by the server's own account;
  // a character nobody sees, which the server takes for a blank
  no.push('SELECT TOP 1 q AS v FROM a WHERE d = 1 SELECT 0 AS v', 'WITH c AS (SELECT 1 AS a) SELECT a FROM c SELECT 2 AS a', 'SELECT 1AS v SELECT 2AS v', "SELECT 1 AS n SETUSER N'x'", 'SELECT 1 AS n OPEN SYMMETRIC KEY k DECRYPTION BY CERTIFICATE c', "SELECT 1 AS n END CONVERSATION 'x'", 'SELECT 1DELETE FROM t',
    'SELECT a FROM t WITH (HOLDLOCK)', 'SELECT a FROM t WITH (NOLOCK, TABLOCKX)', 'SELECT a FROM t (UpdLock)', 'SELECT a FROM t WITH (/* x */ serializable)', 'SELECT a FROM t WITH (READCOMMITTEDLOCK)',
    'SELECT a FROM srv.db.dbo.t', 'SELECT a FROM [srv].[db].[dbo].[t]', 'SELECT a FROM srv...t', 'SELECT a FROM srv . db /* x */ . dbo . t', 'SELECT a FROM srv.db..t (NOLOCK)', 'SELECT a FROM 서버.db.dbo.t', 'SELECT a FROM srv.db.dbo.value', 'SELECT LOT.dbo.T.QTY FROM LOT.dbo.T',
    "SELECT * FROM sys.fn_xe_file_target_read_file(N'x', NULL, NULL, NULL)", "SELECT * FROM fn_trace_gettable(N'x', 1)", 'SELECT a FROM srv\u0001.db.dbo.t', 'SELECT NEXT\u200bVALUE\u200bFOR s', 'SELECT\u00851 AS v');
  for (const q of ok) assert.strictEqual(sqlc.guard(q), null, q);
  // a measured SQL value: numbers, numeric text, bit — never an empty string, text, a date or binary (C4)
  for (const [v, want] of [[5, 5], ['7.5', 7.5], [' 3 ', 3], [true, 1], [false, 0], [10n, 10], ['', null], ['  ', null], ['n/a', null], [null, null], [undefined, null], [new Date(), null], [Buffer.from('1'), null], [NaN, null], ['1e999', null], [{}, null]]) assert.strictEqual(sqlc.numberOf(v), want, String(v));
  for (const q of no) assert.ok(typeof sqlc.guard(q) === 'string', String(q));
});

test('Collect once now (draft): read-only only, refused before anything is sent; nothing stored; one at a time', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('draft');
  const rd = await ensureReader('adapter');
  const app = await startApp(pool, { env: { ...process.env, ...rd } });
  const f = createFakeTarget(); const port = await f.listen();
  const url = `http://127.0.0.1:${port}/health`;
  const db = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };
  const counts = async () => (await pool.request().query('SELECT (SELECT COUNT(*) FROM source) AS s, (SELECT COUNT(*) FROM sample_raw) AS r, (SELECT COUNT(*) FROM signal) AS g, (SELECT COUNT(*) FROM audit_log) AS a')).recordset[0];
  try {
    const c = await client(app.base);
    const T = '/api/v1/admin/sources/test';
    const fails = async body => c.post(T, body).then(() => null, e => e);
    const before = await counts();
    // a request that could change something: refused, nothing sent, nothing audited
    let e = await fails({ source_type: 'http_check', config_json: { url, method: 'POST', body: '{}' } });
    assert.deepStrictEqual([e.status, e.body.error], [422, 'read_only_required']);
    e = await fails({ source_type: 'http_check', config_json: { url, method: 'PUT' } });
    assert.deepStrictEqual([e.status, e.body.error], [422, 'read_only_required'], 'a method the collector would not even accept is still named as not read-only');
    for (const q of ['DELETE FROM t', 'SELECT 1; DELETE FROM t', 'SELECT NEXT VALUE FOR s', "SELECT 1 /* ' */ ; DROP TABLE t --'", 'SELECT 1 -- x\rDELETE FROM t']) {
      e = await fails({ source_type: 'sql_scan', config_json: { ...db, query: q } });
      assert.deepStrictEqual([e.status, e.body.error], [422, 'read_only_required'], q);
    }
    for (const body of [{ source_type: 'nope', config_json: {} }, { source_type: 'http_check' }, { source_type: 'http_check', config_json: [] }, { source_type: 'http_check', config_json: { url, conditions: [null] } }, { source_type: 'http_check', config_json: { url, conditions: [{ field: { toString: 1 }, op: { toString: 1 }, value: 1 }] } }, { source_type: 'sql_scan', config_json: { ...db, query: '' } }, { source_type: 'http_check', config_json: { url, method: { toString: 1 } } },
      { source_type: 'http_check', config_json: { url }, timeout_ms: 60000 }, { source_type: 'http_check', config_json: { url }, category: 'nope' }, { source_type: 'http_check', config_json: { url, auth: { type: 'bearer', token_env: 'MMP_DB_PASSWORD' } } },
      { source_type: 'http_check', config_json: { url }, failure_overrides_json: { http_5xx: 'collector' } }]) {
      e = await fails(body);
      assert.strictEqual(e && e.status, 400, JSON.stringify(body).slice(0, 80));
    }
    assert.strictEqual(f.hits, 0, 'nothing reached the target');
    assert.deepStrictEqual(await counts(), before, 'nothing stored, nothing audited for a refused test');

    // a good draft: samples come back, one audit row, nothing else stored
    const ok = await c.post(T, { source_type: 'http_check', config_json: { url, values: { queue: 'body.queue' } } });
    assert.strictEqual(ok.samples.find(x => x.metric === 'queue').value, 5);
    assert.strictEqual(ok.classified_for, null);
    assert.strictEqual(f.hits, 1);
    const head = await c.post(T, { source_type: 'http_check', config_json: { url, method: 'HEAD' } });
    assert.ok(head.samples.every(x => x.quality === 'ok'));
    const sq = await c.post(T, { source_type: 'sql_scan', config_json: { ...db, query: 'SELECT CAST(3 AS float) AS v', values: { v: 'v' } } });
    assert.strictEqual(sq.samples.find(x => x.metric === 'v').value, 3);
    const after = await counts();
    assert.deepStrictEqual([after.s, after.r, after.g, after.a], [before.s, before.r, before.g, before.a + 3]);
    const row = (await pool.request().query("SELECT TOP 1 * FROM audit_log WHERE action = 'test' ORDER BY id DESC")).recordset[0];
    assert.deepStrictEqual([row.entity, row.entity_id, JSON.parse(row.after_json)], ['source_draft', null, { source_type: 'sql_scan', method: null }], 'the audit row names the type, not the configuration');

    // classification: the default, and for a category (a failed connection is the outage for a DB signal)
    const down = { source_type: 'sql_scan', config_json: { ...db, port: 1, query: 'SELECT 1 AS v' }, timeout_ms: 1500 };
    assert.deepStrictEqual((({ quality, reason_code }) => [quality, reason_code])((await c.post(T, down)).samples[0]), ['collector_fail', 'sql_conn_fail']);
    const asDb = await c.post(T, { ...down, category: 'db' });
    assert.deepStrictEqual([asDb.samples[0].quality, asDb.classified_for], ['target_fail', 'db']);
    f.setMode('down500');
    assert.strictEqual((await c.post(T, { source_type: 'http_check', config_json: { url } })).samples[0].quality, 'target_fail');

    // one at a time, and shared with the test of a saved source
    f.setMode('slow');
    const cats = Object.fromEntries((await c.get('/api/v1/admin/categories')).map(x => [x.code, x.id]));
    assert.ok(cats.app);
    const saved = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'saved', config_json: { url } });
    const first = c.post(T, { source_type: 'http_check', config_json: { url } });
    await sleep(300);
    e = await fails({ source_type: 'http_check', config_json: { url } });
    assert.strictEqual(e.status, 429);
    e = await c.post(`/api/v1/admin/diagnostics/sources/${saved.id}/probe`, {}).then(() => null, x => x);
    assert.strictEqual(e.status, 429, 'the saved-source test waits for the draft test');
    assert.ok((await first).samples.length > 0);
    f.setMode('ok');

    // not for a viewer
    await c.post('/api/v1/admin/users', { login: 'v1', password: 'viewer-password-1', role: 'viewer' });
    const v = await client(app.base, 'v1', 'viewer-password-1');
    e = await v.post(T, { source_type: 'http_check', config_json: { url } }).then(() => null, x => x);
    assert.strictEqual(e.status, 403);
  } finally { await f.close(); await app.close(); await pool.close(); }
});
