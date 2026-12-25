'use strict';
// MSSQL connection and schema migrations (versioned SQL files; batches split on GO lines).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sql = require('mssql');
const { readCaFile } = require('./tlsconf');
const { whole, staleNeeds } = require('./settings');

let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }

// The storage connection is always encrypted. Whether the server's certificate is checked:
//   MMP_DB_CA_FILE=<pem>   checked against that CA (and the name the connection uses) — the way to verify a server whose
//                          certificate is not from a public CA
//   MMP_DB_TRUST_CERT=1    not checked (a stock SQL Server presents a self-made certificate nothing can verify)
// Both together is a mistake (trusting switches the check off): refused. Throws { code } for main to turn into a start
// refusal: db_cert_config_conflict, db_ca_file_unreadable.
const LOCAL_DB = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|\.|\(local\))$/i;
// the machine in a server setting: without a named instance (host\instance) or a port (host,1433)
const hostOf = s => String(s).split('\\')[0].split(',')[0].trim();
function dbConfig(env = process.env) {
  const trust = env.MMP_DB_TRUST_CERT === '1';
  const options = { encrypt: true, trustServerCertificate: trust };
  if (env.MMP_DB_CA_FILE) {
    if (trust) throw Object.assign(new Error('MMP_DB_CA_FILE and MMP_DB_TRUST_CERT=1 are both set'), { code: 'db_cert_config_conflict' });
    let pem;
    try { pem = readCaFile(env.MMP_DB_CA_FILE); } catch { throw Object.assign(new Error('MMP_DB_CA_FILE cannot be read as PEM certificates'), { code: 'db_ca_file_unreadable' }); }
    options.cryptoCredentialsDetails = { ca: pem };
  }
  const server = env.MMP_DB_SERVER || '127.0.0.1';
  return {
    server: server.replace(/^(\.|\(local\))(?=\\|$)/i, 'localhost'), port: Number(env.MMP_DB_PORT || 1433), database: env.MMP_DB_NAME || 'mmp',
    user: env.MMP_DB_USER, password: env.MMP_DB_PASSWORD,
    options,
    pool: { max: 10, min: 0 }, connectionTimeout: 8000, requestTimeout: 30000,
  };
}
// 'verified' (a CA file, or the default check) | 'local' (this machine: nothing leaves it) | 'not_verified' (another server, certificate not checked)
// 'conflict' / 'unreadable': certificate settings the platform refuses to start with
const dbCertState = (env = process.env) => (env.MMP_DB_CA_FILE && env.MMP_DB_TRUST_CERT === '1' ? 'conflict' : env.MMP_DB_CA_FILE ? (() => { try { dbConfig(env); return 'verified'; } catch { return 'unreadable'; } })() : env.MMP_DB_TRUST_CERT !== '1' ? 'verified' : LOCAL_DB.test(hostOf(env.MMP_DB_SERVER || '127.0.0.1')) ? 'local' : 'not_verified');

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
        if (signal) { if (signal.aborted) return done(); signal.addEventListener('abort', done, { once: true }); }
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
  const candidates = [dir, process.env.MMP_MIGRATIONS_DIR, path.join(__dirname, '../db/migrations'), path.join(__dirname, '../../db/migrations')].filter(Boolean);
  const d = candidates.find(c => fs.existsSync(c));
  if (!d) throw new Error('migrations folder not found');
  return fs.readdirSync(d).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort().map(n => ({ name: n, text: fs.readFileSync(path.join(d, n), 'utf8') }));
}

// db/grants.sql: SEA asset or a file next to the migrations folder.
function grantsText() {
  if (sea) return Buffer.from(sea.getAsset('grants.sql')).toString('utf8');
  const candidates = [process.env.MMP_MIGRATIONS_DIR && path.join(process.env.MMP_MIGRATIONS_DIR, '..', 'grants.sql'), path.join(__dirname, '../db/grants.sql'), path.join(__dirname, '../../db/grants.sql')].filter(Boolean);
  const f = candidates.find(c => fs.existsSync(c));
  if (!f) throw new Error('grants.sql not found');
  return fs.readFileSync(f, 'utf8');
}

// What grants.sql gives and denies the runtime role, read from the script itself so the start check and the script
// cannot drift apart: [{ table, perm, want: true|false }].
function grantRules(text = grantsText()) {
  const out = [];
  for (const m of text.matchAll(/^(GRANT|DENY)\s+([A-Z, ]+?)\s+ON\s+dbo\.(\w+)\s+TO\s+mmp_runtime;/gm))
    for (const perm of m[2].split(',').map(x => x.trim())) out.push({ table: m[3], perm, want: m[1] === 'GRANT' });
  return out;
}

// S-25: the runtime login must not be able to change the schema, its own permissions or history, and must hold every
// grant it needs. Two steps, so a database that is merely behind is reported as such (schema_behind), not as privileged:
//   runtimePrivileges(pool) -> names of role/database/schema-level powers the login has (must be none)
//   runtimeObjectAccess(pool) -> { missing: ["table:PERM"], denied: ["table:PERM" a DENY line does not hold, or held
//   although grants.sql does not grant it] }
const POWERS = {
  sysadmin: "IS_SRVROLEMEMBER('sysadmin')", securityadmin: "IS_SRVROLEMEMBER('securityadmin')",
  db_owner: "IS_ROLEMEMBER('db_owner')", db_ddladmin: "IS_ROLEMEMBER('db_ddladmin')", db_securityadmin: "IS_ROLEMEMBER('db_securityadmin')",
  db_accessadmin: "IS_ROLEMEMBER('db_accessadmin')", db_datawriter: "IS_ROLEMEMBER('db_datawriter')",
  db_control: "HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL')", db_alter: "HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER')",
  db_create_table: "HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE')", db_alter_any_role: "HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY ROLE')",
  schema_alter: "HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'ALTER')", schema_control: "HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'CONTROL')",
  schema_delete: "HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'DELETE')", schema_update: "HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'UPDATE')",
};
async function runtimePrivileges(pool) {
  const p = (await pool.request().query(`SELECT ${Object.entries(POWERS).map(([k, v]) => `${v} AS ${k}`).join(', ')}`)).recordset[0];
  return Object.keys(POWERS).filter(k => p[k] === 1);
}
async function runtimeObjectAccess(pool, rules = grantRules()) {
  const missing = []; const denied = [];
  if ((await pool.request().query("SELECT HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'SELECT') AS ok")).recordset[0].ok !== 1) missing.push('dbo:SELECT');
  // reading is granted on the schema, but a DENY on one table still takes it away: every table of ours must be readable
  const ours = [...new Set(migrationFiles().flatMap(f => [...f.text.matchAll(/CREATE TABLE (?:dbo\.)?(\w+)/gi)].map(m => m[1])))];
  if (ours.length) {
    const rq = pool.request();
    const q = ours.map((t, i) => { rq.input(`r${i}`, sql.NVarChar(200), `dbo.${t}`); return `SELECT ${i} AS i, HAS_PERMS_BY_NAME(@r${i}, 'OBJECT', 'SELECT') AS ok`; }).join(' UNION ALL ');
    for (const row of (await rq.query(q)).recordset) if (row.ok !== 1) missing.push(`${ours[row.i]}:SELECT`);
  }
  if (rules.length) {
    const req = pool.request();
    const rows = rules.map((r, i) => { req.input(`t${i}`, sql.NVarChar(200), `dbo.${r.table}`).input(`p${i}`, sql.NVarChar(32), r.perm); return `SELECT ${i} AS i, HAS_PERMS_BY_NAME(@t${i}, 'OBJECT', @p${i}) AS ok`; });
    for (const row of (await req.query(rows.join(' UNION ALL '))).recordset) {
      const r = rules[row.i];
      if (r.want && row.ok !== 1) missing.push(`${r.table}:${r.perm}`);
      if (!r.want && row.ok !== 0) denied.push(`${r.table}:${r.perm}`);   // NULL (object not visible) is not proof of a deny
    }
  }
  // nothing beyond grants.sql: on every table, any write or ownership permission it does not grant (a direct grant to the
  // login, another role, a grant left by someone else) refuses the start; so does a column UPDATE on a table whose UPDATE
  // it does not grant (a column-level GRANT beats a table-level DENY on the same principal)
  const given = new Set(rules.filter(r => r.want).map(r => `${r.table}:${r.perm}`.toLowerCase()));   // object names are not case-sensitive here
  const held = (await pool.request().query(`SELECT t.name AS t, p.perm, c.name AS col
    FROM sys.tables t CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('ALTER'), ('CONTROL'), ('TAKE OWNERSHIP')) p(perm)
    LEFT JOIN sys.columns c ON p.perm = 'UPDATE' AND c.object_id = t.object_id
    WHERE t.schema_id = SCHEMA_ID('dbo') AND t.is_ms_shipped = 0
      AND (c.name IS NULL AND HAS_PERMS_BY_NAME(QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name), 'OBJECT', p.perm) = 1
        OR c.name IS NOT NULL AND HAS_PERMS_BY_NAME(QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name), 'OBJECT', 'UPDATE', c.name, 'COLUMN') = 1)`)).recordset;
  for (const h of held) {
    if (given.has(`${h.t}:${h.perm}`.toLowerCase())) continue;
    const name = h.col ? `${h.t}.${h.col}:UPDATE` : `${h.t}:${h.perm}`;
    if (!denied.includes(name)) denied.push(name);
  }
  // a permission the login may pass on (WITH GRANT OPTION), to itself or to a role it is in, is a power of its own
  const wgo = (await pool.request().query(`SELECT DISTINCT OBJECT_NAME(p.major_id) AS t, p.permission_name AS perm FROM sys.database_permissions p
    WHERE p.state = 'W' AND (p.grantee_principal_id = DATABASE_PRINCIPAL_ID() OR IS_ROLEMEMBER(USER_NAME(p.grantee_principal_id)) = 1)`)).recordset;
  for (const w of wgo) denied.push(`${w.t || 'database'}:${w.perm}:GRANT_OPTION`);
  return { missing, denied };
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

// A platform is alive, as far as the database can tell, when its last heartbeat is newer than two cycles + 10 s (at most
// capS) and no clean stop was recorded after it (markStopped). The schema and instance locks are the real guards; this
// one covers a platform whose lock connection dropped for a moment while it kept working. Heartbeats carry the platform
// machine's time: one a little ahead of the database's is an ordinary clock difference and counts; one further ahead was
// written before a clock was corrected and says nothing about now (E1: it would refuse every start until that time came).
const HB = `(SELECT MAX(at_utc) FROM heartbeat WHERE at_utc <= DATEADD(minute, 5, SYSUTCDATETIME()))`;
async function platformAlive(request, capS = 86400) {
  const cycle = (await request().query("IF OBJECT_ID('dbo.setting') IS NULL SELECT NULL AS v ELSE SELECT (SELECT value FROM setting WHERE [key] = 'cycle_s') AS v")).recordset[0].v;
  return (await request().input('s', sql.Int, Math.min(capS, staleNeeds(whole('cycle_s', cycle)))).query(`IF OBJECT_ID('dbo.heartbeat') IS NULL OR OBJECT_ID('dbo.setting') IS NULL SELECT 0 AS busy ELSE
    SELECT CASE WHEN h.at > DATEADD(second, -@s, SYSUTCDATETIME()) AND (st.v IS NULL OR st.v < h.at) THEN 1 ELSE 0 END AS busy
    FROM (SELECT ${HB} AS at) h
    OUTER APPLY (SELECT TRY_CAST(value AS datetime2(3)) AS v FROM setting WHERE [key] = 'stopped_utc') st`)).recordset[0].busy === 1;
}
// a clean stop records itself, so an upgrade right after it is not mistaken for a running platform: not earlier than the
// last heartbeat, which the platform's clock may have put a little after the database's now
async function markStopped(pool) {
  await pool.request().query(`DECLARE @n datetime2(3) = SYSUTCDATETIME(), @h datetime2(3) = ${HB};
    DECLARE @v nvarchar(30) = CONVERT(nvarchar(30), CASE WHEN @h > @n THEN @h ELSE @n END, 126);
    UPDATE setting SET value = @v, updated_utc = SYSUTCDATETIME(), updated_by = 'system' WHERE [key] = 'stopped_utc';
    IF @@ROWCOUNT = 0 INSERT setting ([key], value, updated_by) VALUES ('stopped_utc', @v, 'system')`);
}

// --migrate-only: one transaction holds the app lock, checks the history, applies the pending files, re-runs grants.sql
// and (first install) creates the first administrator with its audit row — all of it lands or none of it does.
// Refuses without any DDL when checkSchema finds a problem, or when it cannot get the lock exclusively within lockMs:
// another migrator, or a running platform (each holds it shared for its whole life — see holdRuntimeLock).
async function migrate(pool, { dir, files, log = () => {}, grants = true, admin = null, lockMs = 10000 } = {}) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const r = () => new sql.Request(tx);
  const applied = [];
  let adminCreated = false;
  try {
    const lock = await r().input('ms', sql.Int, lockMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @ms; SELECT @rc AS rc");
    if (lock.recordset[0].rc < 0) throw Object.assign(new Error('a platform or another migration is running'), { code: 'migrate_locked' });
    const check = await checkSchema({ request: r }, files || migrationFiles(dir));
    if (check.problems.length) throw Object.assign(new Error('schema check failed'), { code: 'schema_refused', problems: check.problems });
    // a second guard for schema changes: a platform whose lock connection dropped for a moment no longer holds the lock,
    // but it still writes its heartbeat every cycle. A heartbeat newer than two cycles + 10 s means one is running.
    if (check.pending.length && await platformAlive(r))
      throw Object.assign(new Error('a platform wrote its heartbeat moments ago'), { code: 'migrate_locked', reason: 'heartbeat_recent' });
    for (const f of check.pending) {
      for (const b of batches(f.text)) await r().batch(b);
      await r().input('v', sql.Int, f.version).input('h', sql.Char(64), f.hash).query('INSERT schema_version (version, script_hash) VALUES (@v, @h)');
      applied.push(f);
    }
    if (grants) for (const b of batches(grantsText())) await r().batch(b);
    if (admin) {   // { login, pwHash }: only when there is no active administrator; a disabled one is never replaced silently
      const n = (await r().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0 AND auth = 'local'")).recordset[0].n;
      const taken = (await r().input('l', sql.NVarChar(64), admin.login).query('SELECT COUNT(*) AS n FROM app_user WHERE login = @l')).recordset[0].n;
      if (!n && taken) throw Object.assign(new Error('the admin login exists but is disabled'), { code: 'admin_disabled' });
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

// S-24: a running platform holds the 'mmp_migrate' app lock shared on its own connection, from before its schema check
// until it stops, so --migrate-only (exclusive) cannot change the schema under it, and it cannot start during a migration.
// The same connection holds 'mmp_instance' exclusively: one platform per database (two would collect and alert twice).
// The server releases both when the process dies, so a crash never leaves them behind.
// holdRuntimeLock(cfg) -> { check(), close() } | { busy: 'migration' | 'instance' }; a connection error is thrown, not
// reported as busy.
// check() -> 'held' | 'unreachable' | 'retaken' (the connection was lost and the locks taken again: check the schema
// again) | 'lost' (reachable, but a migration holds the schema lock) | 'lost_instance' (another platform took over).
async function holdRuntimeLock(cfg) {
  const pool = new sql.ConnectionPool({ ...cfg, pool: { max: 1, min: 1, idleTimeoutMillis: 2147483647 } });
  pool.on('error', () => {});
  await pool.connect();
  const take = async () => {
    const r = (await pool.request().query(`DECLARE @i int, @m int;
      EXEC @i = sp_getapplock @Resource = 'mmp_instance', @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = 0;
      IF @i >= 0 EXEC @m = sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Shared', @LockOwner = 'Session', @LockTimeout = 0;
      IF @i >= 0 AND @m < 0 EXEC sp_releaseapplock @Resource = 'mmp_instance', @LockOwner = 'Session';
      SELECT @i AS i, @m AS m`)).recordset[0];
    return r.i < 0 ? 'instance' : r.m < 0 ? 'migration' : null;
  };
  let busy;
  try { busy = await take(); } catch (e) { await pool.close().catch(() => {}); throw e; }
  if (busy) { await pool.close().catch(() => {}); return { busy }; }
  return {
    async check() {
      const m = await pool.request().query("SELECT APPLOCK_MODE('public', 'mmp_migrate', 'Session') AS m, APPLOCK_MODE('public', 'mmp_instance', 'Session') AS i")
        .then(r => r.recordset[0], () => undefined);
      if (m === undefined) return 'unreachable';   // database gone: health already says so; try again next time
      if (m.m === 'Shared' && m.i === 'Exclusive') return 'held';
      if (m.m === 'Shared' || m.i === 'Exclusive') return 'lost';   // half of it: cannot happen on one session unless someone released it
      const got = await take().catch(() => undefined);
      return got === undefined ? 'unreachable' : got === 'instance' ? 'lost_instance' : got === 'migration' ? 'lost' : 'retaken';
    },
    close: () => pool.close().catch(() => {}),
  };
}

// The storage database cannot be reached (as opposed to: it answered and refused). One rule for the engine's retries, its
// "store is down" decision and what it keeps for later (B4, S-02). Codes as measured by cutting a connection under the
// driver (test/t-buf.test.js): a dead socket under a transaction is EINVALIDSTATE, a cut running query ECONNRESET, no
// listener ESOCKET, no answer ETIMEOUT. A refused login (ELOGIN) is a configuration fault, not an outage.
let PoolTimeout = class {}; try { PoolTimeout = require('tarn').TimeoutError; } catch { /* the text below still tells */ }
const DOWN_CODES = new Set(['ETIMEOUT', 'ESOCKET', 'ECONNRESET', 'ECONNCLOSED', 'ECLOSE', 'ENOTOPEN', 'ENOCONN', 'EINSTLOOKUP', 'ECONNREFUSED', 'EINVALIDSTATE', 'EPIPE']);
const DOWN_NUMBERS = new Set([4060, 942, 6005, 233, 10053, 10054, 10060]);   // database not available / shutting down, transport errors the server names
function storeDown(e) {
  for (const x of [e, e && e.originalError, ...((e && e.precedingErrors) || [])]) {
    if (!x) continue;
    const num = x.number ?? (x.info && x.info.number) ?? (x.originalError && x.originalError.info && x.originalError.info.number);   // a refused login carries the server's number in info
    if (DOWN_NUMBERS.has(num)) return true;
    if (x.code === 'ELOGIN') continue;
    // no connection came free in the pool in time: the driver passes the pool's own error through, without a code and
    // (the pool's class sets none) with the name "Error" — known by its class and by the text the driver puts in front
    if (DOWN_CODES.has(x.code) || x.name === 'ConnectionError' || x.name === 'TimeoutError' || x instanceof PoolTimeout || /^Failed to acquire a connection from the pool/.test(String(x.message))) return true;
  }
  return false;
}

// SQL Server Express data limit per database: 10 GB up to 2022 (major 16), 50 GB from 2025 (major 17)
const expressLimitBytes = productVersion => (Number(String(productVersion || '').split('.')[0]) >= 17 ? 50 : 10) * 1024 ** 3;

module.exports = { sql, dbCertState, storeDown, expressLimitBytes, dbConfig, connect, migrate, holdRuntimeLock, platformAlive, markStopped, checkSchema, runtimePrivileges, runtimeObjectAccess, grantRules, grantsText, migrationFiles, batches, fileHash };
