'use strict';
// B6 (S-19): copy-only backup with the schema owner's login, restore check into a throwaway copy, the CLI modes, and the
// diagnostics file (--diagnose --out) that keeps the site's values out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { skipNoDb, freshDb, dbEnv, spawnMmp, sql } = require('./helpers');
const { dbConfig, connect, migrationFiles } = require('../src/server/db');
const { backup, restoreCheck, compareHistory, joinServer } = require('../src/server/backup');
const { ensureBuilt } = require('./browser');

const LAST = Number(migrationFiles().at(-1).name.slice(0, 3));   // the newest migration of this tree

test('B6 compareHistory and joinServer (no database)', () => {
  const files = migrationFiles(path.join(__dirname, '../db/migrations'));
  const h = f => crypto.createHash('sha256').update(f.text).digest('hex');
  const all = files.map(f => ({ version: Number(f.name.slice(0, 3)), script_hash: h(f) }));
  assert.strictEqual(compareHistory(all, files), 'match');
  const more = [...files, { name: '900_next.sql', text: 'SELECT 1' }];
  assert.strictEqual(compareHistory(all, more), 'prefix', 'an older release of this one');
  assert.strictEqual(compareHistory([{ version: 1, script_hash: '0'.repeat(64) }], files), 'foreign', 'a rewritten 001');
  assert.strictEqual(compareHistory([...all, { version: 9, script_hash: 'x' }], files), 'foreign', 'a version this executable does not know');
  assert.strictEqual(compareHistory([{ version: 2, script_hash: h(more[1]) }], more), 'foreign', 'not a prefix');
  assert.strictEqual(joinServer('/var/opt/mssql/data/', 'a.bak'), '/var/opt/mssql/data/a.bak');
  assert.strictEqual(joinServer('C:\\Program Files\\SQL\\Backup', 'a.bak'), 'C:\\Program Files\\SQL\\Backup\\a.bak');
});

// a schema owner as docs/operations.md sets it up: db_owner of the database and nothing on the server
async function ownerLogin(db) {
  const login = 'mmp_t_own_bk';
  const password = 'Ow-' + crypto.randomBytes(18).toString('base64url') + '9a';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().input('p', sql.NVarChar(128), password).batch(`
    DECLARE @s nvarchar(max) = CASE WHEN SUSER_ID('${login}') IS NULL
      THEN N'CREATE LOGIN ${login} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF'
      ELSE N'ALTER LOGIN ${login} WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF' END;
    EXEC (@s);`);
  await m.close();
  const d = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { retries: 1 });
  await d.request().batch(`IF DATABASE_PRINCIPAL_ID('${login}') IS NULL CREATE USER ${login} FOR LOGIN ${login}; ALTER ROLE db_owner ADD MEMBER ${login};`);
  await d.close();
  return { ...dbEnv(), MMP_DB_NAME: db, MMP_DB_USER: login, MMP_DB_PASSWORD: password };
}

const copies = async m => (await m.request().query("SELECT name FROM sys.databases WHERE name LIKE 'mmp[_]t[_]bk[_]rc[_]%'")).recordset.map(r => r.name);

test('B6 backup and restore check', { skip: skipNoDb, timeout: 240000 }, async () => {
  ensureBuilt();
  const pool = await freshDb('bk');
  const db = 'mmp_t_bk';
  const master = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  try {
    await pool.request().query("INSERT audit_log (actor, action, entity, entity_id) VALUES ('t', 'create', 'probe', 'b6')");
    const ownerEnv = await ownerLogin(db);
    const counts = async () => (await pool.request().query('SELECT (SELECT COUNT(*) FROM audit_log) AS audit, (SELECT MAX(version) FROM schema_version) AS v, (SELECT COUNT(*) FROM app_user) AS users')).recordset[0];
    const before = await counts();

    // 1. a backup by the schema owner (db_owner, no server role): a new file each time, never over another
    const b1 = await backup(dbConfig(ownerEnv));
    const b2 = await backup(dbConfig(ownerEnv));
    assert.notStrictEqual(b1.file, b2.file, 'a fresh file name every time');
    assert.match(b1.file, /mmp_t_bk_\d{8}T\d{6}Z_[0-9a-f]{6}\.bak$/);
    assert.strictEqual(b1.database, db);
    assert.strictEqual(b1.schema_version, LAST);
    assert.ok(b1.pages > 0, `pages from the server's message: ${b1.pages}`);
    assert.strictEqual(b1.sha256, 'not_local', 'the file is on the SQL Server machine (a container here)');
    assert.ok(Number(b1.backup_set_id) > 0, `msdb history is readable by default: ${b1.backup_set_id}`);
    assert.strictEqual(b1.position, 1, 'the only set in its file');
    const hist = (await master.request().input('f', sql.NVarChar(4000), b1.file).query(`SELECT b.is_copy_only, b.has_backup_checksums FROM msdb.dbo.backupset b
      JOIN msdb.dbo.backupmediafamily m ON m.media_set_id = b.media_set_id WHERE m.physical_device_name = @f`)).recordset;
    assert.deepStrictEqual(hist.map(r => [r.is_copy_only, r.has_backup_checksums]), [[true, true]], 'copy-only (the site\'s backup chain is not touched), with checksums');

    // 2. refused while a migrate run holds the schema lock (exclusive); nothing written
    const holder = await connect({ ...dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), pool: { max: 1, min: 1 } }, { retries: 1 });
    await holder.request().query("EXEC sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = 0");
    await assert.rejects(backup(dbConfig(ownerEnv), { lockMs: 300 }), e => e.code === 'backup_locked');
    await holder.close();
    // the owner cannot restore-check (needs CREATE DATABASE): the documented split of logins holds
    await assert.rejects(restoreCheck(dbConfig(ownerEnv), { file: b1.file, files: migrationFiles() }), e => e.code === 'restore_not_permitted');

    // 3. restore check with a login that may create databases: verified, restored under a new name, read, dropped
    const r = await restoreCheck(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { file: b1.file, files: migrationFiles() });
    assert.strictEqual(r.verify, 'ok');
    assert.strictEqual(r.database_in_backup, db);
    assert.match(r.copy, /^mmp_t_bk_rc_\d{8}T\d{6}Z_[0-9a-f]{6}$/);
    assert.strictEqual(r.schema, 'match');
    assert.strictEqual(r.schema_version, LAST);
    assert.strictEqual(r.admins, 1);
    assert.strictEqual(Number(r.rows.audit_log), before.audit, 'the copy holds what the backup held');
    assert.strictEqual(r.dropped, 'yes');
    assert.strictEqual(r.space, 'ok', 'free space read on the data folder\'s volume');
    assert.deepStrictEqual(await copies(master), [], 'no copy left behind');
    // the live database is untouched: same rows, same schema, still online and multi-user
    assert.deepStrictEqual(await counts(), before);
    const st = (await master.request().input('d', sql.NVarChar(128), db).query("SELECT state_desc, user_access_desc FROM sys.databases WHERE name = @d")).recordset[0];
    assert.deepStrictEqual([st.state_desc, st.user_access_desc], ['ONLINE', 'MULTI_USER']);

    // 3b. a copy name that is already taken (forced here) is refused and that database is left alone, never dropped
    {
      const fixed = Buffer.from('abcdef', 'hex');
      const rb = crypto.randomBytes; crypto.randomBytes = n => (n === 3 ? fixed : rb(n));
      const RealDate = Date; const at = new RealDate('2030-01-02T03:04:05.000Z');
      global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(at.getTime()); } static now() { return at.getTime(); } };
      const name = 'mmp_t_bk_rc_20300102T030405Z_abcdef';
      await master.request().batch(`IF DB_ID('${name}') IS NULL CREATE DATABASE [${name}]`);
      try {
        await assert.rejects(restoreCheck(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { file: b1.file, files: migrationFiles() }), e => e.code === 'restore_name_taken');
      } finally { crypto.randomBytes = rb; global.Date = RealDate; }
      assert.strictEqual((await master.request().query(`SELECT DB_ID('${name}') AS id`)).recordset[0].id != null, true, 'the database that was there is still there');
      await master.request().batch(`DROP DATABASE [${name}]`);
    }
    // 4. a file that is not a backup: refused before any copy is made
    await assert.rejects(restoreCheck(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { file: b1.file.replace(/\.bak$/, '.none'), files: migrationFiles() }), e => e.code === 'backup_unusable');
    assert.deepStrictEqual(await copies(master), []);

    // 5. a history this executable does not know: 'foreign', and the copy is still dropped
    await pool.request().query("INSERT schema_version (version, script_hash) VALUES (900, REPLICATE('0', 64))");
    const b3 = await backup(dbConfig(ownerEnv));
    await pool.request().query('DELETE schema_version WHERE version = 900');
    const r3 = await restoreCheck(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { file: b3.file, files: migrationFiles() });
    assert.strictEqual(r3.schema, 'foreign');
    assert.strictEqual(r3.dropped, 'yes');

    // 6. the command line: --backup prints key: value lines; --restore-check exits 3 on a foreign history, 2 on a bad file
    const run = async (env, args) => { const e = spawnMmp(env, args); let out = ''; e.child.stdout.on('data', d => { out += d; }); const code = await e.exited; return { code, out, events: e.events }; };
    const cb = await run({ ...ownerEnv, MMP_DB_USER: 'nobody', MMP_DB_PASSWORD: 'x', MMP_MIGRATE_USER: ownerEnv.MMP_DB_USER, MMP_MIGRATE_PASSWORD: ownerEnv.MMP_DB_PASSWORD }, ['--backup']);
    assert.strictEqual(cb.code, 0, cb.out);
    assert.match(cb.out, /^file: .*\.bak$/m);
    assert.match(cb.out, new RegExp(`^schema_version: ${LAST}$`, 'm'));
    assert.ok(cb.events.some(e => e.event === 'backup_done'));
    const dba = { ...dbEnv(), MMP_DB_NAME: db, MMP_DBA_USER: 'sa', MMP_DBA_PASSWORD: dbEnv().MMP_DB_PASSWORD, MMP_DB_USER: 'nobody', MMP_DB_PASSWORD: 'x' };
    const ok = await run(dba, ['--restore-check', /^file: (.*)$/m.exec(cb.out)[1]]);
    assert.strictEqual(ok.code, 0, ok.out);
    assert.match(ok.out, /^schema: match$/m);
    assert.match(ok.out, /^dropped: yes$/m);
    assert.strictEqual((await run(dba, ['--restore-check', b3.file])).code, 3);
    assert.strictEqual((await run(dba, ['--restore-check', b3.file + '.none'])).code, 2);
    assert.strictEqual((await run(dba, ['--restore-check'])).code, 1, 'no file named');
    assert.deepStrictEqual(await copies(master), []);
  } finally {
    await master.close();
    await pool.close();
  }
});

test('B6 --diagnose --out: a text file without the site\'s values', { skip: skipNoDb, timeout: 120000 }, async () => {
  ensureBuilt();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-diag-out-'));
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const site = 'plantpc01';
  // a log with the site's name in places the filter must drop, and a secret value
  const lines = [
    { t: new Date().toISOString(), event: 'db_connect_failed', attempt: 1, code: 'ESOCKET' },
    { t: new Date().toISOString(), event: 'ready', version: '0.1.0', port: 8480, host: site, user: `${site}\\mmp-svc` },
    { t: new Date().toISOString(), event: site, code: site },
    { t: new Date().toISOString(), event: 'PLANTDB', code: 'PLANTDB' },   // the first label of a server name, in other case
    ...Array.from({ length: 300 }, (_, i) => ({ t: new Date().toISOString(), event: 'cycle_slow', ms: i })),
  ];
  fs.writeFileSync(path.join(logs, 'mmp.log'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const out = path.join(dir, 'diag.txt');
  const env = { ...dbEnv(), MMP_DB_NAME: 'mmp_t_bk', MMP_LOG_DIR: logs, MMP_HOSTS: `${site}.corp.example,plantdb.corp.example`, COMPUTERNAME: site, MMP_SRC_X_TOKEN: 'tok-' + 'z'.repeat(20) };
  const run = async args => { const e = spawnMmp(env, args); let o = ''; e.child.stdout.on('data', d => { o += d; }); let er = ''; e.child.stderr.on('data', d => { er += d; }); const code = await e.exited; return { code, o, er }; };
  const r = await run(['--diagnose', '--out', out]);
  assert.strictEqual(r.code, 0, r.o + r.er);
  const text = fs.readFileSync(out, 'utf8');
  assert.match(text, /^MMP diagnostics /);
  assert.match(text, /^release\.sha256sums: missing$/m, 'no SHA256SUMS next to node here');
  assert.ok((text.match(/^event: /gm) || []).length > 100, 'more than the share text\'s 100 events');
  for (const bad of [site, 'plantdb', dbEnv().MMP_DB_PASSWORD, 'tok-zzzz', logs]) assert.ok(!text.toLowerCase().includes(bad.toLowerCase()), `not in the file: ${bad.slice(0, 6)}…`);
  assert.match(text, /^masked: [1-9]\d*$/m, 'the site name the filter let through (an event named like a code) was masked');
  // never written over
  assert.notStrictEqual((await run(['--diagnose', '--out', out])).code, 0);
  // a secret value in a field the filter passes (a code-shaped token): refused, nothing written
  const tok = 'EQ7' + 'Z'.repeat(20);   // shaped like a driver's error code: the share filter passes it
  fs.appendFileSync(path.join(logs, 'mmp.log'), JSON.stringify({ t: new Date().toISOString(), event: 'x', code: tok }) + '\n');
  const out2 = path.join(dir, 'diag2.txt');
  const e2 = spawnMmp({ ...env, MMP_SRC_Y_TOKEN: tok }, ['--diagnose', '--out', out2]);
  let er2 = ''; e2.child.stderr.on('data', d => { er2 += d; });
  assert.strictEqual(await e2.exited, 2);
  assert.match(er2, /bundle_refused: .*MMP_SRC_Y_TOKEN/);
  assert.ok(!er2.includes(tok), 'the value is never said');
  assert.ok(!fs.existsSync(out2));
  // a secret whose name says nothing of a password (an API key)
  const e3 = spawnMmp({ ...env, MMP_SRC_APIKEY: tok }, ['--diagnose', '--out', path.join(dir, 'diag3.txt')]);
  let er3 = ''; e3.child.stderr.on('data', d => { er3 += d; });
  assert.strictEqual(await e3.exited, 2);
  assert.match(er3, /MMP_SRC_APIKEY/);
});

test('B6 a runtime user not yet in mmp_runtime is told so (not schema_behind)', { skip: skipNoDb, timeout: 120000 }, async () => {
  const { runtimeLogin } = require('./helpers');
  ensureBuilt();
  const pool = await freshDb('bkrole');
  try {
    const rt = await runtimeLogin('bkrole', 'mmp_t_bkrole');
    await pool.request().batch(`ALTER ROLE mmp_runtime DROP MEMBER ${rt.login}`);
    const e = spawnMmp(rt.env);
    const code = await e.exited;
    const ev = e.events.find(x => x.event === 'runtime_grants_missing');
    assert.strictEqual(code, 5);
    assert.ok(ev, `events: ${e.events.map(x => x.event).join(',')}`);
    assert.deepStrictEqual(ev.missing, ['role:mmp_runtime']);
    assert.ok(!e.events.some(x => x.event === 'schema_behind'));
  } finally { await pool.close(); }
});
