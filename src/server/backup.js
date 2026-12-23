'use strict';
// B6 (S-19): a copy-only backup of the storage database, and a restore check that restores it into a new, throwaway
// database, reads it and drops it again. Neither ever touches the live database's data or restores over it: putting a
// backup back over the live database is a DBA step (docs/operations.md, Rollback).
//
//   backup        schema owner's login (db_owner may BACKUP DATABASE). Holds 'mmp_migrate' shared on its own session for
//                 the whole backup, so a migrate run waits (a running platform holds it shared too: no conflict). Writes a
//                 new file name each time; the backup is never appended to or written over an existing backup set.
//   restoreCheck  a server login that may create databases (dbcreator or sysadmin: RESTORE VERIFYONLY / FILELISTONLY /
//                 HEADERONLY need CREATE DATABASE). VERIFYONLY with CHECKSUM, then a copy under a fresh name and fresh file
//                 names, the schema history compared with this executable's migrations, a few counts, then the copy is
//                 dropped — only a copy this run created, also after a failure.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { sql, fileHash } = require('./db');

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');   // 20261214T083000Z
const hex = () => crypto.randomBytes(3).toString('hex');
const safeName = s => String(s || 'db').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60) || 'db';
// a folder on the SQL Server's machine: its separator decides how the file name is joined (a Linux server uses /)
const joinServer = (folder, name) => { const f = String(folder); const sep = f.includes('/') && !f.includes('\\') ? '/' : '\\'; return f.replace(/[\\/]+$/, '') + sep + name; };

const fail = (code, extra) => Object.assign(new Error(code), { code, ...extra });

// the SHA-256 of a file, when this machine can read it (the SQL Server writes the backup on its own machine)
async function localHash(file) {
  try { await fs.promises.access(file, fs.constants.R_OK); } catch { return 'not_local'; }
  const h = crypto.createHash('sha256');
  try { for await (const c of fs.createReadStream(file)) h.update(c); } catch { return 'not_local'; }
  return h.digest('hex');
}

// one connection for the whole run: a session lock belongs to its connection. No request timeout (a backup of a few GB
// takes minutes); the connection itself still has its own timeout.
async function onePool(cfg) {
  const pool = new sql.ConnectionPool({ ...cfg, requestTimeout: 0, pool: { max: 1, min: 1, idleTimeoutMillis: 2147483647 } });
  pool.on('error', () => {});
  await pool.connect();
  return pool;
}

// backup(cfg, { folder, lockMs }) -> { file, database, pages, seconds, bytes, backup_set_id, first_lsn, last_lsn, schema_version, sha256, compressed }
// folder: on the SQL Server's machine; omitted -> the instance's default backup folder.
async function backup(cfg, { folder = null, lockMs = 10000, log = () => {} } = {}) {
  const pool = await onePool(cfg);
  const messages = [];
  try {
    const lock = (await pool.request().input('ms', sql.Int, lockMs).query("DECLARE @rc int; EXEC @rc = sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Shared', @LockOwner = 'Session', @LockTimeout = @ms; SELECT @rc AS rc")).recordset[0].rc;
    if (lock < 0) throw fail('backup_locked', { reason: 'migration_running' });
    const facts = (await pool.request().query(`SELECT DB_NAME() AS db, CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(4000)) AS dir,
      CAST(SERVERPROPERTY('EngineEdition') AS int) AS edition,
      (SELECT MAX(version) FROM schema_version) AS schema_version`)).recordset[0];
    const dir = folder || facts.dir;
    if (!dir) throw fail('backup_folder_unknown');
    const file = joinServer(dir, `${safeName(facts.db)}_${stamp()}_${hex()}.bak`);
    // compression where the edition has it (Standard 2, Enterprise/Developer 3); Express (4) has not
    const compressed = facts.edition === 2 || facts.edition === 3;
    const req = pool.request();
    req.on('info', m => messages.push(String(m.message || '')));
    // NOINIT: if a file of that name existed (it should not: time + random), the set is added to it, never written over
    await req.input('db', sql.NVarChar(128), facts.db).input('f', sql.NVarChar(4000), file).input('n', sql.NVarChar(128), `MMP copy-only ${stamp()}`)
      .query(`BACKUP DATABASE @db TO DISK = @f WITH COPY_ONLY, CHECKSUM, NOINIT, NOFORMAT, NAME = @n${compressed ? ', COMPRESSION' : ''}`);
    // the history row of this backup (msdb is readable by default; a site that took it away gets the file only)
    const set = await pool.request().input('f', sql.NVarChar(4000), file).query(`SELECT TOP (1) b.backup_set_id, b.position,
        CONVERT(varchar(40), b.first_lsn) AS first_lsn, CONVERT(varchar(40), b.last_lsn) AS last_lsn, b.backup_size, b.compressed_backup_size,
        CONVERT(varchar(33), b.backup_finish_date, 126) AS finish_local
      FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id
      WHERE m.physical_device_name = @f ORDER BY b.backup_set_id DESC`).then(r => r.recordset[0] || null, () => null);
    // a file of that name existed (it should not: time + random) and the set was added to it: a restore with FILE = 1 would
    // read another set — refuse to report it as this backup
    if (set && Number(set.position) !== 1) throw fail('backup_file_reused', { position: set.position });
    const done = messages.map(m => /processed (\d+) pages in ([\d.]+) seconds/i.exec(m)).find(Boolean);
    const out = {
      file, database: facts.db, schema_version: facts.schema_version, compressed,
      pages: done ? Number(done[1]) : null, seconds: done ? Number(done[2]) : null,
      bytes: set ? Number(set.compressed_backup_size || set.backup_size) : null,
      backup_set_id: set ? set.backup_set_id : 'not_visible', position: set ? set.position : null,
      first_lsn: set ? set.first_lsn : null, last_lsn: set ? set.last_lsn : null,
      sha256: await localHash(file),
    };
    log({ event: 'backup_done', schema_version: out.schema_version, pages: out.pages, seconds: out.seconds, backup_set_id: out.backup_set_id, compressed });
    return out;
  } finally { await pool.close().catch(() => {}); }
}

// what a restored history says about this executable: match (same files), prefix (an older release of this one — fine to
// upgrade from), foreign (a script differs, or the backup knows versions this executable does not)
function compareHistory(rows, files) {
  const shipped = new Map(files.map(f => [Number(f.name.slice(0, 3)), fileHash(f.text)]));
  const have = new Map(rows.map(r => [Number(r.version), String(r.script_hash).trim()]));
  for (const [v, h] of have) if (shipped.get(v) !== h) return 'foreign';
  const vs = [...shipped.keys()].sort((a, b) => a - b);
  const n = have.size;
  if (vs.slice(0, n).some(v => !have.has(v))) return 'foreign';   // not a prefix
  return n === vs.length ? 'match' : 'prefix';
}

const q = name => `[${String(name).replace(/]/g, ']]')}]`;

// restoreCheck(cfg (any database; master is used), { file, files }) -> { verify: 'ok', database_in_backup, copy, files, schema, schema_version, admins, rows, dropped }
async function restoreCheck(cfg, { file, files, log = () => {} }) {
  const pool = await onePool({ ...cfg, database: 'master' });
  let copy = null; let ours = false; let failed = null;   // ours: this run checked the name was free and started the restore under it
  const out = { verify: null, copy: null, dropped: null };
  try {
    try { await pool.request().input('f', sql.NVarChar(4000), file).query('RESTORE VERIFYONLY FROM DISK = @f WITH FILE = 1, CHECKSUM'); out.verify = 'ok'; } catch (e) {
      const number = e.number || (e.originalError && e.originalError.info && e.originalError.info.number) || null;
      // the server's first error says why (3013 "terminating abnormally" comes last): 262 / 3110 / 15247 — the login may
      // not restore (CREATE DATABASE is needed even to read a backup)
      const all = [...(e.precedingErrors || []).map(x => x.number), number];
      if (all.some(n => [262, 3110, 15247].includes(n))) throw fail('restore_not_permitted', { number: all.find(n => [262, 3110, 15247].includes(n)) });
      throw fail('backup_unusable', { number: all.find(n => n && n !== 3013) || number });
    }
    const head = (await pool.request().input('f', sql.NVarChar(4000), file).query('RESTORE HEADERONLY FROM DISK = @f')).recordset;
    const list = (await pool.request().input('f', sql.NVarChar(4000), file).query('RESTORE FILELISTONLY FROM DISK = @f WITH FILE = 1')).recordset;
    out.database_in_backup = head[0] ? head[0].DatabaseName : null;
    out.backup_sets = head.length;
    const paths = (await pool.request().query("SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(4000)) AS data, CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(4000)) AS log")).recordset[0];
    if (!paths.data || !paths.log) throw fail('restore_path_unknown');
    copy = `${safeName(out.database_in_backup).slice(0, 40)}_rc_${stamp()}_${hex()}`;
    const moves = list.map((f, i) => ({ logical: f.LogicalName, physical: joinServer(f.Type === 'L' ? paths.log : paths.data, `${copy}_${i}.${f.Type === 'L' ? 'ldf' : i === 0 ? 'mdf' : 'ndf'}`), bytes: Number(f.Size) || 0, type: f.Type }));
    if (moves.some(m => m.type !== 'D' && m.type !== 'L')) throw fail('restore_file_type', { types: [...new Set(moves.map(m => m.type))] });   // FILESTREAM / full-text: not ours
    // the space it needs, where the server lets us see it (VIEW SERVER STATE); unknown is said, not guessed
    // (the volumes of the data and the log folder, known through a database file already in each folder; none there: unknown)
    const freeIn = dir => pool.request().input('d', sql.NVarChar(4000), dir.replace(/[\\/]+$/, '') + '%').query(`SELECT TOP (1) v.available_bytes AS free
        FROM sys.master_files f CROSS APPLY sys.dm_os_volume_stats(f.database_id, f.file_id) v WHERE f.physical_name LIKE @d`)
      .then(r => (r.recordset[0] ? Number(r.recordset[0].free) : null), () => null);
    const need = { D: 0, L: 0 }; for (const m of moves) need[m.type] += m.bytes;
    const freeData = await freeIn(paths.data); const freeLog = paths.log === paths.data ? null : await freeIn(paths.log);
    const sameVolume = paths.log === paths.data;
    const short = (free, bytes) => free != null && free <= bytes * 1.1;
    if (sameVolume ? short(freeData, need.D + need.L) : short(freeData, need.D) || short(freeLog, need.L)) throw fail('restore_space_short', { need_bytes: need.D + need.L, free_bytes: freeData });
    out.space = freeData == null || (!sameVolume && freeLog == null) ? 'unknown' : 'ok';
    const taken = (await pool.request().input('c', sql.NVarChar(128), copy).query('SELECT DB_ID(@c) AS id')).recordset[0].id;
    if (taken != null) { const name = copy; copy = null; throw fail('restore_name_taken', { copy: name }); }   // not ours: never dropped
    ours = true;
    const req = pool.request().input('c', sql.NVarChar(128), copy).input('f', sql.NVarChar(4000), file);
    moves.forEach((m, i) => req.input(`l${i}`, sql.NVarChar(128), m.logical).input(`p${i}`, sql.NVarChar(4000), m.physical));
    out.copy = copy;
    // no REPLACE: a database or a file of that name is never written over
    await req.query(`RESTORE DATABASE @c FROM DISK = @f WITH FILE = 1, CHECKSUM, RECOVERY, ${moves.map((_, i) => `MOVE @l${i} TO @p${i}`).join(', ')}`);
    const rows = (await pool.request().query(`SELECT version, script_hash FROM ${q(copy)}.dbo.schema_version`)).recordset;
    out.schema = compareHistory(rows, files);
    out.schema_version = rows.reduce((m, r) => Math.max(m, Number(r.version)), 0);
    // (who can sign in without the directory; a backup from before migration 002 has no such difference)
    const auth = (await pool.request().input('t', sql.NVarChar(300), `${q(copy)}.dbo.app_user`).query("SELECT COL_LENGTH(@t, 'auth') AS n")).recordset[0].n != null;
    out.admins = (await pool.request().query(`SELECT COUNT(*) AS n FROM ${q(copy)}.dbo.app_user WHERE role = 'admin' AND disabled = 0${auth ? " AND auth = 'local'" : ''}`)).recordset[0].n;
    out.rows = {};
    for (const t of ['signal', 'state_transition', 'alert', 'audit_log', 'sample_hourly']) out.rows[t] = (await pool.request().query(`SELECT COUNT_BIG(*) AS n FROM ${q(copy)}.dbo.${q(t)}`)).recordset[0].n;
    log({ event: 'restore_check_done', schema: out.schema, schema_version: out.schema_version, admins: out.admins });
    return out;
  } catch (e) {
    failed = e;
    throw e;
  } finally {
    // the copy goes, whatever happened after its name was chosen (a restore that failed half-way leaves it RESTORING).
    // The name has this run's time and random part: no other database can have it.
    if (copy && ours) {
      out.dropped = await pool.request().input('c', sql.NVarChar(128), copy).query(`IF DB_ID(@c) IS NOT NULL BEGIN
          IF DATABASEPROPERTYEX(@c, 'Status') = 'ONLINE' EXEC (N'ALTER DATABASE ' + N'${q(copy).replace(/'/g, "''")}' + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE');
          EXEC (N'DROP DATABASE ' + N'${q(copy).replace(/'/g, "''")}');
        END
        SELECT CASE WHEN DB_ID(@c) IS NULL THEN 1 ELSE 0 END AS gone`).then(r => (r.recordset[0].gone ? 'yes' : 'no'), () => 'no');
      if (out.dropped !== 'yes') log({ event: 'restore_check_copy_left', hint: 'drop the database whose name ends in the printed _rc_ name' });
      if (failed && out.dropped !== 'yes') failed.copy = copy;   // the caller prints the name of a copy left behind
    }
    await pool.close().catch(() => {});
  }
}

module.exports = { backup, restoreCheck, compareHistory, joinServer, safeName };
