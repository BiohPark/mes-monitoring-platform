'use strict';
// Shared test setup: a fresh database per test file in the local dev MSSQL container (synthetic data only),
// the API + engine in-process, and a logged-in client. DB tests skip when MMP_SA_PASSWORD is not set.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { dbConfig, connect, migrate, sql } = require('../src/server/db');
const { createEngine } = require('../src/server/engine');
const { createApi } = require('../src/server/api');
const { hashPassword } = require('../src/server/auth');
const { ensurePresets } = require('../src/server/presets');

const ADMIN_PW = 'test-admin-password-1';
const dbEnv = () => ({
  MMP_DB_SERVER: process.env.MMP_TEST_DB_HOST || '127.0.0.1', MMP_DB_PORT: process.env.MMP_TEST_DB_PORT || '14330',
  MMP_DB_USER: 'sa', MMP_DB_PASSWORD: process.env.MMP_SA_PASSWORD, MMP_DB_TRUST_CERT: '1',
});
const hasDb = () => !!process.env.MMP_SA_PASSWORD;
const skipNoDb = hasDb() ? false : 'MMP_SA_PASSWORD not set (dev MSSQL container needed)';

async function freshDb(name) {
  const cfg = dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' });
  const m = await connect(cfg, { retries: 1 });
  const db = `mmp_t_${name}`;
  await m.request().batch(`IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END; CREATE DATABASE [${db}]`);
  await m.close();
  const pool = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { retries: 1 });
  await migrate(pool, { dir: path.join(__dirname, '../db/migrations') });
  await pool.request().input('h', sql.NVarChar(256), await hashPassword(ADMIN_PW)).query("INSERT app_user (login, pw_hash, role) VALUES ('admin', @h, 'admin')");
  await ensurePresets(pool);
  return pool;
}

async function startApp(pool, { env = process.env, budgetMs = 4000, graceMs = 500, now, diag, api = {} } = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-log-'));
  const logLines = [];
  const log = o => logLines.push(JSON.stringify(o));
  const engine = createEngine({ pool, log, env, logDir, budgetMs, graceMs, now });
  await engine.startup();
  const { app, limiter, routes, reloadTls, tlsFacts } = createApi({ pool: api.pool || pool, engine, log, diag, ...api });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `${api.tls ? 'https' : 'http'}://127.0.0.1:${app.server.address().port}`;
  return { engine, app, limiter, routes, reloadTls, tlsFacts, base, logDir, logLines, close: async () => { await engine.stop(); await app.close(); } };
}

async function client(base, login = 'admin', password = ADMIN_PW) {
  let cookie = '';
  const raw = [];
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await r.text(); raw.push(text);
    const j = text ? JSON.parse(text) : null;
    if (!r.ok) throw Object.assign(new Error(`${method} ${p} -> ${r.status} ${text}`), { status: r.status, body: j });
    return j;
  };
  await call('POST', '/api/v1/login', { login, password });
  return { call, raw, get cookieHeader() { return cookie; }, get: p => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b) };
}

const catIds = async c => Object.fromEntries((await c.get('/api/v1/admin/categories')).map(x => [x.code, x.id]));
const stateOf = async (pool, signalId) => (await pool.request().input('s', sql.Int, signalId).query('SELECT * FROM signal_state WHERE signal_id = @s')).recordset[0];
const transitionsOf = async (pool, signalId) => (await pool.request().input('s', sql.Int, signalId).query('SELECT from_state, to_state, gray_kind, quality, reason_code, value FROM state_transition WHERE signal_id = @s ORDER BY id')).recordset;
// Read-only login for SQL sources. Each test file creates (or resets) its own login mmp_t_rd_<name> with a fresh random
// password, so nothing depends on logins already in the container and parallel files do not reset each other. Returns an env with the collector variables (MMP_SRC_ prefix).
let readerPw = null; let READER_LOGIN = null;
async function ensureReader(name = 'reader') {
  if (!readerPw) {
    READER_LOGIN = `mmp_t_rd_${String(name).replace(/[^a-z0-9_]/gi, '')}`;
    readerPw = 'Rd-' + require('node:crypto').randomBytes(18).toString('base64url') + '9a';
    const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
    await m.request().input('p', sql.NVarChar(128), readerPw).batch(`
      DECLARE @s nvarchar(max) = CASE WHEN SUSER_ID('${READER_LOGIN}') IS NULL
        THEN N'CREATE LOGIN ${READER_LOGIN} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF'
        ELSE N'ALTER LOGIN ${READER_LOGIN} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF; ALTER LOGIN ${READER_LOGIN} ENABLE' END;
      EXEC (@s);
      GRANT VIEW SERVER STATE TO ${READER_LOGIN}; GRANT VIEW ANY DEFINITION TO ${READER_LOGIN};`);
    await m.close();
  }
  return { ...process.env, MMP_SRC_READER_USER: READER_LOGIN, MMP_SRC_READER_PASSWORD: readerPw };
}
const readerPassword = () => readerPw;

// TCP proxy in front of the dev DB: down() simulates "the DB is off", up() brings it back on the same port, hole() keeps
// the port open but answers nothing (a dead route: connections and requests hang until their own timeouts).
function dbProxy(targetPort = Number(process.env.MMP_TEST_DB_PORT || 14330)) {
  const net = require('node:net');
  const socks = new Set(); let server = null; let port = 0;
  const stop = () => new Promise(r => { for (const s of socks) s.destroy(); socks.clear(); if (!server) return r(); const sv = server; server = null; sv.close(() => r()); });
  // (a port of our own range: one the system lends could be taken by any outgoing connection while the proxy is down)
  const listen = onConn => stop().then(async () => { port = port || await freePort(); }).then(() => new Promise(r => {
    server = net.createServer(onConn);
    server.listen(port, '127.0.0.1', () => { port = server.address().port; r(port); });
  }));
  const pipe = c => {
    const u = net.connect(targetPort, '127.0.0.1');
    socks.add(c); socks.add(u);
    c.pipe(u); u.pipe(c);
    const end = () => { c.destroy(); u.destroy(); socks.delete(c); socks.delete(u); };
    c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
  };
  const swallow = c => { socks.add(c); c.on('error', () => {}); c.on('close', () => socks.delete(c)); c.resume(); };
  return { up: () => listen(pipe), hole: () => listen(swallow), get port() { return port; }, down: stop };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A runtime login for database `db` that is only a member of mmp_runtime (S-25), as docs/operations.md sets it up.
// One per test file (mmp_t_rt_<name>), fresh random password. Returns { login, password, env, pool() }.
async function runtimeLogin(name, db) {
  const login = `mmp_t_rt_${String(name).replace(/[^a-z0-9_]/gi, '')}`;
  const password = 'Rt-' + require('node:crypto').randomBytes(18).toString('base64url') + '9a';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().input('p', sql.NVarChar(128), password).batch(`
    DECLARE @s nvarchar(max) = CASE WHEN SUSER_ID('${login}') IS NULL
      THEN N'CREATE LOGIN ${login} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF'
      ELSE N'ALTER LOGIN ${login} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF; ALTER LOGIN ${login} ENABLE' END;
    EXEC (@s);`);
  await m.close();
  const d = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { retries: 1 });
  await d.request().batch(`IF DATABASE_PRINCIPAL_ID('${login}') IS NULL CREATE USER ${login} FOR LOGIN ${login}; ALTER ROLE mmp_runtime ADD MEMBER ${login};`);
  await d.close();
  const env = { ...dbEnv(), MMP_DB_NAME: db, MMP_DB_USER: login, MMP_DB_PASSWORD: password };
  return { login, password, env, pool: () => connect(dbConfig(env), { retries: 1 }) };
}

// Run the built server (dist/server.cjs) as a child: JSON log events are collected; wait(event) resolves on the first
// matching event, exited resolves with the exit code. MMP_LOG_DIR / MMP_RUN_DIR go to a fresh temp folder.
function spawnMmp(env, args = []) {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-run-'));
  const child = spawn(process.execPath, [path.join(__dirname, '../dist/server.cjs'), ...args],
    { env: { MMP_LOG_DIR: path.join(dir, 'logs'), MMP_RUN_DIR: path.join(dir, 'run'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const events = []; const waiters = [];
  let buf = '';
  child.stdout.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let o = null; try { o = JSON.parse(line); } catch { continue; }
      events.push(o);
      for (const w of waiters.splice(0)) if (!w(o)) waiters.push(w);
    }
  });
  child.stderr.on('data', () => {});
  const exited = new Promise(r => child.once('exit', code => r(code)));
  const wait = (event, ms = 30000) => new Promise((res, rej) => {
    const hit = events.find(e => e.event === event); if (hit) return res(hit);
    const t = setTimeout(() => rej(new Error(`timeout waiting for ${event}; saw ${events.map(e => e.event).join(',')}`)), ms);
    waiters.push(o => { if (o.event !== event) return false; clearTimeout(t); res(o); return true; });
    exited.then(code => { clearTimeout(t); rej(new Error(`exited ${code} before ${event}; saw ${events.map(e => e.event).join(',')}`)); });
  });
  const kill = async () => { if (child.exitCode == null && child.signalCode == null) { child.kill('SIGKILL'); await exited; } };
  return { child, events, wait, exited, kill, dir, runDir: path.join(dir, 'run') };
}

// a port for a test that must name one beforehand: free now, and below the range the systems hand out to outgoing
// connections (Linux from 32768, macOS and Windows from 49152) - a neighbour's connection cannot take it in between
async function freePort() {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const free = await new Promise(r => { const s = net.createServer().once('error', () => r(false)).listen(port, '127.0.0.1', () => s.close(() => r(true))); });
    if (free) return port;
  }
}

// one purge with other limits than the stored ones: it reads them from the database itself, in every step
async function purgeWith(pool, over, ...rest) {
  const put = (k, v) => pool.request().input('k', sql.NVarChar(64), k).input('v', sql.NVarChar(400), v).query('UPDATE setting SET value = @v OUTPUT deleted.value AS was WHERE [key] = @k');
  const was = []; for (const [k, v] of Object.entries(over)) was.push([k, (await put(k, v)).recordset[0].was]);
  try { return await require('../src/server/retention').purge(pool, ...rest); } finally { for (const [k, v] of was) await put(k, v); }
}

module.exports = { purgeWith, freePort, runtimeLogin, spawnMmp, ensureReader, readerPassword, dbProxy, hasDb, skipNoDb, freshDb, startApp, client, catIds, stateOf, transitionsOf, sleep, dbEnv, ADMIN_PW, sql };
