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
  'MMP_SECRETS_FILE', 'MMP_LOG_DIR', 'MMP_RUN_DIR', 'MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_TLS_CHECK_MS', 'MMP_MIGRATE_LOCK_MS'];
const SETTING = new Set(SETTINGS);
// never in the file: secrets, and what one run of a tool is given
const SECRET = n => /^MMP_(DB_PASSWORD|TLS_PFX_PASSWORD|ADMIN_PASSWORD|MIGRATE_PASSWORD|DBA_PASSWORD)$/.test(n) || /^MMP_SRC_/.test(n);
const MAX_BYTES = 64 * 1024;

const refuse = (code, reason, line) => Object.assign(new Error(code), { code, reason, ...(line ? { line } : {}) });

// text -> { values: { NAME: value }, names: [names with a value] }; throws { code: 'env_file_invalid' | 'env_file_secret', reason, line }
function parse(buf) {
  if (buf.length > MAX_BYTES) throw refuse('env_file_invalid', 'too_large');
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) throw refuse('env_file_invalid', 'encoding');   // UTF-16: save it as UTF-8
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw refuse('env_file_invalid', 'encoding'); }
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw refuse('env_file_invalid', 'encoding');
  const values = {};
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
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
    if (value) values[name] = value;
  });
  return { values, names: Object.keys(values) };
}

// (The flag is --settings, not --env-file: Node itself reads a flag of that name wherever it stands on the command line.)
// Which file, if any: --settings <path> | MMP_SETTINGS_FILE | (Windows, single executable) %ProgramData%\MMP\config\mmp.env
// when it is there. --no-settings: none. -> { file, explicit } | null; throws env_file_missing for an empty --settings.
function locate({ argv = process.argv, env = process.env, sea = false, platform = process.platform, exists = fs.existsSync } = {}) {
  if (argv.includes('--no-settings')) return null;
  const i = argv.indexOf('--settings');
  if (i >= 0) {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw refuse('env_file_missing', 'no_path');
    return { file: path.resolve(v), explicit: true };
  }
  if (env.MMP_SETTINGS_FILE) return { file: path.resolve(env.MMP_SETTINGS_FILE), explicit: true };
  if (sea && platform === 'win32') {
    const std = path.join(env.ProgramData || 'C:\\ProgramData', 'MMP', 'config', 'mmp.env');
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
  // settings from the file only; everything else (the system's own variables, secrets, per-run names) as it was
  const out = {}; const shadowed = [];
  for (const [k, v] of Object.entries(env)) {
    if (SETTING.has(k.toUpperCase())) { if (v != null && v !== '') shadowed.push(k.toUpperCase()); continue; }
    out[k] = v;
  }
  Object.assign(out, parsed.values);
  return { env: out, info: { source: 'env_file', file: at.file, names: parsed.names.length, shadowed: [...new Set(shadowed)].sort() } };
}

module.exports = { SETTINGS, parse, locate, load, isSecretName: SECRET };
