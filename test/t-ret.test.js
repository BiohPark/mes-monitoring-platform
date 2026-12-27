'use strict';
// T-RET (rollup v2, P-3): synthetic raw samples over ~37 days (KST midnights and a month end) -> roll, finalize, purge.
// Hourly rows match raw (count/sum/min/max/failures per config_version), seconds per shown state sum to the hour, a
// silent hour is unknown, raw rows go only with final buckets past raw_days, daily aggregates use Asia/Seoul dates.
// Write contract (S-29): late samples, retry cursor, config version, one storage writer with the job running alongside.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, purgeWith } = require('./helpers');
const { roll, finalize, daily, stateSeconds, localParts } = require('../src/server/retention');
const { createFakeTarget } = require('../tools/fake-target');

const HOUR = 3600e3, DAY = 24 * HOUR;
const START = new Date('2026-10-25T00:00:00Z');
const END = new Date('2026-11-30T18:30:00Z');          // 2026-12-01 03:30 KST: right after the month end
const STEP_MIN = 10;
const N = Math.floor((END - START) / (STEP_MIN * 60e3));
const q = async (pool, text) => (await pool.request().query(text)).recordset;

test('stateSeconds: milliseconds rounded once, an hour is always 3600', () => {
  const h = new Date('2026-12-01T00:00:00Z'); const e = new Date(h.getTime() + HOUR);
  const s = stateSeconds('green', [{ at_utc: new Date(h.getTime() + 500), key: 'hold' }, { at_utc: new Date(h.getTime() + 1800500), key: 'red' }], h, e);
  assert.strictEqual(Object.values(s).reduce((a, b) => a + b, 0), 3600);
  assert.deepStrictEqual(s, { green: 1, hold: 1800, red: 1799 });
});

test('T-RET: roll, finalize, purge and KST daily aggregates', { skip: skipNoDb, timeout: 300e3 }, async () => {
  const pool = await freshDb('ret');
  try {
    const cat = (await q(pool, "SELECT id FROM signal_category WHERE code = 'app'"))[0].id;
    const tid = (await q(pool, "INSERT target (name) OUTPUT inserted.id VALUES (N'synthetic-ret')"))[0].id;
    const sid = (await q(pool, `INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'ret metric', ${cat}, ${tid}, 'v')`))[0].id;
    // samples every 10 minutes, except a silent day (2026-11-10 UTC); failures every 7th and 11th
    await pool.request().input('s', sql.Int, sid).input('st', sql.DateTime2(3), START).input('n', sql.Int, N).query(`
      WITH n AS (SELECT TOP (@n) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality, reason_code)
      SELECT @s, DATEADD(minute, ${STEP_MIN} * i, @st), 1, 1,
        CASE WHEN i % 7 = 3 OR i % 11 = 5 THEN NULL ELSE CAST(i % 100 AS float) END,
        CASE WHEN i % 7 = 3 THEN 1 WHEN i % 11 = 5 THEN 2 ELSE 0 END,
        CASE WHEN i % 7 = 3 THEN 'http_5xx' WHEN i % 11 = 5 THEN 'sql_syntax' END FROM n
      WHERE CAST(DATEADD(minute, ${STEP_MIN} * i, @st) AS date) <> '2026-11-10';
      INSERT bucket_state (signal_id, hour_utc, config_version, max_seq)
      SELECT signal_id, DATEADD(hour, DATEDIFF(hour, '2000-01-01', observed_utc), '2000-01-01'), config_version, MAX(ingest_seq) FROM sample_raw GROUP BY signal_id, DATEADD(hour, DATEDIFF(hour, '2000-01-01', observed_utc), '2000-01-01'), config_version;
      -- shown history: green from the start, red 2026-11-20 10:30..11:15, held 11:15..12:00, switched off 12:00..13:00, green after
      INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, reason_code, kind) VALUES
        (@s, 'gray', 'green', NULL, @st, NULL, 'shown'),
        (@s, 'green', 'red', NULL, '2026-11-20T10:30:00', 'http_5xx', 'shown'),
        (@s, 'red', 'green', NULL, '2026-11-20T10:40:00', NULL, 'raw'),   -- what the samples said: not counted
        (@s, 'red', 'gray', 'hold', '2026-11-20T11:15:00', 'hold', 'shown'),
        (@s, 'gray', 'gray', 'unknown', '2026-11-20T12:00:00', 'signal_disabled', 'shown'),
        (@s, 'gray', 'green', NULL, '2026-11-20T13:00:00', NULL, 'shown');`);

    assert.ok(await roll(pool, { limit: 5000 }) > 800, 'every dirty bucket rolled');
    const f = await finalize(pool, { maxHours: 2000 });
    assert.ok(f.hours > 800);
    // hourly = raw, hour by hour
    const diff = await q(pool, `SELECT COUNT(*) AS n FROM (
        SELECT DATEADD(hour, DATEDIFF(hour, '2000-01-01', observed_utc), '2000-01-01') AS h, SUM(CASE WHEN quality = 0 AND value IS NOT NULL THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN quality = 0 THEN value END) AS v,
          SUM(CASE WHEN quality = 1 THEN 1 ELSE 0 END) AS tf, SUM(CASE WHEN quality = 2 THEN 1 ELSE 0 END) AS cf
        FROM sample_raw WHERE signal_id = ${sid} GROUP BY DATEADD(hour, DATEDIFF(hour, '2000-01-01', observed_utc), '2000-01-01')) r
      FULL JOIN (SELECT hour_utc, ok_count, value_sum, target_fail_count, collector_fail_count FROM sample_hourly WHERE signal_id = ${sid} AND ok_count + target_fail_count + collector_fail_count > 0) h ON h.hour_utc = r.h
      WHERE r.h IS NULL OR h.hour_utc IS NULL OR r.ok <> h.ok_count OR ISNULL(r.v, -1) <> ISNULL(h.value_sum, -1) OR r.tf <> h.target_fail_count OR r.cf <> h.collector_fail_count`);
    assert.strictEqual(diff[0].n, 0, 'each hour summarizes its raw rows');
    // seconds: every final hour sums to 3600; the hours with red, hold and off; a silent hour is unknown, not green
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM sample_hourly WHERE signal_id = ${sid} AND green_s + amber_s + red_s + unknown_s + hold_s + disabled_s <> 3600`))[0].n, 0);
    const hourOf = async t => (await q(pool, `SELECT green_s, red_s, unknown_s, hold_s, disabled_s FROM sample_hourly WHERE signal_id = ${sid} AND hour_utc = '${t}'`))[0];
    assert.deepStrictEqual(await hourOf('2026-11-20T10:00:00'), { green_s: 1800, red_s: 1800, unknown_s: 0, hold_s: 0, disabled_s: 0 }, 'the raw transition does not count');
    assert.deepStrictEqual(await hourOf('2026-11-20T11:00:00'), { green_s: 0, red_s: 900, unknown_s: 0, hold_s: 2700, disabled_s: 0 });
    assert.deepStrictEqual(await hourOf('2026-11-20T12:00:00'), { green_s: 0, red_s: 0, unknown_s: 0, hold_s: 0, disabled_s: 3600 });
    assert.deepStrictEqual(await hourOf('2026-11-10T05:00:00'), { green_s: 0, red_s: 0, unknown_s: 3600, hold_s: 0, disabled_s: 0 }, 'no sample: unknown, and the row exists');
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM bucket_state WHERE is_final = 0`))[0].n, 0, 'every closed hour is final');

    // daily: KST dates; the month end; counts equal raw by KST date
    const d = await daily(pool, sid);
    const byDate = Object.fromEntries(d.map(r => [r.local_date, r]));
    const rawKst = await q(pool, `SELECT CONVERT(char(10), CAST((observed_utc AT TIME ZONE 'UTC') AT TIME ZONE 'Korea Standard Time' AS date), 23) AS d, COUNT(*) AS n
      FROM sample_raw WHERE signal_id = ${sid} GROUP BY CAST((observed_utc AT TIME ZONE 'UTC') AT TIME ZONE 'Korea Standard Time' AS date)`);
    for (const r of rawKst) assert.strictEqual(byDate[r.d].count, r.n, `count on ${r.d}`);
    assert.ok(byDate['2026-11-30'] && byDate['2026-12-01'], 'both sides of the month end');
    const nov20 = byDate['2026-11-20'];
    assert.strictEqual(nov20.green_s + nov20.red_s + nov20.unknown_s + nov20.hold_s + nov20.disabled_s + nov20.amber_s, 86400);

    // purge on 2026-12-01 03:30 KST, raw_days 30: final buckets before 2026-11-01 lose their raw rows and themselves
    const s = { raw_days: '30', hourly_days: '730', heartbeat_days: '7', retention_batch: '500' };
    const before = (await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE observed_utc >= '2026-10-31T18:00:00'`))[0].n;
    const hourlyBefore = (await q(pool, 'SELECT COUNT(*) AS n FROM sample_hourly'))[0].n;
    const p = await purgeWith(pool, s, END);
    assert.ok(p.sample_raw > 0 && p.bucket_state > 0);
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE observed_utc < '2026-10-31T18:00:00'`))[0].n, 0, 'older than raw_days: gone');
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE observed_utc >= '2026-10-31T18:00:00'`))[0].n, before, 'inside raw_days: kept');
    assert.strictEqual((await q(pool, 'SELECT COUNT(*) AS n FROM sample_hourly'))[0].n, hourlyBefore, 'hourly kept (hourly_days)');
    assert.strictEqual((await q(pool, 'SELECT COUNT(*) AS n FROM state_transition'))[0].n, 6, 'history untouched');
    // a non-final bucket is never purged, however old
    await pool.request().query(`INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) VALUES (${sid}, '2026-09-01T00:00:00', 1, 0, 1, 0);
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${sid}, '2026-09-01T00:10:00', 1, 1, 1, 0)`);
    // ... nor a final bucket that is dirty again; an hourly row not final is not purged by a short hourly_days
    await pool.request().query(`INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) VALUES (${sid}, '2026-09-02T00:00:00', 1, 1, 1, 5);
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${sid}, '2026-09-02T00:10:00', 1, 1, 1, 0);
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, is_final) VALUES (${sid}, '2026-09-03T00:00:00', 1, 1, 0, 0, 0)`);
    await purgeWith(pool, { ...s, hourly_days: '1' }, END);
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE observed_utc < '2026-10-01'`))[0].n, 2);
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM sample_hourly WHERE hour_utc = '2026-09-03T00:00:00'`))[0].n, 1, 'not final: kept');
  } finally { await pool.close(); }
});

test('U6: an hour without a sample keeps the recorded state until the sample before it is too old', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('ret_u6');
  try {
    const cat = (await q(pool, "SELECT id FROM signal_category WHERE code = 'app'"))[0].id;
    const tid = (await q(pool, "INSERT target (name) OUTPUT inserted.id VALUES (N'synthetic-u6')"))[0].id;
    const src = (await q(pool, "INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) OUTPUT inserted.id VALUES ('http_check', 'agentless', N'two hours', N'{}', 7200, 2000, 100, 1048576)"))[0].id;
    // one with the default rule, one never stale, one without a source: the same history, samples at 00:10 and 02:10, then none
    const ids = [];
    for (const [name, source, stale] of [['rule', src, 300], ['never', src, 0], ['lone', 'NULL', 300], ['failed', src, 300]]) {
      const id = (await q(pool, `INSERT signal (name, category_id, target_id, metric, source_id, stale_after_s) OUTPUT inserted.id VALUES (N'${name}', ${cat}, ${tid}, 'v_${name}', ${source}, ${stale})`))[0].id; ids.push(id);
      await pool.request().query(`INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${id}, '2026-11-20T00:10:00', 1, 1, 1, 0), (${id}, '2026-11-20T02:10:00', 1, 1, ${name === 'failed' ? 'NULL, 2' : '1, 0'});
        INSERT bucket_state (signal_id, hour_utc, config_version, max_seq) SELECT ${id}, h, 1, 0 FROM (VALUES ('2026-11-20T00:00:00'), ('2026-11-20T01:00:00'), ('2026-11-20T02:00:00'), ('2026-11-20T03:00:00'), ('2026-11-20T04:00:00'), ('2026-11-20T05:00:00')) v(h);
        INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, reason_code, kind) VALUES (${id}, 'gray', 'green', NULL, '2026-11-20T00:00:00', NULL, 'shown'),
          (${id}, 'green', 'red', NULL, '2026-11-20T03:30:00', NULL, 'shown'), (${id}, 'red', 'gray', 'hold', '2026-11-20T04:45:00', 'hold', 'shown')`);
    }
    await roll(pool, { limit: 5000 }); await finalize(pool, { maxHours: 6 });
    const hour = async (id, h) => Object.values((await q(pool, `SELECT green_s, amber_s, red_s, unknown_s, hold_s, disabled_s FROM sample_hourly WHERE signal_id = ${id} AND hour_utc = '2026-11-20T0${h}:00:00'`))[0]);
    for (const id of ids.slice(0, 2)) {
      assert.deepStrictEqual(await hour(id, 1), [3600, 0, 0, 0, 0, 0], 'the empty hour between two samples that came in time');
      assert.deepStrictEqual(await hour(id, 3), [1800, 0, 1800, 0, 0, 0], 'with the changes in it');
      // the last sample 02:10 is good until 04:15 (7200 + 300 s): then unknown, and the hold stays a hold
      assert.deepStrictEqual(await hour(id, 4), [0, 0, 900, 1800, 900, 0]);
      assert.deepStrictEqual(await hour(id, 5), [0, 0, 0, 0, 3600, 0]);
    }
    assert.deepStrictEqual(await hour(ids[2], 1), [0, 0, 0, 3600, 0, 0], 'without a source there is no rhythm to go by: unknown, as before');
    assert.deepStrictEqual([await hour(ids[3], 1), await hour(ids[3], 3)], [[3600, 0, 0, 0, 0, 0], [0, 0, 0, 3600, 0, 0]], 'a failed collection carries no state over an hour');
  } finally { await pool.close(); }
});

test('S-29: late samples, retry cursor, config version, one storage writer', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('ret_w');
  const fake = createFakeTarget(); const port = await fake.listen();
  let clock = Date.now();
  const app = await startApp(pool, { now: () => new Date(clock) });
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'w', interval_s: 1, timeout_ms: 2000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const tg = await c.post('/api/v1/admin/targets', { name: 'w-t' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'w-s', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    const raws = async () => (await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = ${sig.id}`))[0].n;
    const version = async () => (await q(pool, `SELECT config_version FROM signal WHERE id = ${sig.id}`))[0].config_version;

    await app.engine.runCycle({ force: true });
    assert.strictEqual(await raws(), 1);
    const b = (await q(pool, `SELECT dirty, max_seq FROM bucket_state WHERE signal_id = ${sig.id}`))[0];
    assert.ok(b.dirty && b.max_seq > 0, 'the bucket is marked and knows its last row');
    const st = (await q(pool, `SELECT last_gen, last_seq FROM signal_state WHERE signal_id = ${sig.id}`))[0];
    assert.strictEqual(st.last_gen, app.engine.generation, 'cursor = (generation, seq)');

    // a commit whose acknowledgement is lost: the retry finds the result applied and does not apply it again
    const commit = sql.Transaction.prototype.commit; let lost = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost) { lost = true; throw Object.assign(new Error('socket hang up'), { code: 'ESOCKET' }); } return r; };
    const trBefore = (await q(pool, `SELECT COUNT(*) AS n FROM state_transition WHERE signal_id = ${sig.id}`))[0].n;
    fake.setMode('down500');
    try { await app.engine.runCycle({ force: true }); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(lost, 'an acknowledgement was lost');
    assert.strictEqual(await raws(), 2, 'one sample for the one result');
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM state_transition WHERE signal_id = ${sig.id}`))[0].n, trBefore + 1, 'one transition');
    const lostAlert = (await q(pool, `SELECT id, notify_count FROM alert WHERE signal_id = ${sig.id} AND status = 'open'`))[0];
    assert.strictEqual(lostAlert.notify_count, 1, 'its notification, lost with the acknowledgement, is sent at the end of the cycle');

    // the meaning changes after the cycle read it: the result is dropped, nothing is written for the old meaning
    fake.setMode('ok');
    // (the engine's transaction reads the version; another connection changes it just before — not blocked by the applock)
    const VERSION = /^SELECT s\.id, s\.target_id,[^()]* s\.config_version[\s\S]* WHERE s\.id = @id$/;
    const query0 = sql.Request.prototype.query; let bumped = false;
    sql.Request.prototype.query = function (text, ...a) {
      if (!bumped && VERSION.test(text)) { bumped = true; return pool.request().query(`UPDATE signal SET config_version = config_version + 1 WHERE id = ${sig.id}`).then(() => query0.call(this, text, ...a)); }
      return query0.call(this, text, ...a);
    };
    let res; try { res = await app.engine.runCycle({ force: true }); } finally { sql.Request.prototype.query = query0; }
    assert.ok(bumped);
    assert.strictEqual(res.discarded, 1);
    assert.strictEqual(await raws(), 2, 'no sample under either meaning');
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await q(pool, `SELECT TOP (1) config_version FROM sample_raw WHERE signal_id = ${sig.id} ORDER BY ingest_seq DESC`))[0].config_version, await version(), 'the next cycle writes under the new meaning');
    // what changes the meaning: the source's configuration, the unit; not a threshold
    const v0 = await version();
    await c.put(`/api/v1/admin/sources/${src.id}`, { config_json: { url: `http://127.0.0.1:${port}/health?x=1` } });
    await c.put(`/api/v1/admin/signals/${sig.id}`, { unit: 'ms' });
    await c.put(`/api/v1/admin/policies/${(await c.get('/api/v1/admin/policies')).find(p => p.signal_id === sig.id).id}`, { enter_n: 2 });
    await c.put(`/api/v1/admin/signals/${sig.id}`, { name: 'renamed', config_version: 99, target_id: String(tg.id) });
    assert.strictEqual(await version(), v0 + 2, 'source config and unit count; a threshold, a name, a version sent by the client and "7" for 7 do not');
    // the daily table: samples of the current meaning only; today's seconds are provisional (not closed yet)
    await app.engine.runCycle({ force: true }); await roll(pool);
    const today = (await daily(pool, sig.id)).find(r => r.local_date === localParts(new Date(), 'Asia/Seoul').date);
    assert.ok(today && today.provisional, 'today is provisional');
    const cur = (await q(pool, `SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = ${sig.id} AND config_version = (SELECT config_version FROM signal WHERE id = ${sig.id})`))[0].n;
    assert.ok(today.other_meaning_count > 0, 'samples of earlier meanings are counted apart');
    assert.strictEqual(today.count, cur, 'count = samples of the current meaning only');
    assert.ok(today.green_s + today.red_s + today.unknown_s > 0, 'seconds before the hour closes');
    // a bucket already final takes no new raw row: late
    await pool.request().query(`UPDATE bucket_state SET is_final = 1 WHERE signal_id = ${sig.id}`);
    const lateBefore = (await q(pool, `SELECT COUNT(*) AS n FROM late_samples`))[0].n; const rawB = await raws();
    await app.engine.runCycle({ force: true });
    assert.deepStrictEqual([(await q(pool, `SELECT COUNT(*) AS n FROM late_samples`))[0].n - lateBefore, await raws() - rawB], [1, 0], 'into a final bucket: late');
    await pool.request().query(`UPDATE bucket_state SET is_final = 0 WHERE signal_id = ${sig.id}`);

    // a sample for a closed hour goes to late_samples and changes no summary
    await pool.request().query(`UPDATE setting SET value = '${new Date(Math.floor(clock / HOUR) * HOUR).toISOString()}' WHERE [key] = 'finalized_before_utc'`);
    clock -= 2 * HOUR;
    const rawBefore = await raws(); const late0 = (await q(pool, `SELECT COUNT(*) AS n FROM late_samples WHERE signal_id = ${sig.id}`))[0].n;
    await app.engine.runCycle({ force: true });
    assert.strictEqual(await raws(), rawBefore);
    assert.strictEqual((await q(pool, `SELECT COUNT(*) AS n FROM late_samples WHERE signal_id = ${sig.id}`))[0].n, late0 + 1);
    clock += 2 * HOUR;

    // engine and job together: no deadlock, no key error, totals exact
    await pool.request().query("UPDATE setting SET value = '' WHERE [key] = 'finalized_before_utc'");
    const errors = [];
    for (let i = 0; i < 10; i++) {
      clock += 60e3;
      const [cy] = await Promise.all([app.engine.runCycle({ force: true }), roll(pool), finalize(pool, { selfId: app.engine.selfSignalId })].map(p => p.catch(e => { errors.push(e.number || e.code); return null; })));
      if (cy && cy.save_failed) errors.push(`save_failed ${cy.save_failed}`);
    }
    assert.deepStrictEqual(errors, []);
    await roll(pool);
    const sum = (await q(pool, `SELECT SUM(ok_count + target_fail_count + collector_fail_count) AS n FROM sample_hourly WHERE signal_id = ${sig.id}`))[0].n;
    assert.strictEqual(sum, await raws(), 'every raw row is in exactly one summary');
  } finally { await app.close(); await fake.close(); await pool.close(); }
});
