'use strict';
// MSSQL connection and schema migrations (versioned SQL files; batches split on GO lines).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sql = require('mssql');

let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }

function dbConfig(env = process.env) {
  return {
    server: env.EMS_DB_SERVER || '127.0.0.1', port: Number(env.EMS_DB_PORT || 1433), database: env.EMS_DB_NAME || 'ems',
    user: env.EMS_DB_USER, password: env.EMS_DB_PASSWORD,
    options: { encrypt: true, trustServerCertificate: env.EMS_DB_TRUST_CERT === '1' },
    pool: { max: 10, min: 0 }, connectionTimeout: 8000, requestTimeout: 30000,
  };
}

// signal: an AbortSignal that ends the retry loop (a stop request while the database is still unreachable).
async function connect(cfg, { retries = Infinity, waitMs = 5000, log = () => {}, signal } = {}) {
  for (let i = 0; ; i++) {
    if (signal && signal.aborted) throw Object.assign(new Error('stopped'), { code: 'stopped' });
    const pool = new sql.ConnectionPool(cfg);
    pool.on('error', () => {});
    try { await pool.connect(); return pool; } catch (e) {
      pool.close().catch(() => {});
      log({ event: 'db_connect_failed', attempt: i + 1, code: e.code || e.name });
      if (i + 1 >= retries) throw e;
      await new Promise(r => {
        const t = setTimeout(done, waitMs);
        function done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); r(); }
        if (signal) signal.addEventListener('abort', done, { once: true });
      });
    }
  }
}

// Migration files: SEA assets (migrations/index.json lists them) or a folder on disk.
function migrationFiles(dir) {
  if (sea) {
    const names = JSON.parse(Buffer.from(sea.getAsset('migrations/index.json')).toString('utf8'));
    return names.map(n => ({ name: n, text: Buffer.from(sea.getAsset(`migrations/${n}`)).toString('utf8') }));
  }
  const candidates = [dir, process.env.EMS_MIGRATIONS_DIR, path.join(__dirname, '../db/migrations'), path.join(__dirname, '../../db/migrations')].filter(Boolean);
  const d = candidates.find(c => fs.existsSync(c));
  if (!d) throw new Error('migrations folder not found');
  return fs.readdirSync(d).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort().map(n => ({ name: n, text: fs.readFileSync(path.join(d, n), 'utf8') }));
}

// db/grants.sql: SEA asset or a file next to the migrations folder.
function grantsText() {
  if (sea) return Buffer.from(sea.getAsset('grants.sql')).toString('utf8');
  const candidates = [process.env.EMS_MIGRATIONS_DIR && path.join(process.env.EMS_MIGRATIONS_DIR, '..', 'grants.sql'), path.join(__dirname, '../db/grants.sql'), path.join(__dirname, '../../db/grants.sql')].filter(Boolean);
  const f = candidates.find(c => fs.existsSync(c));
  if (!f) throw new Error('grants.sql not found');
  return fs.readFileSync(f, 'utf8');
}

// What grants.sql gives and denies the runtime role, read from the script itself so the start check and the script
// cannot drift apart: [{ table, perm, want: true|false }].
function grantRules(text = grantsText()) {
  const out = [];
  for (const m of text.matchAll(/^(GRANT|DENY)\s+([A-Z, ]+?)\s+ON\s+dbo\.(\w+)\s+TO\s+ems_runtime;/gm))
    for (const perm of m[2].split(',').map(x => x.trim())) out.push({ table: m[3], perm, want: m[1] === 'GRANT' });
  return out;
}

// S-25: the runtime login must not be able to change the schema or rewrite history, and must hold every grant it needs.
// privileged: names of the checks that failed (sysadmin, db_owner, db_ddladmin, control, alter, create_table, and any
// DENY in grants.sql that is effectively allowed); missing: "table:PERM" the login lacks.
async function checkRuntimeAccess(pool, rules = grantRules()) {
  const p = (await pool.request().query(`SELECT IS_SRVROLEMEMBER('sysadmin') AS sysadmin, IS_ROLEMEMBER('db_owner') AS db_owner,
      IS_ROLEMEMBER('db_ddladmin') AS db_ddladmin, HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS control,
      HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER') AS alter_db, HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE') AS create_table,
      HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'SELECT') AS read_all`)).recordset[0];
  const privileged = ['sysadmin', 'db_owner', 'db_ddladmin', 'control', 'alter_db', 'create_table'].filter(k => p[k] === 1);
  const missing = p.read_all === 1 ? [] : ['dbo:SELECT'];
  if (rules.length) {
    const req = pool.request();
    const rows = rules.map((r, i) => { req.input(`t${i}`, sql.NVarChar(200), `dbo.${r.table}`).input(`p${i}`, sql.NVarChar(32), r.perm); return `SELECT ${i} AS i, HAS_PERMS_BY_NAME(@t${i}, 'OBJECT', @p${i}) AS ok`; });
    for (const row of (await req.query(rows.join(' UNION ALL '))).recordset) {
      const r = rules[row.i];
      if (r.want && row.ok !== 1) missing.push(`${r.table}:${r.perm}`);
      if (!r.want && row.ok !== 0) privileged.push(`${r.table}:${r.perm}`);   // NULL (object not visible) is not proof of a deny
    }
  }
  return { privileged, missing };
}

const batches = text => text.split(/^\s*GO\s*$/im).map(b => b.trim()).filter(b => b && !/^(--[^\n]*\n?\s*)+$/.test(b + '\n'));

const fileHash = text => crypto.createHash('sha256').update(text).digest('hex');

// S-24: the database must hold exactly a prefix of the shipped files, each with the shipped hash.
// problems: hash_mismatch (an applied script differs from the shipped one), schema_newer (the database has a version
// this executable does not know — e.g. after putting an older exe back), gap (applied versions are not a prefix).
async function checkSchema(pool, files) {
  const have = await pool.request().query("SELECT OBJECT_ID('schema_version') AS id");
  const done = new Map();
  if (have.recordset[0].id) for (const r of (await pool.request().query('SELECT version, script_hash FROM schema_version')).recordset) done.set(r.version, r.script_hash.trim());
  const shipped = files.map(f => ({ ...f, version: Number(f.name.slice(0, 3)), hash: fileHash(f.text) }));
  const known = new Set(shipped.map(f => f.version));
  const problems = [];
  for (const v of done.keys()) if (!known.has(v)) problems.push({ code: 'schema_newer', version: v });
  for (const f of shipped) if (done.has(f.version) && done.get(f.version) !== f.hash) problems.push({ code: 'hash_mismatch', version: f.version });
  const pending = shipped.filter(f => !done.has(f.version));
  if (pending.length && shipped.some(f => done.has(f.version) && f.version > pending[0].version)) problems.push({ code: 'gap', version: pending[0].version });
  return { applied: [...done.keys()].sort((a, b) => a - b), pending, problems };
}

// --migrate-only: one transaction holds the app lock, checks the history, applies the pending files, re-runs grants.sql
// and (first install) creates the first administrator with its audit row — all of it lands or none of it does.
// Refuses without any DDL when checkSchema finds a problem, when another migrator holds the lock (waits lockMs), or when
// a platform wrote a heartbeat within aliveS seconds (stop it first: an old executable must not run on a new schema).
async function migrate(pool, { dir, files, log = () => {}, grants = true, admin = null, aliveS = 0, lockMs = 10000 } = {}) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const r = () => new sql.Request(tx);
  const applied = [];
  let adminCreated = false;
  try {
    const lock = await r().input('ms', sql.Int, lockMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'ems_migrate', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @ms; SELECT @rc AS rc");
    if (lock.recordset[0].rc < 0) throw Object.assign(new Error('another migration is running'), { code: 'migrate_locked' });
    if (aliveS > 0) {
      const hb = await r().input('s', sql.Int, aliveS).query("IF OBJECT_ID('heartbeat') IS NOT NULL SELECT COUNT(*) AS n FROM heartbeat WHERE at_utc > DATEADD(second, -@s, SYSUTCDATETIME()) ELSE SELECT 0 AS n");
      if (hb.recordset[0].n > 0) throw Object.assign(new Error('the platform is running'), { code: 'runtime_alive' });
    }
    const check = await checkSchema({ request: r }, files || migrationFiles(dir));
    if (check.problems.length) throw Object.assign(new Error('schema check failed'), { code: 'schema_refused', problems: check.problems });
    for (const f of check.pending) {
      for (const b of batches(f.text)) await r().batch(b);
      await r().input('v', sql.Int, f.version).input('h', sql.Char(64), f.hash).query('INSERT schema_version (version, script_hash) VALUES (@v, @h)');
      applied.push(f);
    }
    if (grants) for (const b of batches(grantsText())) await r().batch(b);
    if (admin) {   // { login, pwHash }: only when there is no administrator yet
      const n = (await r().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin'")).recordset[0].n;
      if (!n) {
        await r().input('l', sql.NVarChar(64), admin.login).input('h', sql.NVarChar(256), admin.pwHash).query("INSERT app_user (login, pw_hash, role) VALUES (@l, @h, 'admin')");
        await r().input('l', sql.NVarChar(64), admin.login).query("INSERT audit_log (actor, action, entity, entity_id) VALUES ('system', 'create', 'app_user', @l)");
        adminCreated = true;
      }
    }
    await tx.commit();
  } catch (e) { await tx.rollback().catch(() => {}); throw e; }
  for (const f of applied) log({ event: 'migration_applied', version: f.version, file: f.name });
  if (grants) log({ event: 'grants_applied' });
  if (adminCreated) log({ event: 'admin_created', login: admin.login });
  return applied.map(f => f.version);
}

module.exports = { sql, dbConfig, connect, migrate, checkSchema, checkRuntimeAccess, grantRules, grantsText, migrationFiles, batches, fileHash };
