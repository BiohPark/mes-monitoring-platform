'use strict';
// CI: migrations on two paths.
//   1. new install — an empty database gets every file in db/migrations.
//   2. upgrade — for every earlier release point (001, 001+002, …) a database is built with only those files,
//      then the full folder is applied on top.
// Every path must apply each file once, report no `migration_changed_after_apply`, change nothing on a second run,
// and end with the same schema and seed rows as the new install (columns, indexes, row counts per table).
// Needs MMP_SA_PASSWORD (+ MMP_TEST_DB_HOST / MMP_TEST_DB_PORT). Databases are named mmp_ci_mig_* and dropped at the end.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { dbConfig, connect, migrate } = require('../../src/server/db');

const DIR = path.join(__dirname, '../../db/migrations');
const FILES = fs.readdirSync(DIR).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort();
const env = name => ({
  MMP_DB_SERVER: process.env.MMP_TEST_DB_HOST || '127.0.0.1', MMP_DB_PORT: process.env.MMP_TEST_DB_PORT || '14330',
  MMP_DB_USER: 'sa', MMP_DB_PASSWORD: process.env.MMP_SA_PASSWORD, MMP_DB_TRUST_CERT: '1', MMP_DB_NAME: name,
});
const made = [];

async function master(fn) {
  const m = await connect(dbConfig(env('master')), { retries: 1 });
  try { return await fn(m); } finally { await m.close(); }
}
async function fresh(name) {
  const db = `mmp_ci_mig_${name}`;
  await master(m => m.request().batch(`IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END; CREATE DATABASE [${db}]`));
  made.push(db);
  return connect(dbConfig(env(db)), { retries: 1 });
}
function folderWith(n) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-mig-'));
  for (const f of FILES.slice(0, n)) fs.copyFileSync(path.join(DIR, f), path.join(d, f));
  return d;
}
async function run(pool, dir) {
  const events = [];
  // (grants.sql is for the whole schema: it names tables a folder of the first few files does not have yet)
  const applied = await migrate(pool, { dir, grants: dir === DIR, log: e => events.push(e) });
  return { applied, changed: events.filter(e => e.event === 'migration_changed_after_apply') };
}
async function shape(pool) {
  const q = async s => (await pool.request().query(s)).recordset;
  const cols = await q(`SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE d, CHARACTER_MAXIMUM_LENGTH l, IS_NULLABLE n, COLUMN_DEFAULT df
    FROM INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_NAME, COLUMN_NAME`);
  // indexes by table + key columns (names the server generates for PK/UNIQUE constraints differ per database, so they are not compared)
  const idx = await q(`SELECT OBJECT_NAME(i.object_id) t,
      CASE WHEN kc.is_system_named = 1 THEN '' ELSE i.name END i, i.is_unique u, i.is_primary_key pk, i.has_filter f,
      (SELECT STRING_AGG(c.name + CASE WHEN ic.is_descending_key = 1 THEN ' desc' ELSE '' END, ',') WITHIN GROUP (ORDER BY ic.key_ordinal)
         FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0) k
    FROM sys.indexes i JOIN sys.tables tb ON tb.object_id = i.object_id
    LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
    WHERE i.type > 0 ORDER BY 1, 6, 2`);
  const tables = (await q('SELECT name FROM sys.tables ORDER BY name')).map(r => r.name);
  const rows = {};
  for (const t of tables) if (t !== 'schema_version') rows[t] = (await q(`SELECT COUNT(*) n FROM [${t}]`))[0].n;
  const versions = (await q('SELECT version FROM schema_version ORDER BY version')).map(r => r.version);
  return { cols, idx, rows, versions };
}

(async () => {
  const all = FILES.map(f => Number(f.slice(0, 3)));
  console.log(JSON.stringify({ event: 'migrations', files: FILES }));

  const p0 = await fresh('new');
  const a = await run(p0, DIR);
  assert.deepStrictEqual(a.applied, all, 'new install applies every file once');
  assert.strictEqual(a.changed.length, 0);
  const again = await run(p0, DIR);
  assert.deepStrictEqual([again.applied, again.changed.length], [[], 0], 'second run on a new install changes nothing');
  const want = await shape(p0);
  await p0.close();
  console.log(JSON.stringify({ event: 'path_ok', path: 'new', applied: a.applied, tables: Object.keys(want.rows).length }));

  for (let n = 1; n < FILES.length; n++) {
    const pool = await fresh(`up${n}`);
    const before = await run(pool, folderWith(n));
    assert.deepStrictEqual(before.applied, all.slice(0, n));
    const up = await run(pool, DIR);
    assert.deepStrictEqual(up.applied, all.slice(n), `upgrade from ${FILES[n - 1]} applies only the newer files`);
    assert.strictEqual(up.changed.length, 0, `upgrade from ${FILES[n - 1]}: a released file differs from what ran`);
    const again2 = await run(pool, DIR);
    assert.deepStrictEqual([again2.applied, again2.changed.length], [[], 0], `second run after upgrade from ${FILES[n - 1]} changes nothing`);
    const got = await shape(pool);
    await pool.close();
    assert.deepStrictEqual(got, want, `upgrade from ${FILES[n - 1]} ends with the same schema and seed rows as a new install`);
    console.log(JSON.stringify({ event: 'path_ok', path: `upgrade_from_${FILES[n - 1]}`, applied: up.applied }));
  }

  await master(async m => { for (const db of made) await m.request().batch(`ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}]`); });
  console.log(JSON.stringify({ event: 'migration_paths_ok', paths: FILES.length }));
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
