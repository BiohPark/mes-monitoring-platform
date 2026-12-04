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
  const nbsp = ' '.repeat(1100) + '7';
  const vc = { type: sql.VarChar, length: M };
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, 1252), false, 'single byte: 1101 bytes');
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, 65001), false, 'UTF-8: 2201 bytes');
  assert.strictEqual(sqlc.maybeCut(nbsp, vc, 4097, null), true, 'code page unknown: counted at the widest');
  assert.strictEqual(sqlc.maybeCut(' '.repeat(4096), vc, 4097, 1252), true, 'single byte at the cap');
  assert.strictEqual(sqlc.maybeCut('\u3000'.repeat(2048) + '\ufffd', vc, 4097, 949), true, 'double byte cut: 4097 bytes, the last half character decodes as one');
  assert.strictEqual(sqlc.maybeCut('\u3000'.repeat(2000), vc, 4097, 949), false);
  assert.strictEqual(sqlc.maybeCut('0'.repeat(3001), vc, 4097, null), false, 'ASCII is one byte in every code page');
  assert.strictEqual(sqlc.maybeCut('0'.repeat(2048), { type: sql.NVarChar, length: M }, 4097), true, 'nvarchar: 2 bytes a unit');
  assert.strictEqual(sqlc.maybeCut('0'.repeat(2000), { type: sql.NVarChar, length: M }, 4097), false);
  assert.strictEqual(sqlc.maybeCut(Buffer.alloc(4096), { type: sql.VarBinary, length: M }, 4097), true);
  assert.strictEqual(sqlc.maybeCut('0'.repeat(8000), { type: sql.VarChar, length: 8000 }, 4097), false, 'TEXTSIZE does not cut varchar(n)');
});
