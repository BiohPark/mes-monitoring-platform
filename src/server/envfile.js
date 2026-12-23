'use strict';
// C1: an installation's settings in one file (mmp.env) instead of machine environment variables.
//
//   NAME=value            one per line; the value is the rest of the line, trimmed; an empty value means "not set"
//   # a comment           (# first on its line); blank lines are skipped
//
// Strict UTF-8 (an optional byte-order mark), CRLF or LF, at most 64 KiB. Only the setting names below are accepted;
// a secret never goes into this file (the DPAPI secrets file holds those). A refusal says the line and a reason code,
// never a name or a value: the file's content is the site's.
//
// When a file is loaded it is the whole truth for settings: the same names in the process environment are ignored
// (and counted as shadowed) and a setting the file does not have is not set. Secrets and per-run names still come from
// the environment (and the secrets file, laid over later by secrets.js).
const fs = require('node:fs');
const path = require('node:path');

// what an installation is configured with (docs/operations.md, "Settings and secrets")
const SETTINGS = ['MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_NAME', 'MMP_DB_USER', 'MMP_DB_TRUST_CERT', 'MMP_DB_CA_FILE',
  'MMP_PORT', 'MMP_HOST', 'MMP_HOSTS', 'MMP_TLS_PFX', 'MMP_PLAIN_HTTP', 'MMP_PROXY', 'MMP_HSTS', 'MMP_COOKIE_SECURE',
  'MMP_LDAP_URL', 'MMP_LDAP_DOMAIN', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_MAX_FAILURES', 'MMP_LDAP_FAILURE_MINUTES',
  'MMP_SECRETS_FILE', 'MMP_LOG_DIR', 'MMP_RUN_DIR', 'MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_TLS_CHECK_MS', 'MMP_MIGRATE_LOCK_MS'];
const SETTING = new Set(SETTINGS);
// never in the file: secrets, and what one run of a tool is given
const SECRET = n => /^MMP_(DB_PASSWORD|TLS_PFX_PASSWORD|ADMIN_PASSWORD|MIGRATE_PASSWORD|DBA_PASSWORD)$/.test(n) || /^MMP_SRC_/.test(n);
const MAX_BYTES = 64 * 1024;

const refuse = (code, reason, line) => Object.assign(new Error(code), { code, reason, ...(line ? { line } : {}) });

// text -> { values: { NAME: value }, names: [names with a value], lines: { NAME: line } }; throws { code: 'env_file_invalid' | 'env_file_secret', reason, line }
function parse(buf) {
  if (buf.length > MAX_BYTES) throw refuse('env_file_invalid', 'too_large');
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) throw refuse('env_file_invalid', 'encoding');   // UTF-16: save it as UTF-8
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw refuse('env_file_invalid', 'encoding'); }
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw refuse('env_file_invalid', 'encoding');
  const values = {};
  const lines = {};
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    // a control character inside a line (a lone CR of an old Mac file, a NEL): the scripts' reader would end the line there
    if (/[\x00-\x08\x0a-\x1f\x7f\x85\u2028\u2029]/.test(line)) throw refuse('env_file_invalid', 'encoding', i + 1);
    if (!line || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    if (eq < 1) throw refuse('env_file_invalid', 'not_name_value', i + 1);
    const name = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw refuse('env_file_invalid', 'not_name_value', i + 1);
    if (SECRET(name)) throw refuse('env_file_secret', 'secret_name', i + 1);
    if (!SETTING.has(name)) throw refuse('env_file_invalid', 'unknown_name', i + 1);
    if (seen.has(name)) throw refuse('env_file_invalid', 'repeated_name', i + 1);
    seen.add(name);
    // (a quoted value is somebody's habit from another tool: here the quotes would be part of the value)
    if (/^(".*"|'.*')$/.test(value)) throw refuse('env_file_invalid', 'quoted_value', i + 1);
    lines[name] = i + 1;
    if (value) values[name] = value;
  });
  return { values, names: Object.keys(values), lines };
}

// (The flag is --settings, not --env-file: Node itself reads a flag of that name wherever it stands on the command line.)
// Which file, if any: --settings <path> | MMP_SETTINGS_FILE | (Windows, single executable) %ProgramData%\MMP\config\mmp.env
// when it is there. --no-settings: none. -> { file, explicit } | null; throws env_file_missing for an empty --settings.
const present = f => { try { fs.statSync(f); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; } };
function locate({ argv = process.argv, env = process.env, sea = false, platform = process.platform, exists = present } = {}) {
  if (argv.includes('--no-settings')) return null;
  const i = argv.indexOf('--settings');
  if (i >= 0) {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw refuse('env_file_missing', 'no_path');
    return { file: path.resolve(v), explicit: true };
  }
  if (env.MMP_SETTINGS_FILE) return { file: path.resolve(env.MMP_SETTINGS_FILE), explicit: true };
  if (sea && platform === 'win32') {
    const std = path.win32.join(env.ProgramData || 'C:\\ProgramData', 'MMP', 'config', 'mmp.env');
    // there, or there and not readable by this account (then reading it fails and says so - never a silent fallback)
    if (exists(std)) return { file: std, explicit: false };
  }
  return null;
}

// The environment everything reads from. No file: the process environment as it is.
// -> { env, info: { source: 'environment' | 'env_file', file, names, shadowed: [names] } }
function load({ argv, env = process.env, sea = false, platform, exists } = {}) {
  const at = locate({ argv, env, sea, platform, exists });
  if (!at) return { env, info: { source: 'environment', file: null, names: 0, shadowed: [] } };
  let buf;
  try { buf = fs.readFileSync(at.file); } catch (e) {
    throw Object.assign(refuse(e.code === 'ENOENT' ? 'env_file_missing' : 'env_file_unreadable', e.code === 'ENOENT' ? 'no_file' : 'cannot_read'), { file: at.file });
  }
  let parsed;
  try { parsed = parse(buf); } catch (e) { throw Object.assign(e, { file: at.file }); }
  // Settings from the file only; everything else (the system's own variables, secrets, per-run names) as it was.
  // A view over the environment, not a copy: on Windows process.env finds a variable whatever its case, and a copy
  // into a plain object would lose that for PATH, SystemRoot, a secret set in lower case ...
  const isSetting = k => typeof k === 'string' && SETTING.has(k.toUpperCase());
  const shadowed = [...new Set(Object.keys(env).filter(k => isSetting(k) && env[k] != null && env[k] !== '').map(k => k.toUpperCase()))].sort();
  const values = Object.assign(Object.create(null), parsed.values);
  const view = new Proxy(values, {
    get: (t, k) => (isSetting(k) ? t[k.toUpperCase()] : env[k]),
    has: (t, k) => (isSetting(k) ? k.toUpperCase() in t : k in env),
    ownKeys: t => [...new Set([...Object.keys(env).filter(k => !isSetting(k)), ...Reflect.ownKeys(t)])],
    getOwnPropertyDescriptor: (t, k) => { const v = isSetting(k) ? t[k.toUpperCase()] : env[k]; return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: true }; },
  });
  return { env: view, info: { source: 'env_file', file: at.file, names: parsed.names.length, shadowed } };
}

module.exports = { MAX_BYTES, SETTINGS, parse, locate, load, isSecretName: SECRET };
