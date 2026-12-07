'use strict';
// P-6 (re-review 3-5): a varchar value is measured in the bytes the server keeps for it. Non-ASCII text is re-encoded in
// the code page the server reports for the column, so a single-byte code page is not counted at 4 bytes a character.
const test = require('node:test');
const assert = require('node:assert');
const sqlc = require('../src/server/collectors/sql');
const { dbConfig, connect } = require('../src/server/db');
const { sql, skipNoDb, dbEnv, ensureReader } = require('./helpers');

const ctx = (extra = {}) => ({ env: {}, timeout_ms: 3000, max_rows: 100, max_bytes: 4096, ...extra });
const M = 65535;

test('SQL: varchar bytes follow the column code page (single-byte, UTF-8, double-byte)', { skip: skipNoDb }, async () => {
  const env = await ensureReader('p6');
  const db = { server: '127.0.0.1', port: Number(process.env.EMS_TEST_DB_PORT || 14330), database: 'master', user_env: 'EMS_SRC_READER_USER', password_env: 'EMS_SRC_READER_PASSWORD', trust_cert: true };
  const expr = (ch, n, coll) => `CAST(REPLICATE(CAST(${ch} AS nvarchar(max)), ${n}) + N'7' COLLATE ${coll} AS varchar(max))`;
  const cases = [
    // [what, expression, server bytes] — each reads as 7 under the 4096-byte cap
    ['ASCII x3000, code page 1252 (read as cut before)', expr("N'0'", 3000, 'Latin1_General_100_CI_AS'), 3001],
    ['no-break space x1100, code page 1252', expr('NCHAR(160)', 1100, 'Latin1_General_100_CI_AS'), 1101],
    ['no-break space x1100, UTF-8', expr('NCHAR(160)', 1100, 'Latin1_General_100_CI_AS_SC_UTF8'), 2201],
    ['ideographic space x1100, code page 949', expr('NCHAR(12288)', 1100, 'Korean_Wansung_CI_AS'), 2201],
    ['ideographic space x1360, UTF-8 (4081 bytes, under the cap)', expr('NCHAR(12288)', 1360, 'Latin1_General_100_CI_AS_SC_UTF8'), 4081],
  ];
  const m = await connect(dbConfig({ ...dbEnv(), EMS_DB_NAME: 'master' }), { retries: 1 });
  try {
    for (const [what, e, bytes] of cases) {
      const dl = (await m.request().query(`SELECT DATALENGTH(${e}) AS n`)).recordset[0].n;   // bigint, read as a string
      assert.strictEqual(Number(dl), bytes, `${what}: DATALENGTH`);
      const v = (await sqlc.collect({ ...db, query: `SELECT ${e} AS v`, values: { v: 'v' } }, ctx({ env }))).find(x => x.metric === 'v' || x.metric === '*');
      assert.deepStrictEqual([v.quality, v.value], ['ok', 7], `${what}: ${v.reason_code}`);
    }
  } finally { await m.close(); }
  // past the cap in a single-byte code page: cut, never read as a number
  const over = (await sqlc.collect({ ...db, query: `SELECT ${expr('NCHAR(160)', 5000, 'Latin1_General_100_CI_AS')} AS v`, values: { v: 'v' } }, ctx({ env, max_bytes: 1 << 20 })))
    .find(x => x.metric === 'v');
  assert.strictEqual(over.quality, 'ok', 'under a 1 MiB cap the same column reads');
  const cut = (await sqlc.collect({ ...db, query: `SELECT ${expr('NCHAR(160)', 5000, 'Latin1_General_100_CI_AS')} AS v`, values: { v: 'v' } }, ctx({ env })))
    .find(x => x.metric === 'v' || x.metric === '*');
  assert.deepStrictEqual([cut.quality, cut.value], ['collector_fail', null]);
  assert.ok(['sql_value_truncated', 'sql_row_limit'].includes(cut.reason_code), cut.reason_code);
});

test('SQL: byte units without a server (column types, code pages, unknown code page)', () => {
  const nbsp = '\u00a0'.repeat(1100) + '7';
  const vc = { type: sql.VarChar, length: M };
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, 1252), false, 'single byte: 1101 bytes');
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, 65001), false, 'UTF-8: 2201 bytes');
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, null), true, 'code page unknown: counted at the widest');
  assert.strictEqual(sqlc.maybeCut('\u00a0'.repeat(4096), vc, 4097, 1252), true, 'single byte at the cap');
  assert.strictEqual(sqlc.maybeCut('\u3000'.repeat(2048) + '\ufffd', vc, 4097, 949), true, 'double byte cut: 4097 bytes, the last half character decodes as one');
  assert.strictEqual(sqlc.maybeCut('\u3000'.repeat(2000), vc, 4097, 949), false);
  assert.strictEqual(sqlc.maybeCut('0'.repeat(3001), vc, 4097, null), false, 'ASCII is one byte in every code page');
  assert.strictEqual(sqlc.maybeCut('0'.repeat(2048), { type: sql.NVarChar, length: M }, 4097), true, 'nvarchar: 2 bytes a unit');
  assert.strictEqual(sqlc.maybeCut('0'.repeat(2000), { type: sql.NVarChar, length: M }, 4097), false);
  assert.strictEqual(sqlc.maybeCut(Buffer.alloc(4096), { type: sql.VarBinary, length: M }, 4097), true);
  assert.strictEqual(sqlc.maybeCut('0'.repeat(8000), { type: sql.VarChar, length: 8000 }, 4097), false, 'TEXTSIZE does not cut varchar(n)');
});

// Review (rollup v2 ①②, 6): the code-page lookup runs once per result column, and the engine deadline cancels it.
test('SQL: one code-page lookup per column, cancelled with the engine deadline', { skip: skipNoDb }, async () => {
  const env = await ensureReader('p6');
  const db = { server: '127.0.0.1', port: Number(process.env.EMS_TEST_DB_PORT || 14330), database: 'master', user_env: 'EMS_SRC_READER_USER', password_env: 'EMS_SRC_READER_PASSWORD', trust_cert: true };
  const e = "CAST(REPLICATE(CAST(NCHAR(160) AS nvarchar(max)), 1100) + N'7' COLLATE Latin1_General_100_CI_AS AS varchar(max))";
  const q = sql.Request.prototype.query;
  let lookups = 0, cancelled = 0, hang = false;
  sql.Request.prototype.query = function (text, ...rest) {
    if (typeof text === 'string' && text.includes('dm_exec_describe_first_result_set')) {
      lookups++;
      if (hang) {   // a slow metadata answer: only cancel() ends it
        const c = this.cancel.bind(this);
        return new Promise((_, reject) => { this.cancel = () => { cancelled++; c(); reject(new Error('cancelled')); return true; }; });
      }
    }
    return q.call(this, text, ...rest);
  };
  try {
    const out = await sqlc.collect({ ...db, query: `SELECT ${e} AS v`, values: { a: 'v', b: 'v', c: 'v' } }, ctx({ env }));
    assert.deepStrictEqual(out.filter(x => x.metric !== 'row_count').map(x => [x.metric, x.quality, x.value]), [['a', 'ok', 7], ['b', 'ok', 7], ['c', 'ok', 7]]);
    assert.strictEqual(lookups, 1, 'three metrics on one column: one lookup');
    lookups = 0; hang = true;
    const ac = new AbortController();
    const t0 = Date.now();
    const p = sqlc.collect({ ...db, query: `SELECT ${e} AS v`, values: { a: 'v' } }, ctx({ env, timeout_ms: 20000, signal: ac.signal }));
    while (!lookups && Date.now() - t0 < 10000) await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(lookups, 1);
    ac.abort();   // the engine deadline
    const res = await p;
    assert.strictEqual(cancelled, 1, 'the lookup was cancelled, not left to its own request timeout');
    assert.deepStrictEqual(res, [{ metric: '*', value: null, quality: 'collector_fail', reason_code: 'plat_adapter_error' }],
      'an aborted collection fails as aborted, not as a cut value');
    assert.ok(Date.now() - t0 < 10000);
  } finally { sql.Request.prototype.query = q; }
});
