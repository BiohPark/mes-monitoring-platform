'use strict';
// C2: is this settings file one an installation can be made from? What the file alone can say — nothing is opened,
// connected to or written: the certificate files, the database and the folders may be on another machine (the file is
// prepared on an office PC). `mmp.exe --check-settings <file>` prints the answer; install.ps1 asks it before it
// changes anything, so the rules exist once.
// A problem names the setting (one of our own names), its line and a reason — never a value, a path or a name we do not know.
const crypto = require('node:crypto');
const path = require('node:path');
const { parse, MAX_BYTES } = require('./envfile');
const { tlsMode } = require('./tlsconf');
const { settingFaults, NAMES: LDAP } = require('./ldap');

const PORTS = ['MMP_DB_PORT', 'MMP_PORT'];
const TIMES = ['MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_TLS_CHECK_MS', 'MMP_MIGRATE_LOCK_MS'];
// the server reads '1' as yes and anything else as no: "true" would silently mean no
const SWITCHES = ['MMP_DB_TRUST_CERT', 'MMP_PLAIN_HTTP', 'MMP_HSTS', 'MMP_COOKIE_SECURE'];
const PATHS = ['MMP_TLS_PFX', 'MMP_DB_CA_FILE', 'MMP_LDAP_CA_FILE', 'MMP_SECRETS_FILE', 'MMP_LOG_DIR', 'MMP_RUN_DIR'];
// what the installer fills in when the file does not say (ConvertFrom-MmpSettingsBytes in ops/common.ps1)
const FOLDERS = { MMP_LOG_DIR: 'C:\\ProgramData\\MMP\\logs', MMP_RUN_DIR: 'C:\\ProgramData\\MMP\\run' };
const CONFIG_DIR = 'C:\\ProgramData\\MMP\\config';
const NOT_IN = [CONFIG_DIR, 'C:\\Windows', 'C:\\Program Files\\MMP'];
const NOT_OVER = [...NOT_IN, 'C:\\Users', 'C:\\Program Files (x86)'];

const isInt = (s, lo, hi) => /^\d{1,9}$/.test(s) && Number(s) >= lo && Number(s) <= hi;
// with its drive: C:logs and \logs mean another folder for every process that asks (the scripts, Task Scheduler, MMP).
// By pattern, not path.isAbsolute: the file is checked on any machine. (A development path on macOS or Linux is taken there.)
const isFull = (p, platform) => /^[A-Za-z]:[\\/]/.test(p) || (platform !== 'win32' && p.startsWith('/'));
const norm = p => path.win32.normalize(p).replace(/[\\.\s]+$/, '').toLowerCase();
const isRoot = dir => /^([a-z]:)?$/.test(norm(dir));
const holds = (dir, other) => { const d = norm(dir); const o = norm(other); return o === d || o.startsWith(`${d}\\`); };

// parsed: what envfile.parse returns -> [{ reason, name, line }]
function problems({ values, lines }, { platform = process.platform } = {}) {
  const out = [];
  const add = (reason, name) => out.push({ reason, name, line: lines[name] || null });
  if (!values.MMP_DB_SERVER) add('required_missing', 'MMP_DB_SERVER');
  for (const n of PORTS) if (n in values && !isInt(values[n], 1, 65535)) add('port_invalid', n);
  for (const n of TIMES) if (n in values && !isInt(values[n], 1, 86400000)) add('number_invalid', n);
  for (const n of SWITCHES) if (n in values && !/^[01]$/.test(values[n])) add('switch_invalid', n);
  if (values.MMP_DB_TRUST_CERT === '1' && values.MMP_DB_CA_FILE) add('db_cert_config_conflict', 'MMP_DB_CA_FILE');
  let web = null;
  try { web = tlsMode(values); } catch (e) { add(e.code, e.code === 'tls_config_conflict' ? 'MMP_PLAIN_HTTP' : e.code === 'plain_http_needs_proxy' ? 'MMP_PROXY' : 'MMP_HOST'); }
  // sign-in with the directory's password: the rules of the start (which only closes that sign-in; an installation is refused)
  for (const p of settingFaults(values)) add(p.reason, p.name);
  if (web === 'plain_network' && LDAP.some(n => values[n])) add('ldap_needs_https', 'MMP_LDAP_URL');
  const full = new Set(PATHS.filter(n => n in values && isFull(values[n], platform)));
  for (const n of PATHS) if (n in values && !full.has(n)) add('path_not_full', n);
  // the installer replaces the permissions of the log and run folders (the task account may write there, everybody
  // else is taken out): such a folder must not hold the settings, a secret, a certificate or a part of Windows,
  // nor lie among the program's own files (the task account could then change what an administrator runs)
  const kept = PATHS.filter(n => full.has(n) && !(n in FOLDERS));
  const wrong = new Set();
  for (const [n, standard] of Object.entries(FOLDERS)) {
    if (n in values && !full.has(n)) continue;
    const dir = values[n] || standard;
    // (a folder the file does not name: the setting that lies in it is the one to correct)
    if (!(n in values)) kept.filter(k => holds(dir, values[k])).forEach(k => wrong.add(k));
    else if (isRoot(dir) || [...NOT_OVER, ...kept.map(k => values[k])].some(p => holds(dir, p)) || NOT_IN.some(p => holds(p, dir))) wrong.add(n);
  }
  // so are those of the folder the secrets file lies in (set-secret.ps1: nobody but the task account may even read there)
  if (full.has('MMP_SECRETS_FILE')) {
    const dir = path.win32.dirname(values.MMP_SECRETS_FILE);
    const above = holds(dir, CONFIG_DIR) && norm(dir) !== norm(CONFIG_DIR);
    if (isRoot(dir) || above || NOT_OVER.some(p => p !== CONFIG_DIR && holds(dir, p)) || holds('C:\\Windows', dir) || norm(values.MMP_SECRETS_FILE) === norm(`${CONFIG_DIR}\\mmp.env`)) wrong.add('MMP_SECRETS_FILE');
  }
  for (const n of PATHS) if (wrong.has(n)) add('path_collision', n);
  return out;
}

// the file's bytes -> { ok, sha256, code, problems }. sha256: the installer compares it with the bytes it read itself,
// so what was checked is what is installed
function checkSettings(buf, opts) {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  let parsed;
  // (the installed file is this one's settings with the defaults and two comment lines added: it must still be readable)
  try { parsed = parse(buf); if (buf.length > MAX_BYTES - 2048) throw Object.assign(new Error('too large'), { code: 'env_file_invalid', reason: 'too_large' }); } catch (e) { return { ok: false, sha256, code: e.code, problems: [{ reason: e.reason, name: null, line: e.line || null }] }; }
  const found = problems(parsed, opts);
  return found.length ? { ok: false, sha256, code: 'settings_invalid', problems: found } : { ok: true, sha256, code: null, problems: [] };
}

const lineOf = p => `problem: ${[p.reason, p.name, p.line ? `line ${p.line}` : null].filter(Boolean).join(' ')}`;
const text = r => [`settings: ${r.ok ? 'ok' : 'refused'}`, ...(r.sha256 ? [`sha256: ${r.sha256}`] : []), ...(r.ok ? [] : [`code: ${r.code}`]), ...r.problems.map(lineOf)].join('\n') + '\n';

module.exports = { checkSettings, problems, text };
