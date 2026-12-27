'use strict';
// I1: the command-line client of the configuration import (for a site without a browser session, and for agents).
//   mmp --config-preview <bundle.json> [--values <values.json>] [--update]
//   mmp --config-apply   <bundle.json> [--values <values.json>] --plan <fingerprint of the preview> [--update]
//   mmp --config-export  <new file>
//   common: --url <base> (default: this machine's MMP, from MMP_PORT / MMP_TLS_PFX / MMP_HOSTS)
//           --ca-file <pem> (the CA of the server's certificate, when Windows' own store is not what Node trusts)
//           --login <name> (default admin); the password is typed (not shown), or - for `admin` only - MMP_ADMIN_PASSWORD of this process
// It is a client of the running MMP's API: it signs in as an administrator, calls preview / apply / export and signs
// out. Nothing is read from or written to the database here, no log file is made.
// Exit 0: done (preview without errors, applied, exported) · 2: refused (errors in the bundle, the plan changed, not an
// administrator) · 3: MMP could not be reached or the sign-in failed · 1: wrong use.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const argOf = (argv, flag) => { const i = argv.indexOf(flag); if (i < 0) return null; const v = argv[i + 1]; return v && !v.startsWith('--') ? v : ''; };

function request(base, { method, path, body, cookie, ca, onCookie }) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, ca: ca || undefined, timeout: 60000, agent: false,   // (no kept-alive socket: the process ends when it is done)
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(cookie ? { cookie } : {}), ...(data ? { 'content-length': data.length } : {}) } }, res => {
      const chunks = [];
      // (a session cookie is known as soon as the headers are: a body cut short must not lose it — the caller signs out)
      if (onCookie && res.headers['set-cookie']) onCookie(res.headers['set-cookie']);
      res.on('data', c => chunks.push(c));
      res.on('aborted', () => reject(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })));
      res.on('error', reject);
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; } resolve({ status: res.statusCode, json, setCookie: res.headers['set-cookie'] || [] }); });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// one line from the terminal without showing it; from a pipe, the first line
function readSecret(prompt, { stdin = process.stdin, stderr = process.stderr } = {}) {
  return new Promise(resolve => {
    stderr.write(prompt);
    let buf = '';
    const tty = stdin.isTTY && typeof stdin.setRawMode === 'function';
    const done = () => { if (tty) stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdin.off('end', done); stderr.write('\n'); resolve(buf); };
    const onData = d => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\n' || ch === '\r' || ch === '\u0004') return done();
        if (ch === '\u0003') { if (tty) stdin.setRawMode(false); process.exit(1); }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1); else buf += ch;
      }
    };
    if (tty) stdin.setRawMode(true);
    stdin.resume(); stdin.on('data', onData);
    stdin.once('end', done);
  });
}

// the address must be http or https; plain http only to this machine itself (the password and the session go over it)
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;
function checkUrl(base, hasCa) {
  let u; try { u = new URL(base); } catch { return 'the address is not a URL'; }
  if (!/^https?:$/.test(u.protocol)) return 'the address must be http:// or https://';
  if (u.protocol === 'http:' && !LOOPBACK.test(u.hostname)) return 'plain http is for this machine only (127.0.0.1): use https:// for another address';
  if (u.protocol === 'http:' && hasCa) return '--ca-file is for https://';
  return null;
}

function baseUrl(argv, env) {
  const given = argOf(argv, '--url');
  if (given) return given;
  const port = Number(env.MMP_PORT || 8480);
  if (env.MMP_TLS_PFX) return `https://${(env.MMP_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean)[0] || 'localhost'}:${port}`;
  // plain HTTP: where MMP listens on this machine (MMP_HOST when it names one address; every-address binds answer on loopback)
  const h = (env.MMP_HOST || '').replace(/^\[(.*)\]$/, '$1');
  const host = !h || h === '0.0.0.0' || h === '::' || /^localhost$/i.test(h) ? '127.0.0.1' : h.includes(':') ? `[${h}]` : h;
  return `http://${host}:${port}`;
}

const readJson = (file, what, out) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { out(`cannot read ${what}: ${e.code === 'ENOENT' ? 'no such file' : e instanceof SyntaxError ? 'not JSON' : e.code || 'error'}`); return undefined; } };

function printPlan(r, out) {
  for (const p of r.plan || []) {
    const extra = p.fields && p.fields.length ? `  [${p.fields.join(', ')}]` : '';
    out(`${String(p.action).padEnd(12)} ${p.kind.padEnd(14)} ${p.key}${extra}${p.action === 'error' ? `  (${p.path})` : ''}`);   // (the key is as the bundle writes it: a placeholder stays one)
    for (const n of p.notes || []) out(`             ~ ${n}`);
    for (const e of p.errors || []) out(`             ! ${e.code}${e.detail ? `: ${e.detail}` : ''}`);
  }
  if (r.counts) out(`counts: ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  if (r.impact) out(`impact: ${r.impact.resets_signals} signal(s) start again as unknown · ${r.impact.switches_off_signals} switched off · ${r.impact.closes_alerts} open alert(s) close`);
}

// -> exit code. io: { out(line), err(line), password() } for tests
// what a directory account is told in words (the rest is a number: the screen says no more either)
const REFUSED = {
  directory_paused: 'sign-in refused: MMP has stopped asking the directory about this account for a while (docs/operations.md, "When an account is paused")',
  directory_password_expired: 'sign-in refused: the directory password has expired or must be changed, in Windows',
  directory_unavailable: 'sign-in refused: the directory cannot be asked (mmp.exe --check-directory)',
};

async function run(argv, env, io = {}) {
  const out = io.out || (l => process.stdout.write(l + '\n'));
  const err = io.err || (l => process.stderr.write(l + '\n'));
  const mode = ['--config-preview', '--config-apply', '--config-export'].find(f => argv.includes(f));
  for (const f of ['--values', '--ca-file', '--url', '--login', '--plan']) if (argv.includes(f) && !argOf(argv, f)) { err(`${f} needs a value`); return 1; }
  const file = argOf(argv, mode);
  if (!file) { err(`${mode} needs a file name`); return 1; }
  const plan = argOf(argv, '--plan');
  if (mode === '--config-apply' && !/^[0-9a-f]{64}$/.test(plan || '')) { err('--config-apply needs --plan <the fingerprint a preview printed>'); return 1; }
  let ca = null;
  const caFile = argOf(argv, '--ca-file');
  if (caFile) { try { ca = fs.readFileSync(caFile); } catch { err('cannot read --ca-file'); return 1; } }
  let body = null;
  if (mode !== '--config-export') {
    const bundle = readJson(file, 'the bundle', err); if (bundle === undefined) return 1;
    const vf = argOf(argv, '--values');
    const values = vf ? readJson(vf, 'the values file', err) : {}; if (values === undefined) return 1;
    body = { bundle, values, mode: argv.includes('--update') ? 'update' : 'create_only', ...(plan ? { plan } : {}) };
  } else if (fs.existsSync(file)) { err('the export file exists already: give a new name'); return 1; }
  const base = baseUrl(argv, env);
  const badUrl = checkUrl(base, !!ca);
  if (badUrl) { err(badUrl); return 1; }
  const login = argOf(argv, '--login') || 'admin';
  // MMP_ADMIN_PASSWORD is the password of `admin`: another account's is asked for (a directory account's belongs in no variable)
  const kept = login.toLowerCase() === 'admin' && env.MMP_ADMIN_PASSWORD;
  const password = kept || await (io.password || (() => readSecret(`password for ${login}: `)))();
  let cookie = null;
  const call = (method, path, b, onCookie) => request(base, { method, path, body: b, cookie, ca, onCookie });
  const keep = list => { cookie = list.map(c => c.split(';')[0]).join('; '); };
  try {
    const li = await call('POST', '/api/v1/login', { login, password, ...(kept ? { auth: 'local' } : {}) }, keep);
    if (li.status !== 200) { cookie = null; err(REFUSED[li.json && li.json.error] || (li.status === 429 ? 'sign-in refused: too many attempts, wait a minute' : `sign-in refused (${li.status})`)); return 3; }
    if (mode === '--config-export') {
      const r = await call('POST', '/api/v1/admin/config/export', {});
      if (r.status !== 200 || !r.json) { err(`export refused (${r.status})`); return r.status >= 500 ? 3 : 2; }
      try { fs.writeFileSync(file, JSON.stringify(r.json, null, 2) + '\n', { flag: 'wx' }); } catch (e) { err(`cannot write the export file (${e.code || 'error'})`); return 1; }
      out(`exported: ${['service_groups', 'targets', 'service_targets', 'sources', 'signals', 'boards'].map(k => `${(r.json[k] || []).length} ${k}`).join(', ')}`);
      out('this file names the site: keep it at the site');
      return 0;
    }
    const r = await call('POST', `/api/v1/admin/config/${mode === '--config-apply' ? 'apply' : 'preview'}`, body);
    if (!r.json) { err(`unexpected answer (${r.status})`); return r.status === 403 ? 2 : 3; }
    if (r.status === 422 && r.json.errors && !r.json.plan) { for (const e of r.json.errors) out(`! ${e.path}: ${e.code}${e.detail ? ` (${e.detail})` : ''}`); out('the bundle was refused before anything was looked at'); return 2; }
    if (r.status === 403) { err('not allowed: an administrator is needed'); return 2; }
    if (r.status >= 500) { err(r.status === 503 ? 'MMP is busy: try again' : `MMP answered ${r.status}`); return 3; }
    printPlan(r.json, out);
    if (r.status === 409) { out('the configuration or the bundle changed since that preview: preview again'); out(`fingerprint: ${r.json.fingerprint}`); return 2; }
    if (r.status !== 200) { out(r.status === 422 ? 'refused: the bundle has errors; nothing was written' : `refused (${r.status})`); return 2; }
    if (r.json.applied) { out('applied'); return 0; }
    out(`fingerprint: ${r.json.fingerprint}`);
    out(r.json.ok ? `nothing was written. To apply exactly this: --config-apply ${file} … --plan ${r.json.fingerprint}${body.mode === 'update' ? ' --update' : ''}` : 'the bundle has errors: nothing can be applied');
    return r.json.ok ? 0 : 2;
  } catch (e) {
    const code = e && e.code ? String(e.code) : 'error';
    err(/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code) ? `the server's certificate is not trusted here (${code}): give --ca-file <pem of its CA>` : `MMP could not be reached at ${new URL(base).protocol}//…:${new URL(base).port || ''} (${code}): is it running? --url <base> names another address`);
    return 3;
  } finally {
    if (cookie) { const lo = await call('POST', '/api/v1/logout', {}).catch(() => null); if (!lo || lo.status >= 400) err('could not sign out: the session ends by itself after 12 hours without use'); }
  }
}

module.exports = { run, baseUrl, checkUrl, readSecret };
