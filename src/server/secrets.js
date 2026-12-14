'use strict';
// Where secrets come from (A2). Everything that needs one reads it from the environment object main passes on; this
// module makes that object:
//   - the process environment (development; a site that keeps machine variables), and, when MMP_SECRETS_FILE is set,
//   - a DPAPI-protected file (scope LocalMachine: it opens on this machine only — a copy of the file or of a backup is
//     worth nothing elsewhere — and, on this machine, for whoever the file's ACL lets read it: the task's account,
//     Administrators, SYSTEM). The machine scope needs no loaded user profile and no interactive logon of the task's
//     account, so an administrator writes the file (ops/set-secret.ps1) and it opens at boot under any task logon type.
//     It holds UTF-8 JSON { "v": 1, "values": { "<NAME>": "<value>" } }.
// The file is opened once at start by one Windows PowerShell (as the site check does: one -Command, fixed text, .NET
// calls only, a minimal environment); the clear text comes back on its standard output and never touches disk. A file
// that is configured but cannot be opened is a start refusal — never a silent fall back to the environment.
// process.env is not written: a child process must not inherit a secret.
const fs = require('node:fs');
const { runPowerShell } = require('./hostcheck');

const ALLOWED = /^(MMP_DB_PASSWORD|MMP_TLS_PFX_PASSWORD|MMP_SRC_[A-Z0-9_]{1,64})$/;
const VALUE_MAX = 4096; const OUT_MAX = 1024 * 1024; const READ_MS = 20000;

// one -Command argument, single quotes only (see hostcheck.js for why). The path comes in through the environment.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "'MMP_LANG=' + $ExecutionContext.SessionState.LanguageMode",
  "try { [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a') } catch { 'MMP_ERR=load'; exit 0 }",
  "try { $b = [IO.File]::ReadAllBytes($env:MMP_SECRETS_PATH) } catch { 'MMP_ERR=file'; exit 0 }",
  "try { $d = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'LocalMachine') } catch { $h = $_.Exception.HResult; if ($_.Exception.InnerException) { $h = $_.Exception.InnerException.HResult }; 'MMP_ERR=dpapi_' + ('{0:X8}' -f $h); exit 0 }",
  // written by .NET itself, as one line whatever its length (not through PowerShell's output formatting)
  "[Console]::Out.WriteLine('MMP_SECRETS=' + [Convert]::ToBase64String($d))",
  "'MMP_DONE=1'",
  'exit 0',
].join('; ');

// The file's values over the environment, without copying the environment: on Windows process.env finds a variable
// whatever its case (a machine variable typed as mmp_db_server works) and a copy would lose that. Reads fall through
// to `env`; listing gives both; nothing is written to `env`.
function overlay(env, values) {
  const own = Object.assign(Object.create(null), values);
  return new Proxy(own, {
    get: (t, k) => (typeof k === 'string' && k in t ? t[k] : env[k]),
    has: (t, k) => k in t || k in env,
    ownKeys: t => [...new Set([...Reflect.ownKeys(t), ...Object.keys(env)])],
    getOwnPropertyDescriptor: (t, k) => (k in t || k in env ? { value: k in t ? t[k] : env[k], enumerable: true, configurable: true, writable: true } : undefined),
  });
}

const refuse = reason => Object.assign(new Error('secrets_unreadable'), { code: 'secrets_unreadable', reason });

// -> { env, info: { source: 'env' | 'dpapi', count, ignored, shadowed } }; throws { code: 'secrets_unreadable', reason }
// reason: not_windows | file_missing | ps_<run code> | ps_language | load | file | dpapi_<HRESULT> | format
// count: names taken from the file; ignored: names in it that are not a secret MMP reads; shadowed: names that are
// also machine variables (the file's value is used — remove the variable).
async function loadSecrets({ env = process.env, platform = process.platform, run = runPowerShell, stat = fs.statSync, signal = null } = {}) {
  const file = env.MMP_SECRETS_FILE;
  if (!file) return { env, info: { source: 'env', count: 0, ignored: 0, shadowed: [] } };
  if (platform !== 'win32') throw refuse('not_windows');
  // not there, or there and not to be looked at by this account (the folder's permissions): two different things to do
  try { stat(file); } catch (e) { throw refuse(e && e.code === 'ENOENT' ? 'file_missing' : 'file'); }
  const r = await run({ env, script: SCRIPT, extraEnv: { MMP_SECRETS_PATH: file }, outMax: OUT_MAX, timeoutMs: READ_MS, signal });
  const line = name => { const m = new RegExp(`^MMP_${name}=([A-Za-z0-9+/=_]*)\\r?$`, 'm').exec(String(r.stdout || '')); return m ? m[1] : null; };
  if (r.code !== 'ok') throw refuse(`ps_${r.code}`);
  // a restricted language mode explains whatever went wrong after it
  if (line('LANG') && line('LANG') !== 'FullLanguage') throw refuse('ps_language');
  const err = line('ERR');
  if (err) throw refuse(/^(load|file|dpapi_[0-9A-F]{8})$/.test(err) ? err : 'format');
  const b64 = line('SECRETS');
  if (b64 == null || line('DONE') !== '1') throw refuse('format');
  let values;
  try {
    const doc = JSON.parse(Buffer.from(b64, 'base64').toString('utf8').replace(/^﻿/, ''));
    if (!doc || doc.v !== 1 || !doc.values || typeof doc.values !== 'object' || Array.isArray(doc.values)) throw new Error('shape');
    values = doc.values;
  } catch { throw refuse('format'); }
  const taken = {}; const shadowed = []; let count = 0; let ignored = 0;
  for (const [k, v] of Object.entries(values)) {
    if (!ALLOWED.test(k) || typeof v !== 'string' || !v.length || v.length > VALUE_MAX) { ignored++; continue; }
    if (env[k] != null && env[k] !== '') shadowed.push(k);
    taken[k] = v; count++;
  }
  // names: what came from the file (every value of it is a secret: --diagnose --out refuses to write any of them)
  return { env: overlay(env, taken), info: { source: 'dpapi', count, ignored, shadowed, names: Object.keys(taken) } };
}

module.exports = { loadSecrets, SCRIPT, ALLOWED };
