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

async function connect(cfg, { retries = Infinity, waitMs = 5000, log = () => {} } = {}) {
  for (let i = 0; ; i++) {
    const pool = new sql.ConnectionPool(cfg);
    pool.on('error', () => {});
    try { await pool.connect(); return pool; } catch (e) {
      pool.close().catch(() => {});
      log({ event: 'db_connect_failed', attempt: i + 1, code: e.code || e.name });
      if (i + 1 >= retries) throw e;
      await new Promise(r => setTimeout(r, waitMs));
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

const batches = text => text.split(/^\s*GO\s*$/im).map(b => b.trim()).filter(b => b && !/^(--[^\n]*\n?\s*)+$/.test(b + '\n'));

async function migrate(pool, { dir, log = () => {} } = {}) {
  const have = await pool.request().query("SELECT OBJECT_ID('schema_version') AS id");
  const done = new Map();
  if (have.recordset[0].id) for (const r of (await pool.request().query('SELECT version, script_hash FROM schema_version')).recordset) done.set(r.version, r.script_hash.trim());
  const applied = [];
  for (const f of migrationFiles(dir)) {
    const version = Number(f.name.slice(0, 3));
    const hash = crypto.createHash('sha256').update(f.text).digest('hex');
    if (done.has(version)) {
      if (done.get(version) !== hash) log({ event: 'migration_changed_after_apply', version });   // never re-run; flag only
      continue;
    }
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      for (const b of batches(f.text)) await new sql.Request(tx).batch(b);
      await new sql.Request(tx).input('v', sql.Int, version).input('h', sql.Char(64), hash).query('INSERT schema_version (version, script_hash) VALUES (@v, @h)');
      await tx.commit();
    } catch (e) { await tx.rollback().catch(() => {}); throw e; }
    applied.push(version);
    log({ event: 'migration_applied', version, file: f.name });
  }
  return applied;
}

module.exports = { sql, dbConfig, connect, migrate, migrationFiles, batches };
