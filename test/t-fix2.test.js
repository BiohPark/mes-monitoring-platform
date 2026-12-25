'use strict';
// Re-review items (fix round 2). Each test reproduces one finding and fails on c234d57:
// SQL value cut by TEXTSIZE · HTTP exponent beyond the number range · raw kept past raw_days when hourly is kept for
// less · setting keys typed in another case · a target change without an open alert · overlapping maintenance runs ·
// alert ack and its audit row · migrations (one 001 before the pilot candidate; an earlier 001 database is refused).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const nodeHttp = require('node:http');
const httpc = require('../src/server/collectors/http');
const sqlc = require('../src/server/collectors/sql');
const { createMaintenance } = require('../src/server/retention');
const { dbConfig, connect, migrate } = require('../src/server/db');
const { sql, skipNoDb, freshDb, startApp, client, catIds, stateOf, ensureReader, dbEnv, sleep, purgeWith } = require('./helpers');

const ctx = (extra = {}) => ({ env: {}, timeout_ms: 3000, max_rows: 100, max_bytes: 4096, ...extra });
const HOUR = 3600e3, DAY = 24 * HOUR;
const MIGRATIONS = path.join(__dirname, '../db/migrations');

// a one-route HTTP server answering with whatever body/status the test sets
async function server() {
  let status = 200, body = '{}';
  const s = nodeHttp.createServer((req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}/health`, set: (st, b) => { status = st; body = b; }, close: () => new Promise(r => s.close(r)) };
}
const settingsOf = async pool => Object.fromEntries((await pool.request().query('SELECT [key], value FROM setting')).recordset.map(r => [r.key, r.value]));

test('SQL: a measured value cut by TEXTSIZE is a collector failure, not a number', { skip: skipNoDb }, async () => {
  const env = await ensureReader('fix2');
  const db = { server: '127.0.0.1', port: Number(process.env.MMP_TEST_DB_PORT || 14330), database: 'master', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', trust_cert: true };
  // 5000 zeros then 1: the value is 1, but TEXTSIZE (4097 bytes = 2048 characters) keeps only zeros
  const cut = await sqlc.collect({ ...db, query: "SELECT REPLICATE(CAST(N'0' AS nvarchar(max)), 5000) + N'1' AS v", values: { v: 'v' } }, ctx({ env }));
  const v = cut.find(x => x.metric === 'v');
  assert.deepStrictEqual([v.quality, v.reason_code, v.value], ['collector_fail', 'sql_value_truncated', null], 'never ok 0');
  const short = await sqlc.collect({ ...db, query: "SELECT CAST(N'42' AS nvarchar(max)) AS v", values: { v: 'v' } }, ctx({ env }));
  assert.strictEqual(short.find(x => x.metric === 'v').value, 42, 'a short numeric string still reads');
  const other = await sqlc.collect({ ...db, query: "SELECT REPLICATE(CAST(N'x' AS nvarchar(max)), 300000) AS s, CAST(1 AS float) AS v", values: { v: 'v' } }, ctx({ env }));
  assert.strictEqual(other.find(x => x.metric === 'v').value, 1, 'a cut column that is not measured does not matter');
});

test('HTTP: exponent strings beyond the number range are parse failures', async () => {
  const s = await server();
  try {
    for (const q of ['1e999', '-1e999', '1E400']) {
      s.set(200, JSON.stringify({ status: 'UP', queue: q }));
      const v = (await httpc.collect({ url: s.url, values: { queue: 'body.queue' } }, ctx())).find(x => x.metric === 'queue');
      assert.deepStrictEqual([v.quality, v.reason_code, v.value], ['collector_fail', 'http_body_parse', null], q);
      assert.strictEqual(httpc.numberOf(q), null, q);
    }
    assert.strictEqual(httpc.numberOf('1e308'), 1e308, 'large but finite is a number');
  } finally { await s.close(); }
});

test('Retention: raw is deleted on time even when hourly is kept for less', { skip: skipNoDb }, async () => {
  const pool = await freshDb('fix2_ret');
  try {
    const cat = (await pool.request().query("SELECT id FROM signal_category WHERE code = 'app'")).recordset[0].id;
    const tid = (await pool.request().query("INSERT target (name) OUTPUT inserted.id VALUES (N'synthetic-fix2')")).recordset[0].id;
    const sid = (await pool.request().input('c', cat).input('t', tid).query("INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'r', @c, @t, 'r')")).recordset[0].id;
    const now = new Date(Math.floor(Date.now() / HOUR) * HOUR + 10 * 60e3);
    // a final hour two days ago: its raw row, its bucket and its hourly row
    const h = new Date(now.getTime() - 2 * DAY - 10 * 60e3);
    await pool.request().input('s', sid).input('h', sql.DateTime2(0), h).input('t', sql.DateTime2(3), new Date(h.getTime() + 60e3)).query(`
      INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq, applied_seq) VALUES (@s, @h, 1, 1, 0, 1, 1);
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, @t, 1, 1, 1, 0);
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count, is_final) VALUES (@s, @h, 1, 1, 1, 1, 1, 0, 0, 1)`);
    const s = { raw_days: '30', hourly_days: '1', heartbeat_days: '7', retention_batch: '100' };
    const first = await purgeWith(pool, s, now);
    assert.deepStrictEqual([first.sample_raw, first.sample_hourly], [0, 1], 'day 0: the 2-day-old hourly row goes, raw stays');
    const later = await purgeWith(pool, s, new Date(now.getTime() + 31 * DAY));
    assert.strictEqual(later.sample_raw, 1, 'day 31: the raw row is past raw_days and goes');
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM sample_raw')).recordset[0].n, 0);
  } finally { await pool.close(); }
});

test('Settings: protection, limits and audit use the stored key', { skip: skipNoDb }, async () => {
  const pool = await freshDb('fix2_set');
  const app = await startApp(pool);
  try {
    const ci = (await pool.request().query("SELECT CASE WHEN N'a' = N'A' THEN 1 ELSE 0 END AS ci")).recordset[0].ci;
    const c = await client(app.base);
    if (!ci) {   // a case-sensitive database finds no row for another spelling
      await assert.rejects(c.put('/api/v1/admin/settings/RAW_DAYS', { value: '0' }), e => e.status === 404);
      return;
    }
    await assert.rejects(c.put('/api/v1/admin/settings/RAW_DAYS', { value: '0' }), e => e.status === 400, 'range check under another case');
    await assert.rejects(c.put('/api/v1/admin/settings/Retention_Batch', { value: '1' }), e => e.status === 400);
    await assert.rejects(c.put('/api/v1/admin/settings/Finalized_Before_UTC', { value: '2026-01-01T00:00:00Z' }), e => e.status === 400, 'system key under another case');
    const set = await settingsOf(pool);
    assert.deepStrictEqual([set.raw_days, set.retention_batch, set.finalized_before_utc], ['30', '5000', ''], 'nothing written');
    assert.deepStrictEqual(await c.put('/api/v1/admin/settings/Raw_Days', { value: '5', expected_value: '30', confirm: { kind: 'delete', before_utc: null } }), { key: 'raw_days', value: '5' });
    const a = (await pool.request().query("SELECT TOP (1) entity_id FROM audit_log WHERE entity = 'setting' ORDER BY id DESC")).recordset[0];
    assert.strictEqual(a.entity_id, 'raw_days', 'audited under the stored key');
  } finally { await app.close(); await pool.close(); }
});

test('Engine: a target change without an open alert starts the state over; ack and audit commit together', { skip: skipNoDb }, async () => {
  const pool = await freshDb('fix2_key');
  const s = await server();
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'fix2-http', interval_s: 1, timeout_ms: 2000, config_json: { url: s.url } });
    const tA = await c.post('/api/v1/admin/targets', { name: 't-fix2-a' });
    const tB = await c.post('/api/v1/admin/targets', { name: 't-fix2-b' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'fix2', category_id: cats.app, target_id: tA.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'low', red_on: 0, enter_n: 2, exit_n: 1 });
    const cycle = () => app.engine.runCycle({ force: true });
    const open = async () => (await pool.request().input('s', sig.id).query("SELECT id, dedup_key, status FROM alert WHERE signal_id = @s AND status <> 'resolved'")).recordset;

    s.set(500, '{"status":"DOWN"}');
    await cycle();                                           // A fails once: 1 of 2
    assert.notStrictEqual((await stateOf(pool, sig.id)).state, 'red');
    await c.put(`/api/v1/admin/signals/${sig.id}`, { target_id: tB.id });
    await cycle();                                           // B's first failure must not finish A's count
    const st = await stateOf(pool, sig.id);
    assert.notStrictEqual(st.state, 'red', 'one failure of the new target is not enter_n=2');
    assert.strictEqual(st.pending_count, 1, 'count restarted for the new target');
    assert.strictEqual((await open()).length, 0, 'no alert');
    await cycle();
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'red', 'second failure of B');
    const [al] = await open();
    assert.ok(al.dedup_key.includes(`:${tB.id}:`), 'alert is for the new target');

    // ack + audit: a failing audit write leaves the alert open
    await pool.request().batch("CREATE TRIGGER t_fail_ack ON audit_log AFTER INSERT AS IF EXISTS (SELECT 1 FROM inserted WHERE entity = 'alert') THROW 50000, 'test: audit failed', 1;");
    await assert.rejects(c.post(`/api/v1/alerts/${al.id}/ack`, {}), e => e.status === 500);
    assert.strictEqual((await open())[0].status, 'open', 'ack rolled back with its audit row');
    await pool.request().batch('DROP TRIGGER t_fail_ack');
    await c.post(`/api/v1/alerts/${al.id}/ack`, {});
    assert.strictEqual((await open())[0].status, 'ack');
  } finally { await app.close(); await s.close(); await pool.close(); }
});

test('Maintenance: a run still going is not overlapped', { skip: skipNoDb }, async () => {
  const pool = await freshDb('fix2_mt');
  const lock = new sql.Transaction(pool);
  try {
    const tick = createMaintenance({ pool, everyMs: 0 });
    const s = await settingsOf(pool);
    await lock.begin();
    // the first run waits on this row (a real change: a no-op update leaves the page clean and a reader may skip the lock)
    await new sql.Request(lock).query("UPDATE setting SET updated_utc = SYSUTCDATETIME() WHERE [key] = 'accept_hours'");
    const first = tick(s);
    await sleep(300);
    const second = await Promise.race([tick(s), sleep(2000).then(() => 'still waiting')]);
    assert.deepStrictEqual(second, { skipped: 'busy' }, 'the second call does not start a run of its own');
    await lock.rollback();
    assert.deepStrictEqual(await first, { done: true });
    assert.deepStrictEqual(await tick(s), { done: true }, 'the next call runs once the first has finished');
  } finally { await lock.rollback().catch(() => {}); await pool.close(); }
  const main = fs.readFileSync(path.join(__dirname, '../src/server/main.js'), 'utf8');
  assert.ok(!/setInterval\([^)]*maintenance/.test(main), 'the timer schedules the next run after the previous one');
});

test('Migrations: 001 holds what 002 added; a database from the earlier 001 is refused, not patched', { skip: skipNoDb }, async () => {
  // before the pilot candidate 001 may be rewritten (master plan A1′); FROZEN.json lists what can no longer change
  const files = fs.readdirSync(MIGRATIONS).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort();
  assert.strictEqual(files[0], '001_init.sql', '001 is the first file; later numbered files may follow')
  const frozen = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, 'FROZEN.json'), 'utf8')).frozen;
  const sha = f => crypto.createHash('sha256').update(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')).digest('hex');
  for (const [f, h] of Object.entries(frozen)) assert.strictEqual(sha(f), h, `${f} is frozen`);

  const name = 'mmp_t_fix2_up';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().batch(`IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}] END; CREATE DATABASE [${name}]`);
  await m.close();
  const pool = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: name }), { retries: 1 });
  try {
    await migrate(pool, { dir: MIGRATIONS });
    const cols = (await pool.request().query(`SELECT OBJECT_NAME(object_id) + '.' + name AS c FROM sys.columns
      WHERE (object_id = OBJECT_ID('sample_raw') AND name = 'config_version') OR (object_id = OBJECT_ID('alert') AND name = 'resolved_reason') OR (object_id = OBJECT_ID('signal_state') AND name = 'eval_key')`)).recordset.map(r => r.c).sort();
    assert.deepStrictEqual(cols, ['alert.resolved_reason', 'sample_raw.config_version', 'signal_state.eval_key']);
    const reasons = (await pool.request().query("SELECT reason_code FROM failure_class_map WHERE reason_code IN ('http_request_error', 'sql_value_truncated', 'secret_env_forbidden')")).recordset.length;
    assert.strictEqual(reasons, 3);
    const set = await settingsOf(pool);
    assert.deepStrictEqual([set.accept_hours, set.finalized_before_utc, set.engine_generation], ['24', '', '0']);
    // the 001 released with 1a (before the fold) ran here: refused with nothing changed
    await pool.request().query("UPDATE schema_version SET script_hash = '10a0bfa778b51a56f5ba1886968329b49becb2184f0c224e78674ec8a1ec2ffc' WHERE version = 1");
    await assert.rejects(migrate(pool, { dir: MIGRATIONS }), e => e.code === 'schema_refused' && e.problems[0].code === 'hash_mismatch');
  } finally { await pool.close(); }
});
