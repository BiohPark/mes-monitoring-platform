'use strict';
// B6 Windows end-to-end (CI only): what the DBA does around an installation, done with the SA login of the runner's own
// SQL Server Express — never by the product scripts. Passwords come from the environment (masked in the log).
//   node win-e2e.js provision         database + schema owner (db_owner) + runtime login/user + a reader login (S-10)
//   node win-e2e.js grant-runtime     block 2: the runtime user into mmp_runtime (after the first migrate)
//   node win-e2e.js seed <tag>        a row the restore must bring back (a setting written as SA)
//   node win-e2e.js expect-seed <tag> <present|absent>
//   node win-e2e.js schema <shipped|shipped+1>   schema_version max must be the last migration of this tree (+1: build B's own)
//   node win-e2e.js dba-restore <upgrade.json>   the DBA restore rollback.ps1 prints, with the recorded backup file
//   node win-e2e.js reader-cannot-write          S-10: the collectors' reader login is refused a write
//   node win-e2e.js alert-open <port> <signal name>   wait for an active alert of that signal; prints its id (trial kit)
//   node win-e2e.js alert-resolved <port> <id>        wait until that alert is resolved as recovered
//   node win-e2e.js capacity <port>  (admin password from MMP_E2E_ADMIN_PASSWORD)   the platform's capacity signal: measured on Express (not Gray) and green
const fs = require('node:fs');
const path = require('node:path');
const sql = require(path.join(__dirname, '../../node_modules/mssql'));

const DB = process.env.MMP_E2E_DB || 'mmp';
const cfg = (database = 'master', user = 'sa', password = process.env.MMP_E2E_SA_PASSWORD) => ({
  server: '127.0.0.1', port: Number(process.env.MMP_E2E_PORT || 1433), database, user, password,
  options: { encrypt: true, trustServerCertificate: true }, connectionTimeout: 15000, requestTimeout: 120000,
});
const fail = m => { console.error(`win-e2e: ${m}`); process.exit(1); };
// a signed-in administrator's API client for a local MMP (password from the environment)
async function signedIn(port) {
  const base = `http://127.0.0.1:${port}`; let cookie = '';
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; if (!r.ok) fail(`${method} ${p} -> ${r.status}`); return r.json(); };
  await call('POST', '/api/v1/login', { login: 'admin', password: process.env.MMP_E2E_ADMIN_PASSWORD });
  return { call };
}
async function withPool(c, fn) { const p = await new sql.ConnectionPool(c).connect(); try { return await fn(p); } finally { await p.close(); } }
// CREATE/ALTER LOGIN takes no parameters for the password: build the statement on the server with QUOTENAME
// (one variable per login: the three statements go in one batch)
const login = (name, pwVar) => `DECLARE @s_${name} nvarchar(max) = CASE WHEN SUSER_ID('${name}') IS NULL
  THEN N'CREATE LOGIN ${name} WITH PASSWORD = ' + QUOTENAME(${pwVar}, '''') + N', CHECK_POLICY = OFF'
  ELSE N'ALTER LOGIN ${name} WITH PASSWORD = ' + QUOTENAME(${pwVar}, '''') + N', CHECK_POLICY = OFF' END; EXEC (@s_${name});`;

const cmds = {
  async provision() {
    await withPool(cfg(), p => p.request()
      .input('ps', sql.NVarChar(128), process.env.MMP_E2E_SCHEMA_PASSWORD).input('pr', sql.NVarChar(128), process.env.MMP_E2E_RUNTIME_PASSWORD).input('pd', sql.NVarChar(128), process.env.MMP_E2E_READER_PASSWORD)
      .batch(`IF DB_ID('${DB}') IS NULL CREATE DATABASE [${DB}]; ${login('mmp_schema', '@ps')} ${login('mmp_app', '@pr')} ${login('mmp_reader', '@pd')}`));
    await withPool(cfg(DB), p => p.request().batch(`
      IF DATABASE_PRINCIPAL_ID('mmp_schema') IS NULL CREATE USER mmp_schema FOR LOGIN mmp_schema; ALTER ROLE db_owner ADD MEMBER mmp_schema;
      IF DATABASE_PRINCIPAL_ID('mmp_app') IS NULL CREATE USER mmp_app FOR LOGIN mmp_app;
      IF DATABASE_PRINCIPAL_ID('mmp_reader') IS NULL CREATE USER mmp_reader FOR LOGIN mmp_reader; ALTER ROLE db_datareader ADD MEMBER mmp_reader;`));
    await withPool(cfg(), p => p.request().batch('GRANT VIEW SERVER STATE TO mmp_reader'));
    console.log('provisioned');
  },
  async 'grant-runtime'() { await withPool(cfg(DB), p => p.request().batch('ALTER ROLE mmp_runtime ADD MEMBER mmp_app')); console.log('runtime user in mmp_runtime'); },
  async seed(tag) {
    await withPool(cfg(DB), p => p.request().input('k', sql.NVarChar(64), `ci_seed_${tag}`).query("INSERT setting ([key], value, updated_by) VALUES (@k, N'1', 'ci')"));
    console.log(`seeded ${tag}`);
  },
  async 'expect-seed'(tag, want) {
    const n = await withPool(cfg(DB), p => p.request().input('k', sql.NVarChar(64), `ci_seed_${tag}`).query('SELECT COUNT(*) AS n FROM setting WHERE [key] = @k')).then(r => r.recordset[0].n);
    if ((n === 1) !== (want === 'present')) fail(`seed ${tag}: ${n}, want ${want}`);
    console.log(`seed ${tag} ${want}`);
  },
  async schema(which) {
    const last = Math.max(...fs.readdirSync(path.join(__dirname, '../../db/migrations')).filter(f => /^\d{3}_.*\.sql$/.test(f)).map(f => Number(f.slice(0, 3))));
    if (!['shipped', 'shipped+1'].includes(which)) fail(`schema: ${which}?`);
    const n = last + (which === 'shipped' ? 0 : 1);
    const v = await withPool(cfg(DB), p => p.request().query('SELECT MAX(version) AS v FROM schema_version')).then(r => r.recordset[0].v);
    if (v !== n) fail(`schema_version ${v}, want ${n}`);
    console.log(`schema_version ${v}`);
  },
  async 'dba-restore'(record) {
    const rec = JSON.parse(fs.readFileSync(record, 'utf8').replace(/^﻿/, ''));
    if (!rec.backup || !rec.backup.file) fail('no backup in the upgrade record');
    await withPool(cfg(), async p => {
      const h = (await p.request().input('f', sql.NVarChar(4000), rec.backup.file).query('RESTORE HEADERONLY FROM DISK = @f')).recordset;
      if (h.length !== 1 || h[0].DatabaseName !== DB || !h[0].IsCopyOnly) fail(`unexpected backup header: ${h.length} sets`);
      await p.request().batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`);
      try { await p.request().input('f', sql.NVarChar(4000), rec.backup.file).query(`RESTORE DATABASE [${DB}] FROM DISK = @f WITH FILE = 1, REPLACE, CHECKSUM, RECOVERY`); }
      finally { await p.request().batch(`ALTER DATABASE [${DB}] SET MULTI_USER`); }
    });
    console.log('restored over the live database (DBA step)');
  },
  async 'reader-cannot-write'() {
    const c = cfg(DB, 'mmp_reader', process.env.MMP_E2E_READER_PASSWORD);
    const n = await withPool(c, p => p.request().query('SELECT COUNT(*) AS n FROM setting')).then(r => r.recordset[0].n);
    let refused = null;
    try { await withPool(c, p => p.request().query("INSERT setting ([key], value, updated_by) VALUES ('ci_reader_write', '1', 'ci')")); } catch (e) { refused = e.number; }
    if (refused !== 229) fail(`a write by the reader login: ${refused === null ? 'accepted' : `error ${refused}`}`);
    console.log(`reader reads (${n} settings) and is refused a write (229)`);
  },
  async capacity(port) {
    const pw = process.env.MMP_E2E_ADMIN_PASSWORD;
    const base = `http://127.0.0.1:${port}`;
    let cookie = '';
    const call = async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
      const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      if (!r.ok) fail(`${method} ${p} -> ${r.status}`);
      return r.json();
    };
    await call('POST', '/api/v1/login', { login: 'admin', password: pw });
    for (let i = 0; i < 30; i++) {
      const s = await call('GET', '/api/v1/summary');
      const c = s.platform && s.platform.capacity;
      if (c && c.pct != null) {
        // (a new database is a few MB of 10 GB: 0.0 % after rounding — measured, on Express, and green is the claim)
        if (c.state !== 'green' || !(c.pct >= 0 && c.pct < 5)) fail(`capacity ${c.state} ${c.pct}`);
        console.log(`capacity green ${c.pct} % of the Express limit`); return;
      }
      await new Promise(r => setTimeout(r, 2000));
    }
    fail('capacity never measured');
  },
  // the trial kit's alert: an active alert of that signal appears (its id is the last line printed) ...
  async 'alert-open'(port, signalName) {
    const c = await signedIn(port);
    for (let i = 0; i < 75; i++) {
      const rows = await c.call('GET', '/api/v1/alerts?status=active');
      const a = (Array.isArray(rows) ? rows : []).find(x => x.signal_name === signalName);
      if (a) { await c.call('POST', '/api/v1/logout', {}); console.log(String(a.id)); return; }
      await new Promise(r => setTimeout(r, 2000));
    }
    fail(`no active alert of "${signalName}"`);
  },
  // ... and that same alert is resolved because the signal recovered
  async 'alert-resolved'(port, id) {
    if (!/^\d+$/.test(String(id))) fail(`not an alert id: ${id}`);
    const c = await signedIn(port);
    let last = null;
    for (let i = 0; i < 75; i++) {
      last = await c.call('GET', `/api/v1/alerts/${id}`);
      if (last.status === 'resolved') { if (last.resolved_reason !== 'recovered') fail(`alert ${id} resolved as ${last.resolved_reason}`); await c.call('POST', '/api/v1/logout', {}); console.log(`alert ${id} resolved: recovered`); return; }
      await new Promise(r => setTimeout(r, 2000));
    }
    fail(`alert ${id} is still ${last && last.status}`);
  },
};
const [cmd, ...args] = process.argv.slice(2);
if (!cmds[cmd]) fail(`unknown command ${cmd}`);
cmds[cmd](...args).catch(e => fail(`${cmd}: ${e.number || e.code || ''} ${e.message}`));
