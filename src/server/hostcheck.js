'use strict';
// Site environment check (D2): what only the Windows server itself can say — can this account use DPAPI (where B5 keeps
// secrets), does a security product hold PowerShell in Constrained Language, is EMS running elevated, can ordinary users
// replace the executable, was it downloaded (mark of the web), which time zone the OS uses.
// The passive part reads files and the process only. The active part starts ONE Windows PowerShell (one -Command argument, no
// shell, fixed text, minimal environment) and is only run when asked: `ems --diagnose --probe-host` or the screen's
// 「환경 점검 실행」. Its output is read only from lines we print ourselves (EMS_<KEY>=<token>); anything else is ignored.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PROBE_MS = 20000;
const OUT_MAX = 64 * 1024;

// One `-Command` argument, statements joined by "; ", SINGLE quotes only: no double quote for Windows argument quoting
// to escape, no stdin (a `-Command -` script read from stdin stopped after its first line on the Windows CI runner and
// never finished). Allowed SIDs for "ordinary users can write": Everyone,
// Authenticated Users, BUILTIN\Users. Rights that let them replace the file or put one next to it: write/append data
// (add file/subfolder), delete, change permissions, take ownership.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "'EMS_LANG=' + $ExecutionContext.SessionState.LanguageMode",
  // elevation from the token's own SIDs (no name lookup: IsInRole stopped the run on the Windows CI runner):
  // SYSTEM S-1-5-18; elevated = the High (or System) mandatory level S-1-16-12288 / S-1-16-16384 in the token
  "try { $id = [Security.Principal.WindowsIdentity]::GetCurrent() } catch { $id = $null }",
  "try { 'EMS_SYSTEM=' + [int]($id.User.Value -eq 'S-1-5-18') } catch { 'EMS_SYSTEM=error' }",
  "try { $g = @($id.Groups | ForEach-Object { $_.Value }); 'EMS_ADMIN=' + [int](($g -contains 'S-1-16-12288') -or ($g -contains 'S-1-16-16384')) } catch { 'EMS_ADMIN=error' }",
  "try { 'EMS_SESSION=' + [Diagnostics.Process]::GetCurrentProcess().SessionId } catch { 'EMS_SESSION=error' }",
  // .NET calls only, no cmdlet from a module (Add-Type, New-Object, Get-Item, Split-Path): loading a module stopped the
  // run on the Windows CI runner. Core language and ForEach-Object need no module
  "try { [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); 'EMS_DPAPI_LOAD=ok' } catch { 'EMS_DPAPI_LOAD=fail' }",
  "foreach ($s in 'CurrentUser', 'LocalMachine') { try { $b = [byte[]]::new(16); [Security.Cryptography.RNGCryptoServiceProvider]::new().GetBytes($b); $e = [Security.Cryptography.ProtectedData]::Protect($b, $null, $s); $d = [Security.Cryptography.ProtectedData]::Unprotect($e, $null, $s); if ([Convert]::ToBase64String($d) -eq [Convert]::ToBase64String($b)) { 'EMS_DPAPI_' + $s + '=ok' } else { 'EMS_DPAPI_' + $s + '=mismatch' } } catch { $h = $_.Exception.HResult; if ($_.Exception.InnerException) { $h = $_.Exception.InnerException.HResult }; 'EMS_DPAPI_' + $s + '=fail_' + ('{0:X8}' -f $h) } }",
  "$users = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545')",
  "foreach ($k in 'EXE', 'DIR') { try { $t = $env:EMS_PROBE_EXE; if (-not $t) { 'EMS_ACL_' + $k + '=none'; continue }; $m = 0xD0006; $acl = $null; if ($k -eq 'DIR') { $t = [IO.Path]::GetDirectoryName($t); $m = 0xD0046; $acl = [IO.Directory]::GetAccessControl($t, 'Access') } else { $acl = [IO.File]::GetAccessControl($t, 'Access') }; $w = 0; foreach ($a in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) { if ($a.AccessControlType -ne 'Allow') { continue }; if ([int]$a.PropagationFlags -band 2) { continue }; $sid = $a.IdentityReference.Value; if (($users -contains $sid) -and ([int64]$a.FileSystemRights -band $m)) { $w = 1 } }; 'EMS_ACL_' + $k + '=' + $w } catch { 'EMS_ACL_' + $k + '=error' } }",
  "'EMS_DONE=1'",
  'exit 0',
// before each statement its number: a run that stops says where (EMS_STEP keeps the last one printed)
].map((st, i, all) => (i === 0 || i === all.length - 1 ? st : `'EMS_STEP=${i}'; ${st}`)).join('; ');

const TOKEN = /^EMS_([A-Za-z_]{1,32})=([A-Za-z0-9_]{0,40})\r?$/;
function parse(stdout) {
  const out = {};
  for (const line of String(stdout).split('\n')) { const m = TOKEN.exec(line); if (m) out[m[1].toUpperCase()] = m[2]; }
  return out;
}

// the PowerShell results in our own words (codes only)
function interpret(t, run) {
  const dpapi = k => (t[`DPAPI_${k}`] ? t[`DPAPI_${k}`].toLowerCase() : run.code === 'ok' ? 'not_run' : run.code);
  const lang = t.LANG || null;
  return {
    run: run.code, exit: run.exit, ms: run.ms, complete: t.DONE === '1', last_step: /^\d{1,2}$/.test(t.STEP || '') ? Number(t.STEP) : null,
    ps_language: lang,
    integrity: t.SYSTEM === '1' ? 'system' : t.ADMIN === '1' ? 'admin' : t.ADMIN === '0' ? 'standard' : 'unknown',
    session_id: /^\d{1,5}$/.test(t.SESSION || '') ? Number(t.SESSION) : null,
    dpapi_load: t.DPAPI_LOAD || null,
    dpapi_current_user: dpapi('CURRENTUSER'), dpapi_local_machine: dpapi('LOCALMACHINE'),
    users_can_write_exe: t.ACL_EXE === '1' ? true : t.ACL_EXE === '0' ? false : null,
    users_can_write_dir: t.ACL_DIR === '1' ? true : t.ACL_DIR === '0' ? false : null,
  };
}

// run the script; never throws. code: ok | timeout | spawn_failed | exit_nonzero | output_too_large | aborted
// script: the one -Command text (default: the site check); extraEnv: what that script reads from its environment;
// outMax: how much it may print
function runPowerShell({ env = process.env, exePath, spawnFn = spawn, timeoutMs = PROBE_MS, script = SCRIPT, extraEnv = {}, outMax = OUT_MAX, signal = null } = {}) {
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
  const ps = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // what PowerShell and DPAPI need, nothing of ours (no database password reaches the child)
  const keep = ['SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ComSpec', 'PATHEXT', 'USERNAME', 'USERDOMAIN'];
  const childEnv = {};
  for (const k of keep) if (env[k] != null) childEnv[k] = env[k];
  childEnv.Path = [path.win32.join(root, 'System32'), root, path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
  if (exePath) childEnv.EMS_PROBE_EXE = exePath;
  Object.assign(childEnv, extraEnv);
  const t0 = Date.now();
  return new Promise(resolve => {
    let child; const chunks = []; let size = 0; let done = false; let code = null;
    const text = () => Buffer.concat(chunks).toString('utf8');
    const finish = (c, exit = null) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: c, exit, ms: Date.now() - t0, stdout: text() }); };
    try {
      child = spawnFn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { return resolve({ code: 'spawn_failed', exit: null, ms: Date.now() - t0, stdout: '', error: e.code || e.name }); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish('timeout'); }, timeoutMs);
    // a stop while it runs: the child is ended, the run says so
    if (signal) { const stop = () => { try { child.kill(); } catch { /* gone */ } finish('aborted'); }; if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
    child.on('error', () => finish('spawn_failed'));
    child.stdout.on('data', b => { if (code) return; size += b.length; if (size > outMax) { code = 'output_too_large'; try { child.kill(); } catch { /* gone */ } return; } chunks.push(b); });
    child.on('close', exit => finish(code || (exit === 0 ? 'ok' : 'exit_nonzero'), exit));
  });
}

// mark of the web: the zone number only (the stream also holds the download address — never read past ZoneId)
function zoneOf(file, readFn = fs.readFileSync) {
  try { const m = /^ZoneId=(\d)\s*$/m.exec(readFn(`${file}:Zone.Identifier`, 'utf8')); return m ? Number(m[1]) : 'unknown'; } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unknown'; }
}
function sha256File(file) {
  return new Promise(resolve => {
    const h = crypto.createHash('sha256'); const s = fs.createReadStream(file);
    s.on('data', b => h.update(b)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', () => resolve(null));
  });
}

// passive facts (no child process). `sea`: running as the single executable (the hash is of ems.exe, not of node)
async function passive({ platform = process.platform, env = process.env, execPath = process.execPath, sea = false, readFn } = {}) {
  const sess = env.SESSIONNAME;
  const out = {
    platform: platform === 'win32' ? 'windows' : 'not_windows',
    os_tz: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return null; } })(),
    session: !sess ? 'none' : /^console$/i.test(sess) ? 'console' : /^rdp-/i.test(sess) ? 'remote' : 'other',
    exe_sha256: sea ? await sha256File(execPath) : null,
    motw_zone: platform === 'win32' && sea ? zoneOf(execPath, readFn) : null,
  };
  return out;
}

async function probeHost({ active = false, platform = process.platform, env = process.env, execPath = process.execPath, sea = false, spawnFn, readFn, timeoutMs } = {}) {
  const out = { checked_utc: new Date().toISOString(), active, ...(await passive({ platform, env, execPath, sea, readFn })) };
  if (active && platform === 'win32') {
    const run = await runPowerShell({ env, exePath: sea ? execPath : null, spawnFn, timeoutMs });
    out.ps = interpret(parse(run.stdout), run);
  }
  return out;
}

module.exports = { probeHost, runPowerShell, parse, interpret, zoneOf, SCRIPT, PROBE_MS };
