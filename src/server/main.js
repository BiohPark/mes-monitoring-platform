'use strict';
// MMP entry.
//   mmp                  run: refuse to start unless the schema, the runtime login's permissions and an administrator
//                        are in order (exit codes below), then preset boards (only if missing), scheduler, HTTP.
//   mmp --diagnose       print the diagnostics share text (safe fields only) and exit 0 — for a site where MMP will not start
//   mmp --migrate-only   with the schema owner's login: apply pending migrations + grants.sql (+ the first administrator)
//                        in one transaction, then exit. The runtime never runs DDL.
//   mmp --backup [folder]          with the schema owner's login: a copy-only backup into a new file (B6, backup.js)
//   mmp --restore-check <file>     with a login that may create databases (MMP_DBA_USER): verify the file, restore it into a
//                                  throwaway copy, read it, drop the copy. Never restores over the live database.
//   mmp --schema-status            with the schema owner's login (or the runtime's): what this executable finds in the
//                                  database — applied, pending, problems — read only (upgrade.ps1, rollback.ps1)
//   mmp --config-preview <bundle> [--values <file>] [--update]   what importing a configuration bundle would do (I1)
//   mmp --config-apply <bundle> [--values <file>] --plan <fingerprint> [--update]   do exactly what that preview showed
//   mmp --config-export <file>     the configuration as a bundle (site-local); all three: --url, --ca-file, --login
//   mmp --check-settings <file>    is this settings file (mmp.env) one an installation can be made from: reads that one
//                                  file and nothing else (install.ps1 -Settings asks it; exit 0 or 5)
//   mmp --check-directory          can the directory servers of MMP_LDAP_URL be reached and is each certificate right: no
//                                  name and no password is sent (a sign-in in the browser is the test of those); exit 0 or 5
//   mmp --version                  version, commit and the newest migration this executable ships; no database
//   mmp --diagnose --out <file>    the share text and the last 2 000 log events (safe fields only) into a text file
// Stop: <run dir>/stop.<run_id> (ops/stop.ps1), SIGINT or SIGTERM — the cycle in progress and a running maintenance
// finish their writes, collections still in flight are cancelled, then the process ends on its own (exit 0).
const path = require('node:path');
const t0 = process.hrtime.bigint();
const { sql, storeDown, dbCertState, dbConfig, connect, migrate, holdRuntimeLock, platformAlive, markStopped, checkSchema, runtimePrivileges, runtimeObjectAccess, migrationFiles } = require('./db');
const { createEngine, settings } = require('./engine');
const { createApi } = require('./api');
const { createLogger } = require('./logger');
const { createMaintenance } = require('./retention');
const { hashPassword } = require('./auth');
const { ensurePresets } = require('./presets');
const { inSea } = require('./assets');
const { createControl } = require('./control');
const { collect: collectAll, shareText, logTail } = require('./diagnostics');
const { build } = require('./build-info');
const { probeHost } = require('./hostcheck');
const { verdict } = require('./diag-rules');
const { loadSecrets } = require('./secrets');
const { load: loadEnvFile } = require('./envfile');
const fs = require('node:fs');
const { tlsMode, readPfx, openPfx, validity, usable, stampOfBytes } = require('./tlsconf');
const { createDirectory, ldapConfig, sessionDomain, stateOf } = require('./ldap');

// exit codes: 0 stopped cleanly or migrated · 1 fatal / shutdown timeout · 3 schema refused or locked (migration, another instance) · 4 no administrator · 5 login too privileged or missing grants,
// or a setting MMP will not run with (storage certificate, secrets file, web port without HTTPS)
const EXIT = { fatal: 1, schema: 3, admin: 4, access: 5 };
// the environment everything reads its settings and secrets from: the process's own, and once the secrets file is
// opened (boot) that object with the file's values over it. process.env itself is never written.
// C1: with a settings file (mmp.env, envfile.js) the settings come from it alone; it is read first of all, before
// the log and run folders are chosen. A file that cannot be used is a start refusal (below, after the log exists):
// until then the folders are the environment's, or - for the standard layout ...\MMP\config\mmp.env - the logs folder
// beside the file's folder, so the refusal is written where the installation's log is looked for.
let env = process.env;
let envInfo = { source: 'environment', file: null, names: 0, shadowed: [] };
let envError = null;
// (--check-settings judges the file it is given: the installation's own, perhaps the broken one, is not opened)
const checkOnly = process.argv.includes('--check-settings');
if (!checkOnly) try { const loaded = loadEnvFile({ sea: inSea }); env = loaded.env; envInfo = loaded.info; } catch (e) { envError = e; }
const baseDir = inSea ? path.dirname(process.execPath) : process.cwd();
// (never the environment's folder here: with a settings file in play a machine MMP_LOG_DIR is stale by definition)
const besideFile = envError ? (envError.file ? path.join(path.dirname(path.dirname(envError.file)), 'logs') : inSea && process.platform === 'win32' ? path.win32.join(process.env.ProgramData || 'C:\\ProgramData', 'MMP', 'logs') : null) : null;
const logDir = besideFile || path.resolve(baseDir, env.MMP_LOG_DIR || 'logs');
const runDir = path.resolve(baseDir, env.MMP_RUN_DIR || 'run');
const migrateOnly = process.argv.includes('--migrate-only');
const diagnoseOnly = process.argv.includes('--diagnose');
// the value after a flag (not another flag); '' when the flag has none
const argAfter = flag => { const i = process.argv.indexOf(flag); if (i < 0) return null; const v = process.argv[i + 1]; return v && !v.startsWith('--') ? v : ''; };
const backupOnly = argAfter('--backup');
const restoreCheckOnly = argAfter('--restore-check');
const schemaStatusOnly = process.argv.includes('--schema-status');
const versionOnly = process.argv.includes('--version');
const directoryOnly = process.argv.includes('--check-directory');
const configMode = ['--config-preview', '--config-apply', '--config-export'].find(f => process.argv.includes(f)) || null;
// --diagnose writes nothing (no log folder, no log line): its standard output is the share text
const log = diagnoseOnly || versionOnly || configMode || checkOnly || directoryOnly ? Object.assign(() => {}, { recent: () => [] }) : createLogger({ dir: logDir });

let control = null;   // run folder (S-27); cleared on a clean stop and on a refused start
let stopDone = null;  // the shutdown in progress, if any: a start-up error during a stop waits for it

class Refused extends Error { constructor(exit, event, detail) { super(event); this.exit = exit; this.event = event; this.detail = detail; } }

// S-26: running needs an active administrator. The first one is created by --migrate-only, never by the runtime,
// so the administrator password never has to stay in the machine environment. One whose password is kept here: a
// directory account cannot sign in while the directory is away.
async function checkAdmin(pool) {
  const n = (await pool.request().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0 AND auth = 'local'")).recordset[0].n;
  if (!n) throw new Refused(EXIT.admin, 'admin_missing', { hint: 'run --migrate-only with MMP_ADMIN_PASSWORD, or re-enable an administrator with a local password (docs/operations.md)' });
  if (env.MMP_ADMIN_PASSWORD) log({ event: 'admin_password_env_left', hint: 'remove MMP_ADMIN_PASSWORD from the machine environment' });
}

// the storage connection settings, read once; a certificate setting that cannot be used is a start refusal (exit 5)
function storageConfig(e = env) {
  try { return dbConfig(e); } catch (x) {
    if (x.code === 'db_cert_config_conflict') throw new Refused(EXIT.access, x.code, { hint: 'MMP_DB_CA_FILE verifies the server; remove MMP_DB_TRUST_CERT (it switches the check off)' });
    if (x.code === 'db_ca_file_unreadable') throw new Refused(EXIT.access, x.code, { hint: 'MMP_DB_CA_FILE must be a readable PEM file with the certificate(s) of the CA' });
    throw x;
  }
}

// the secrets file and the web port's settings, before anything connects or listens: each problem is a start refusal
// that names what to do (exit 5)
const SECRET_HINTS = { load: 'Windows PowerShell could not load the DPAPI library for this account (blocked by a security product?)', not_windows: 'MMP_SECRETS_FILE works on Windows only (DPAPI)', file_missing: 'MMP_SECRETS_FILE names a file that is not there',
  ps_language: 'Windows PowerShell runs in a restricted language mode for this account: DPAPI cannot be called' };
async function openSecrets(signal) {
  try { return await loadSecrets({ env, signal }); } catch (x) {
    if (signal && signal.aborted) return null;   // asked to stop while PowerShell was running: not a refusal
    if (x.code !== 'secrets_unreadable') throw x;
    throw new Refused(EXIT.access, 'secrets_unreadable', { reason: x.reason, hint: SECRET_HINTS[x.reason] || (x.reason === 'file' ? 'the account MMP runs as cannot read the secrets file: ops/set-secret.ps1 -Account <that account>' : /^dpapi_/.test(x.reason) ? 'Windows could not open the secrets file (written on another machine, or damaged): write it again with ops/set-secret.ps1'
      : /^ps_/.test(x.reason) ? 'Windows PowerShell could not be run to open the file (blocked or too slow): see the site check under diagnostics' : 'the secrets file is damaged: write it again with ops/set-secret.ps1') });
  }
}
const ENV_HINTS = { no_file: 'the settings file named by --settings / MMP_SETTINGS_FILE is not there', no_path: '--settings needs a path', cannot_read: 'the account MMP runs as cannot read the settings file',
  encoding: 'save the settings file as UTF-8', too_large: 'the settings file is larger than 64 KiB', not_name_value: 'a line is neither NAME=value, a # comment nor blank', unknown_name: 'a name on that line is not a setting (docs/operations.md lists them)',
  repeated_name: 'a setting is given twice', quoted_value: 'write the value without quotes', secret_name: 'a secret does not go into the settings file: use ops/set-secret.ps1' };
const TLS_HINTS = { plain_http_refused: 'MMP_HOST is a network address: give MMP_TLS_PFX (HTTPS), or MMP_PLAIN_HTTP=1 with MMP_PROXY when an approved proxy in front speaks HTTPS, or leave MMP_HOST unset (this machine only)',
  plain_http_needs_proxy: 'MMP_PLAIN_HTTP=1 needs MMP_PROXY=<the address of the proxy>: only that address is answered',
  tls_config_conflict: 'MMP_TLS_PFX and MMP_PLAIN_HTTP=1 are both set: remove one',
  tls_pfx_unreadable: { file: 'MMP_TLS_PFX cannot be read by this account', password: 'MMP_TLS_PFX_PASSWORD does not open the file', legacy_encryption: 'the PFX uses an old encryption (RC2/RC4): export it again with AES256-SHA256',
    no_key: 'the PFX has no private key: export the certificate with its key', format: 'MMP_TLS_PFX is not a PKCS#12 file' } };
function webPort() {
  try {
    const mode = tlsMode(env);
    return { mode, tls: mode === 'https' ? readPfx(env.MMP_TLS_PFX, env.MMP_TLS_PFX_PASSWORD || '') : null };
  } catch (x) {
    if (!TLS_HINTS[x.code]) throw x;
    throw new Refused(EXIT.access, x.code, { ...(x.reason ? { reason: x.reason } : {}), hint: typeof TLS_HINTS[x.code] === 'string' ? TLS_HINTS[x.code] : TLS_HINTS[x.code][x.reason] });
  }
}

// exit 0: ok; 5: refused, or not readable. Only our own words are printed (settingscheck.js)
function checkSettingsFile() {
  const { checkSettings, text } = require('./settingscheck');
  const file = argAfter('--check-settings');
  let r;
  try { r = file ? checkSettings(fs.readFileSync(path.resolve(file))) : { ok: false, code: 'env_file_missing', problems: [{ reason: 'no_path' }] }; } catch (e) {
    r = e.code === 'ENOENT' || e.code === 'ENOTDIR' ? { ok: false, code: 'env_file_missing', problems: [{ reason: 'no_file' }] } : { ok: false, code: 'env_file_unreadable', problems: [{ reason: 'cannot_read' }] };
  }
  process.stdout.write(text(r));
  process.exitCode = r.ok ? 0 : EXIT.access;
}

// A1: sign-in with the directory's password. The settings are looked at again for every attempt: a CA file put right needs
// no restart. Settings that cannot be used close this one way in, not the platform (a local administrator still signs in)
const plainHttp = () => { try { return tlsMode(env) === 'plain_network'; } catch { return false; } };
const directorySignIn = () => createDirectory({ config: () => ldapConfig(env, { plainHttp: plainHttp() }), domain: () => sessionDomain(env, { plainHttp: plainHttp() }) });
// { state, reason?, servers?, probe? }: probe has one word per server, in the order of the setting
async function directoryFacts() {
  const d = directorySignIn(); const s = stateOf(d);
  try { return s.state === 'on' ? { ...s, probe: await d.probe(d.config()) } : s; } finally { d.close(); }
}
async function checkDirectory() {
  const s = await directoryFacts();
  printKv({ directory: s.state, ...(s.reason ? { reason: s.reason } : {}), ...Object.fromEntries((s.probe || []).map((p, i) => [`server_${i + 1}`, p])) });
  process.exitCode = s.state === 'off' || (s.probe && s.probe.every(p => p === 'ok')) ? 0 : EXIT.access;
}

// a migration that failed for want of a right. Some numbers say so; others say "does not exist, or you do not have
// permission" (1088): there it is asked what the login may do — a mistake in a migration must not read as a missing right,
// nor a deadlock on a login that happens to have few
const DENIED = new Set([229, 230, 262, 297, 300, 4613, 15247]); const DENIED_OR_MISSING = new Set([1088, 2760, 3701, 4902, 15151]);
const migrateDenied = async (pool, number) => DENIED.has(number) || (DENIED_OR_MISSING.has(number)
  && pool.request().query("SELECT HAS_PERMS_BY_NAME(NULL, 'DATABASE', 'CREATE TABLE') AS c, HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'CONTROL') AS a").then(r => r.recordset[0].c !== 1 || r.recordset[0].a !== 1, () => false));
async function runMigrations(stopSignal) {
  const cfg = storageConfig({ ...env, MMP_DB_USER: env.MMP_MIGRATE_USER || env.MMP_DB_USER, MMP_DB_PASSWORD: env.MMP_MIGRATE_PASSWORD || env.MMP_DB_PASSWORD });
  const pool = await connect(cfg, { log, retries: 3, signal: stopSignal });
  try {
    const pw = env.MMP_ADMIN_PASSWORD;
    if (pw != null && (pw.length < 12 || pw.length > 1024)) throw new Refused(EXIT.admin, 'admin_password_short', { hint: '12 to 1024 characters' });
    const admin = pw ? { login: 'admin', pwHash: await hashPassword(pw) } : null;
    const applied = await migrate(pool, { log, admin, lockMs: Number(env.MMP_MIGRATE_LOCK_MS || 10000) }).catch(async e => {
      if (e.code === 'schema_refused') throw new Refused(EXIT.schema, 'schema_refused', { problems: e.problems });
      if (e.code === 'migrate_locked') throw new Refused(EXIT.schema, 'migrate_locked', { reason: e.reason || 'lock_busy', hint: 'a platform or another migration is running: ops/stop.ps1 -Disable first' });
      if (await migrateDenied(pool, e.number)) throw new Refused(EXIT.access, 'migrate_denied', { number: e.number, hint: 'this login may not change the schema: --migrate-only runs as the schema owner (MMP_MIGRATE_USER, MMP_MIGRATE_PASSWORD; ops/migrate.ps1 -MigrateUser). Nothing was changed' });
      if (e.code === 'admin_disabled') throw new Refused(EXIT.admin, 'admin_disabled', { hint: 're-enable the admin login (docs/operations.md), the first-install password does not replace it' });
      throw e;
    });
    log({ event: 'migrate_done', applied });
  } finally { await pool.close().catch(() => {}); }
}

// --backup / --restore-check: key: value lines on standard output (for the operator and ops/backup.ps1), one log event
const printKv = o => process.stdout.write(Object.entries(o).map(([k, v]) => `${k}: ${v && typeof v === 'object' ? JSON.stringify(v) : v ?? '-'}`).join('\n') + '\n');
async function runBackup() {
  const cfg = storageConfig({ ...env, MMP_DB_USER: env.MMP_MIGRATE_USER || env.MMP_DB_USER, MMP_DB_PASSWORD: env.MMP_MIGRATE_PASSWORD || env.MMP_DB_PASSWORD });
  try { printKv(await require('./backup').backup(cfg, { folder: backupOnly || null, lockMs: Number(env.MMP_MIGRATE_LOCK_MS || 10000), log })); } catch (e) {
    if (e.code === 'backup_locked') throw new Refused(EXIT.schema, 'backup_locked', { reason: e.reason, hint: 'a migrate run holds the schema lock: try again when it is done' });
    throw e;
  }
}
async function runSchemaStatus() {
  const cfg = storageConfig({ ...env, MMP_DB_USER: env.MMP_MIGRATE_USER || env.MMP_DB_USER, MMP_DB_PASSWORD: env.MMP_MIGRATE_PASSWORD || env.MMP_DB_PASSWORD });
  const pool = await connect({ ...cfg, requestTimeout: 15000 }, { retries: 1 });
  try {
    const s = await checkSchema(pool, migrationFiles());
    printKv({ applied_max: s.applied.length ? s.applied[s.applied.length - 1] : 0, pending: s.pending.length, problems: s.problems.map(p => p.code).join(' ') || '-' });
  } finally { await pool.close().catch(() => {}); }
}
async function runRestoreCheck() {
  if (!restoreCheckOnly) throw new Refused(EXIT.fatal, 'restore_check_needs_file', { hint: 'mmp --restore-check <backup file on the SQL Server machine>' });
  const cfg = storageConfig({ ...env, MMP_DB_USER: env.MMP_DBA_USER, MMP_DB_PASSWORD: env.MMP_DBA_PASSWORD });
  let r;
  // a copy that could not be dropped is site data left online: its name is printed and the run fails
  const left = (copy, dropped) => { if (copy && dropped !== 'yes') { process.stdout.write(`copy_left: ${copy}\n`); return true; } return false; };
  try { r = await require('./backup').restoreCheck(cfg, { file: restoreCheckOnly, files: migrationFiles(), log }); } catch (e) {
    if (e.copy) left(e.copy, 'no');
    if (e.code === 'backup_unusable') throw new Refused(2, 'backup_unusable', { number: e.number, hint: 'RESTORE VERIFYONLY failed: the file is damaged, incomplete or not a backup' });
    if (e.code === 'restore_not_permitted') throw new Refused(EXIT.access, e.code, { number: e.number, hint: 'MMP_DBA_USER must be a login with dbcreator (or sysadmin): reading a backup needs CREATE DATABASE' });
    if (/^restore_/.test(e.code || '')) throw new Refused(EXIT.fatal, e.code, { need_bytes: e.need_bytes, free_bytes: e.free_bytes });
    throw e;
  }
  printKv(r);
  if (left(r.copy, r.dropped)) throw new Refused(EXIT.fatal, 'restore_check_copy_left', { hint: 'drop the database named on the copy_left line' });
  if (r.schema === 'foreign') throw new Refused(EXIT.schema, 'restore_check_foreign', { hint: 'the backup holds a schema history this executable does not know' });
}

// mmp --diagnose: what support needs when MMP will not start — no web, no engine, no run file, no DDL, nothing written to
// the database. Prints the share text (safe fields only) and exits 0 even when the database cannot be reached.
const DIAGNOSE_MS = 60000;
async function diagnose() {
  // one deadline for the whole run: what is known by then is printed, and the process ends (a connection left open by a
  // hung server must not keep it up). Exit 0 always: the output is the result
  const finish = text => new Promise(() => process.stdout.write(text, () => process.exit(0)));
  const outFile = argAfter('--out');
  // --out: the text goes into a new file, after the site's values are searched for in it (also when the run timed out)
  let writing = false;   // once: the deadline and the finished run must not both write
  function writeOut(d) {
    if (writing) return; writing = true;
    if (!outFile) { process.stderr.write('--out needs a file name\n'); process.exit(1); }
    d.events = logTail(path.join(logDir, 'mmp.log'), 2000);
    const text = safeText(d, 2000) + `release.sha256sums: ${releaseCheck()}\n`;
    // the site's values: a secret found in the text means the filter failed — nothing is written; a name of the site
    // (host, account, folder) is replaced by "?" wherever it still stands. Only the kind is said, never the value
    let masked = 0; let body = text;
    const escape = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [k, v, secret] of siteValues(env, (d.config && d.config.secrets && d.config.secrets.names) || secretNamesSeen)) {
      const re = new RegExp(escape(v), 'gi');   // case does not hide a name (PLANTDB, plantdb)
      if (!re.test(body)) continue;
      if (secret) { process.stderr.write(`bundle_refused: the text would contain the value of ${k}; nothing written\n`); process.exit(2); }
      body = body.replace(new RegExp(escape(v), 'gi'), () => { masked++; return '?'; });
    }
    body += `masked: ${masked}\n`;
    try { fs.writeFileSync(outFile, body, { flag: 'wx' }); } catch (e) { process.stderr.write(`cannot write ${e.code || 'error'}\n`); process.exit(1); }
    process.stdout.write(`written: ${Buffer.byteLength(body)} bytes — read it before it leaves this machine\n`, () => process.exit(0));
  }
  const safeText = (d, events) => { try { return shareText(d, { events }); } catch (e) { return `MMP diagnostics ${new Date().toISOString()}\ndiagnose_error: ${e && /^[A-Za-z0-9_]{1,64}$/.test(e.code || e.name) ? e.code || e.name : 'error'}\n`; } };
  let partial = null;
  const timer = setTimeout(() => {
    const d = partial || { at_utc: new Date().toISOString(), app: {}, config: { env: {} }, db: {} };
    d.db = { ...(d.db || {}), error: 'diagnose_timeout' }; d.events = logTail(path.join(logDir, 'mmp.log'));
    if (outFile !== null) writeOut(d); else finish(safeText(d));
  }, DIAGNOSE_MS);
  const d = await diagnoseRun(x => { partial = x; });
  clearTimeout(timer);
  if (outFile !== null) return writeOut(d);
  return finish(safeText(d));
}
// the release list next to the executable (SHA256SUMS), checked: ok | mismatch | missing (no list) | unreadable
function releaseCheck() {
  try {
    const dir = path.dirname(process.execPath);
    let list; try { list = fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').replace(/^\uFEFF/, ''); } catch { return 'missing'; }
    let n = 0;
    for (const line of list.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim()); if (!m) return 'mismatch';   // a line that is not a hash and a name
      n++;
      const f = path.join(dir, ...m[2].split(/[\\/]/));
      let h; try { h = require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return 'mismatch'; }
      if (h !== m[1]) return 'mismatch';
    }
    if (!n) return 'missing';
    return 'ok';
  } catch { return 'unreadable'; }
}
// what of this site must never be in a diagnostics file: secret values and the names that identify the site
function siteValues(e, secretNames = []) {
  const out = [];
  const fromFile = new Set(secretNames);
  for (const [key, v] of Object.entries(e)) {
    if (!v || typeof v !== 'string') continue;
    const k = key.toUpperCase();   // (Windows names its variables in any case)
    // every value the secrets file gave, and anything named like a secret (MMP_SRC_APIKEY, MMP_SRC_X_CREDENTIAL, ...)
    if (fromFile.has(key) || fromFile.has(k) || (/^MMP_/.test(k) && !/_ENV$/.test(k) && /(PASS|PWD|_PW$|TOKEN|SECRET|KEY|CRED|AUTH)/.test(k))) { if (v.length >= 4) out.push([k, v, true]); continue; }
    if (['MMP_DB_USER', 'MMP_LOG_DIR', 'MMP_RUN_DIR', 'MMP_MIGRATE_USER', 'MMP_DBA_USER', 'MMP_DB_NAME', 'MMP_PROXY', 'MMP_TLS_PFX', 'MMP_DB_CA_FILE', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_DOMAIN', 'MMP_SECRETS_FILE', 'COMPUTERNAME', 'USERDOMAIN', 'USERNAME', 'USERDNSDOMAIN', 'LOGONSERVER'].includes(k)) out.push([k, v.replace(/^\\\\/, '')]);
    // a server setting is host\instance,port: each part on its own, and the first label of a dotted name
    if (k === 'MMP_DB_SERVER' || k === 'MMP_HOSTS' || k === 'MMP_LDAP_URL') for (const x of v.split(/[\\,]/)) { const h = k === 'MMP_LDAP_URL' ? x.trim().replace(/^[a-z]+:\/\//i, '').replace(/(:\d+)?\/?$/, '') : x.trim(); out.push([k, h]); if (/[A-Za-z]/.test(h)) out.push([k, h.split('.')[0]]); }
  }
  const host = require('node:os').hostname();
  const sf = envInfo.file || (envError && envError.file);
  if (sf) out.push(['settings file', sf], ['settings folder', path.dirname(sf)]);
  if (process.env.MMP_SETTINGS_FILE) out.push(['MMP_SETTINGS_FILE', process.env.MMP_SETTINGS_FILE]);
  out.push(['log folder', logDir], ['run folder', runDir], ['host name', host], ['host name', host.split('.')[0]]);
  // longest first: a folder before the host name inside it
  return out.filter(([, v, secret]) => v && (secret || (v.length >= 4 && !/^(localhost|127\.0\.0\.1|::1|mmp|sa|admin)$/i.test(v)))).sort((a, b) => b[1].length - a[1].length);
}
let secretNamesSeen = [];
async function diagnoseRun(progress) {
  let pool = null; let d = null; let host = null;
  // the secrets file first (the database password may be in it); when it cannot be opened that is said and the run
  // goes on with the environment alone
  let secrets; try { const s = await loadSecrets({ env }); env = s.env; secrets = s.info; secretNamesSeen = s.info.names || []; } catch (x) { secrets = { error: x.reason || 'error' }; }
  let tls = null; try { const w = webPort(); tls = { mode: w.mode, cert: w.tls ? w.tls.facts : null }; } catch (x) { tls = { mode: x.event || 'error', reason: (x.detail && x.detail.reason) || null, cert: null }; }
  let directory = null;
  const collectDiagnostics = o => collectAll({ ...o, tls, secrets, directory, envFile: envError ? { error: envError.code, reason: envError.reason, line: envError.line || null } : envInfo });
  try {
    // the host first, without the database: what Windows says is known even when the database is not (D2).
    // --probe-host also starts the PowerShell check (DPAPI, language mode, elevation, ACL)
    host = await probeHost({ active: process.argv.includes('--probe-host'), env, sea: inSea }).catch(() => null);
    progress(await collectDiagnostics({ pool: null, env, logDir, runDir, host }));
    directory = await directoryFacts().catch(() => null);
    try { pool = await connect({ ...dbConfig(env), requestTimeout: 5000 }, { retries: 1 }); } catch (e) { d = await collectDiagnostics({ pool: null, env, logDir, runDir, host }); d.db = { error: e.code || e.name || 'error', number: e.number }; }
    if (pool) {
      // first, tested and not taken: is a platform or a migration running? (a platform holds mmp_instance and mmp_migrate
      // shared; a migration holds mmp_migrate exclusively.) During a migration the tables are not read: they would wait on it
      const t = await pool.request().query("SELECT APPLOCK_TEST('public', 'mmp_instance', 'Exclusive', 'Session') AS instance_free, APPLOCK_TEST('public', 'mmp_migrate', 'Shared', 'Session') AS migrate_shared_free")
        .then(r => r.recordset[0], () => null);
      const migrating = !!t && t.migrate_shared_free === 0;
      d = await collectDiagnostics({ pool, env, logDir, runDir, light: migrating, host });
      d.engine = { ...(d.engine || {}), lock: { platform_running: t ? t.instance_free === 0 : null, migration_running: t ? migrating : null,
        heartbeat_recent: migrating ? null : await platformAlive(() => pool.request(), 120).catch(() => null) } };
    }
  } catch (e) { d = d || { at_utc: new Date().toISOString(), app: {}, config: { env: {} }, db: {} }; d.db = { ...d.db, error: e.code || e.name || 'error' }; }
  finally { if (pool) await pool.close().catch(() => {}); }
  d.events = logTail(path.join(logDir, 'mmp.log'));   // what the last runs logged (start refusals, connection failures)
  d.host = d.host || host; d.verdict = verdict(d);   // after the database error and the lock test above
  return d;
}

async function main() {
  let pool = null, apiPool = null, engine = null, app = null, maintenance = null, tt = null, mt = null, mRun = null, stopping = null, booting = null, lock = null, lt = null, lockState = null;
  const ac = new AbortController();

  // shutdown: once, whatever asks for it. A deadline guards against anything that does not finish; it does not keep
  // the process alive by itself (unref), so a clean stop ends with an empty event loop, not process.exit.
  const shutdown = reason => stopping || (stopDone = stopping = (async () => {
    log({ event: 'shutdown_start', reason });
    const limit = Number(env.MMP_SHUTDOWN_MS || 30000);
    const kill = setTimeout(() => { log({ event: 'shutdown_timeout', ms: limit }); process.exit(EXIT.fatal); }, limit).unref();
    ac.abort();
    await booting?.catch(() => {});   // start-up stops at its next step (it checks `stopping`); nothing is closed under it
    clearTimeout(mt); mt = null; clearTimeout(lt); lt = null; clearInterval(tt); tt = null;
    const closing = app ? app.close().catch(() => {}) : null;
    const dropped = engine ? await engine.stop() : null;
    if (engine && pool && !/lock_lost|superseded|schema/.test(reason) && await engine.owns()) await markStopped(pool).catch(e => log({ event: 'stop_mark_failed', code: e.code || e.name }));   // an upgrade right after this is not blocked (not after a lost lock: another platform may be running)
    await mRun;   // a maintenance run in progress finishes its batch
    await closing;
    if (apiPool) await apiPool.close().catch(() => {});   // after the HTTP server has closed: no request is left on it
    if (pool) await pool.close().catch(() => {});
    if (lock) await lock.close();
    if (control) control.clear();
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    log({ event: 'shutdown_complete', reason, pending_dropped: dropped ? dropped.pending_dropped : 0, abandoned: dropped ? dropped.abandoned : 0 });
    process.exitCode = 0;
    // done: a call left behind (a database driver still connecting to a server that never answers, from a collection or
    // a diagnostics test) may keep the event loop up until its own timeout — the stop was clean, so exit shortly
    clearTimeout(kill);
    setTimeout(() => process.exit(), 2000).unref();   // keeps an exit code set after this (lock lost: 3)
  })());
  const onSignal = s => shutdown(s);
  if (checkOnly) return checkSettingsFile();
  if (diagnoseOnly) return diagnose();
  // a settings file that was asked for and cannot be used: nothing runs on other settings instead
  if (versionOnly && !migrateOnly && !schemaStatusOnly && backupOnly === null && restoreCheckOnly === null && !configMode && !directoryOnly) { const m = migrationFiles(); printKv({ version: build.version, commit: build.commit, migrations_max: m.length ? Number(m[m.length - 1].name.slice(0, 3)) : 0 }); return; }
  // (--version alone says what the executable is and reads no setting; with any other mode it is that mode that counts)
  const justVersion = versionOnly && !migrateOnly && !schemaStatusOnly && backupOnly === null && restoreCheckOnly === null && !configMode && !directoryOnly;
  if (envError && !justVersion) {
    if (configMode || directoryOnly) { process.stderr.write(`the settings file cannot be used (${envError.code}${envError.line ? `, line ${envError.line}` : ''}: ${envError.reason})\n`); process.exitCode = EXIT.access; return; }
    throw new Refused(EXIT.access, envError.code, { reason: envError.reason, ...(envError.line ? { line: envError.line } : {}), hint: ENV_HINTS[envError.reason] || 'see docs/operations.md, "Settings and secrets"' });
  }
  if (envInfo.shadowed.length) log({ event: 'env_shadowed', count: envInfo.shadowed.length, hint: 'settings in the machine environment are ignored: the settings file is used' });
  // --migrate-only keeps the default signal handling: an interrupted run dies and its one transaction rolls back
  if (migrateOnly) return runMigrations(ac.signal);
  if (directoryOnly) return checkDirectory();
  // a client of the running MMP's API (configcli.js): no database, no log file
  if (configMode) { process.exitCode = await require('./configcli').run(process.argv.slice(2), env); return; }
  if (schemaStatusOnly) return runSchemaStatus();
  if (backupOnly !== null) return runBackup();
  if (restoreCheckOnly !== null) return runRestoreCheck();
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);

  control = createControl({ dir: runDir, log, onStop: shutdown });
  booting = boot();
  await booting;

  async function boot() {
    const secrets = await openSecrets(ac.signal);
    if (!secrets || stopping) return;
    env = secrets.env;
    if (secrets.info.source === 'dpapi') log({ event: 'secrets_loaded', count: secrets.info.count, ignored: secrets.info.ignored, shadowed: secrets.info.shadowed.length });
    if (stopping) return;
    const web = webPort();
    if (web.mode === 'plain_network') log({ event: 'plain_http_network', hint: 'the web port speaks plain HTTP to the proxy in MMP_PROXY (MMP_PLAIN_HTTP=1)' });
    // a certificate that is over (or not valid yet) does not stop the start — the engine must run; it is said, and so is one about to end
    const expired = f => { if (!f) return; if (f.days_left < 0) log({ event: 'tls_cert_expired', days: -f.days_left }); else if (f.not_yet_valid) log({ event: 'tls_cert_not_yet_valid' }); else if (f.days_left < 30) log({ event: 'tls_cert_expiring', days_left: f.days_left }); };
    if (web.tls) expired(web.tls.facts);
    const directory = directorySignIn(); const ds = stateOf(directory);
    if (ds.state === 'on') log({ event: 'directory_sign_in', servers: ds.servers });
    else if (ds.state === 'invalid') log({ event: 'ldap_config_invalid', reason: ds.reason, hint: 'accounts of the directory cannot sign in until the MMP_LDAP_ settings are right; local accounts can (docs/operations.md)' });
    const dbCfg = storageConfig();
    // another server whose certificate is not checked: allowed (a stock SQL Server has nothing a CA file could verify),
    // but said at every start and in diagnostics
    if (dbCertState(env) === 'not_verified') log({ event: 'db_cert_not_verified', hint: 'the storage server is another machine and its certificate is not checked: give MMP_DB_CA_FILE when the server has a certificate from your CA' });
    try {
      pool = await connect(dbCfg, { log, signal: ac.signal });
    } catch (e) { if (e.code === 'stopped') return; throw e; }
    if (stopping) return;

    // S-24 / S-25: refuse before touching anything
    // order: powers first (a privileged login is refused even on an empty database), then the schema, then the grants
    // on its tables (only meaningful once the tables exist)
    const powers = await runtimePrivileges(pool);
    if (powers.length) throw new Refused(EXIT.access, 'runtime_privileged', { checks: powers, hint: 'run as a login that is only a member of mmp_runtime' });
    if (stopping) return;
    const held = await holdRuntimeLock(dbCfg);
    if (held.busy === 'migration') throw new Refused(EXIT.schema, 'migration_running', { hint: 'a --migrate-only run holds the schema lock' });
    if (held.busy === 'instance') throw new Refused(EXIT.schema, 'instance_running', { hint: 'another MMP uses this database: stop it first (ops/stop.ps1)' });
    lock = held; lockState = { state: 'held', at_utc: new Date().toISOString() };
    if (stopping) return;
    // a runtime user the DBA has not yet put into mmp_runtime sees none of the tables (not even schema_version): say that,
    // not "schema behind" (install step "block 2"). Without the role the schema has never been made: schema_behind is right
    const role = (await pool.request().query("SELECT CASE WHEN DATABASE_PRINCIPAL_ID('mmp_runtime') IS NULL THEN NULL ELSE IS_ROLEMEMBER('mmp_runtime') END AS m")).recordset[0].m;
    if (role === 0) throw new Refused(EXIT.access, 'runtime_grants_missing', { missing: ['role:mmp_runtime'], hint: 'add the runtime user to mmp_runtime: ALTER ROLE mmp_runtime ADD MEMBER <user> (install.ps1 -PrintSql, block 2)' });
    const schemaOk = async () => {
      const schema = await checkSchema(pool, migrationFiles());
      if (schema.problems.length) throw new Refused(EXIT.schema, 'schema_refused', { problems: schema.problems });
      if (schema.pending.length) throw new Refused(EXIT.schema, 'schema_behind', { pending: schema.pending.map(f => f.version), hint: 'run --migrate-only' });
    };
    await schemaOk();
    // the lock connection of a running platform may have dropped for a moment (it takes the locks back within seconds):
    // its heartbeat still says it is alive. After a crash this clears within two cycles + 10 s (at most 2 minutes).
    // permissions before any table read of ours: a table the login cannot read is a missing grant, not a fatal query error
    const access = await runtimeObjectAccess(pool);
    if (access.denied.length) throw new Refused(EXIT.access, 'runtime_privileged', { checks: access.denied, hint: 'a permission grants.sql denies is in effect (a direct grant or role membership)' });
    if (access.missing.length) throw new Refused(EXIT.access, 'runtime_grants_missing', { missing: access.missing, hint: 'run --migrate-only (re-applies grants.sql) and add the login to mmp_runtime' });
    if (await platformAlive(() => pool.request(), 120)) throw new Refused(EXIT.schema, 'instance_running', { reason: 'heartbeat_recent', hint: 'another MMP wrote its heartbeat moments ago; after a crash, wait two cycles' });
    await checkAdmin(pool);
    if (stopping) return;
    await ensurePresets(pool, log);
    if (stopping) return;

    // the schema lock must stay ours: lost (a migration got in after a reconnect) or retaken onto a changed schema -> stop,
    // exit 3. One check at a time, shared by the timer and by the engine before its first write after a storage outage:
    // a retaken lock counts only once the schema has been checked again.
    let lockChain = Promise.resolve(); let needSchema = false;
    const checkLock = () => {
      const p = lockChain.then(async () => {
        const st = await lock.check();
        lockState = { state: st, at_utc: new Date().toISOString() };
        if (stopping) return { ok: false };   // a stop closed the lock under the check: not a lost lock
        // retaken locks count only after the schema was checked again; a check the database dropped out of is tried
        // again next time (not a refusal: the engine keeps collecting meanwhile)
        if (st === 'retaken') needSchema = true;
        let bad = st === 'lost' ? 'schema_lock_lost' : st === 'lost_instance' ? 'instance_lock_lost' : null;
        if (!bad && needSchema && (st === 'held' || st === 'retaken')) {
          const r = await schemaOk().then(() => null, e => (e instanceof Refused ? e.event || 'schema_check_failed' : storeDown(e) ? 'again' : 'schema_check_failed'));
          if (r === 'again') return { ok: false };
          bad = r; if (!bad) { needSchema = false; log({ event: 'lock_retaken' }); }
        }
        if (stopping) return { ok: false };   // a stop came during the schema check: it ends with its own exit code
        if (bad) { log({ event: bad }); process.exitCode = EXIT.schema; shutdown(bad).then(() => { process.exitCode = EXIT.schema; }); return { ok: false, bad }; }
        return { ok: st === 'held' || st === 'retaken' };   // unreachable: not yet ours to write under
      });
      lockChain = p.catch(() => {});
      return p;
    };
    // another engine started on this database while this one could not reach it: stop, exit 3, and do not mark a clean stop
    const onSuperseded = () => { process.exitCode = EXIT.schema; shutdown('engine_superseded').then(() => { process.exitCode = EXIT.schema; }); };
    // the API reads and writes through its own connections: screens asking a slow database cannot take the ones the
    // engine saves with. A request waits at most 5 s for one (then 503: the
    // screen's own limit is 10 s). Opened before the engine starts: nothing collects while there is no API.
    try {
      apiPool = await connect({ ...dbCfg, pool: { max: 8, min: 0, acquireTimeoutMillis: 5000 } }, { log, signal: ac.signal });
    } catch (e) { if (e.code === 'stopped') return; throw e; }
    if (stopping) return;
    // that connect may have waited for a database that went away: the locks are looked at again (and the schema, when
    // they had to be taken back) before the engine takes the database for its own
    const notHeld = () => new Refused(EXIT.schema, 'lock_not_held', { hint: 'the database locks could not be confirmed at start; the task starts MMP again' });
    if (!(await checkLock()).ok) { if (stopping) return; throw notHeld(); }
    engine = createEngine({ pool, log, env, logDir, stopping: () => !!stopping, fence: () => checkLock().then(r => r.ok, () => false), onSuperseded });
    await engine.startup().catch(e => { throw e.code === 'ELOCK_NOT_HELD' ? notHeld() : e; });   // (it waits for a save still on its way, and looks at the locks again)
    if (stopping) return;
    engine.start();
    maintenance = createMaintenance({ pool, log, selfId: () => engine.selfSignalId,
      ready: () => engine.settled(), generation: () => engine.generation });
    // the next run is scheduled when the previous one has finished, so two never overlap; none is scheduled once stopping
    const loop = () => { if (!stopping) mt = setTimeout(() => { mRun = settings(pool).then(maintenance).catch(e => log({ event: 'maintenance_failed', code: e.code || e.name })).finally(loop); }, 60000); };
    loop();
    const watchLock = () => { if (!stopping) lt = setTimeout(async () => {
      const r = await checkLock().catch(() => ({ ok: false }));
      if (!stopping && !r.bad) watchLock();
    }, Number(env.MMP_LOCK_CHECK_MS || 5000)); };   // short: while the lock is gone another platform or a migration could get in
    watchLock();
    // changes are accepted only while the database locks are known to be ours (as the engine's writes are)
    const owner = () => !!lockState && (lockState.state === 'held' || lockState.state === 'retaken') && !needSchema;
    let reloadTls;
    ({ app, reloadTls } = createApi({ pool: apiPool, engine, log, cookieSecure: env.MMP_COOKIE_SECURE === '1', hosts: String(env.MMP_HOSTS || '').split(','), owner, directory,
      tls: web.tls, hsts: env.MMP_HSTS === '1', proxy: web.mode !== 'https' && env.MMP_PROXY ? env.MMP_PROXY : null, diag: { tlsMode: web.mode, secrets: secrets.info, envFile: envInfo, env, logDir, runDir, lock: () => lockState, maintenance: () => (maintenance ? maintenance.last : null), startedMs: Date.now() - Math.round(process.uptime() * 1000) } }));
    const port = Number(env.MMP_PORT || 8480);
    // ("localhost" would make one listener per address it resolves to; one listener, so a renewed certificate reaches every connection)
    await app.listen({ port, host: !env.MMP_HOST || /^localhost$/i.test(env.MMP_HOST) ? '127.0.0.1' : env.MMP_HOST.replace(/^\[(.*)\]$/, '$1') });
    if (stopping) return;
    // A renewed certificate file is taken up without a restart: once a minute the file is read (once) and, when its
    // content is new, judged as read. It replaces the certificate in use when it opens and is valid now — or when the
    // one in use is no longer valid anyway. What cannot be used leaves the certificate in service, is said once per
    // content (an unreadable file: once until it reads again) and is tried again; an expired certificate is said daily.
    if (web.tls) {
      let stamp = web.tls.stamp; let facts = web.tls.facts; let said = null; let saidDay = new Date().toISOString().slice(0, 10);
      const fail = (key, reason) => { if (said !== key) { said = key; log({ event: 'tls_reload_failed', reason }); } };
      tt = setInterval(() => {
        let buf = null; try { buf = fs.readFileSync(env.MMP_TLS_PFX); } catch { fail('file', 'file'); }
        const now = buf && stampOfBytes(buf);
        if (now && now !== stamp) {
          try {
            const next = openPfx(buf, env.MMP_TLS_PFX_PASSWORD || '');
            if (!usable(next.facts) && usable(facts)) fail(now, validity(next.facts).not_yet_valid ? 'not_yet_valid' : 'expired');   // (tried again every minute: its time may come)
            else { reloadTls(next); stamp = next.stamp; facts = next.facts; said = null; log({ event: 'tls_reloaded', days_left: facts ? facts.days_left : null }); expired(facts); }
          } catch (e) { fail(now, e.reason || e.code || 'error'); }
        } else if (now) said = null;
        const day = new Date().toISOString().slice(0, 10);
        if (day !== saidDay) { saidDay = day; if (facts) expired({ ...facts, ...validity(facts) }); }
      }, Number(env.MMP_TLS_CHECK_MS || 60000));
      tt.unref();
    }
    log({ event: 'ready', tls: web.mode, version: build.version, commit: build.commit, port: app.server.address().port, sea: inSea, run_id: control.runId, startup_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e6), restart_count: engine.restartCount });
  }
}

// an exception nobody caught: say so in the log (the default prints to a console nobody sees), then end — the task
// starts the platform again within a minute
process.on('uncaughtException', e => { try { log({ event: 'uncaught_exception', code: (e && (e.code || e.name)) || 'unknown' }); } finally { process.exit(EXIT.fatal); } });
process.on('unhandledRejection', e => log({ event: 'unhandled_rejection', code: (e && (e.code || e.name)) || 'unknown' }));
main().catch(async e => {
  if (stopDone) { await stopDone.catch(() => {}); return; }   // asked to stop: a start-up step failing under it is not a refusal
  if (control) control.clear();
  if (e instanceof Refused) log({ event: e.event, ...e.detail });
  else log({ event: 'fatal', code: e.code || e.name, number: e.number });
  process.exit(e instanceof Refused ? e.exit : EXIT.fatal);
});
