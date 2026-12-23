'use strict';
// B1 start checks (S-24 schema, S-25 least privilege, S-26 administrator), id validation, last administrator, health.
// The refusals run the built server (dist/server.cjs) as a child, the way Task Scheduler starts it.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, dbEnv, runtimeLogin, spawnMmp, dbProxy, sleep, ADMIN_PW } = require('./helpers');
const { ensureBuilt } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');
const { dbConfig, connect, grantRules } = require('../src/server/db');
const { createMaintenance } = require('../src/server/retention');
const { settings } = require('../src/server/engine');

const saEnv = db => ({ ...dbEnv(), MMP_DB_NAME: db });
const refused = async (env, event, code, args) => {
  const p = spawnMmp(env, args);
  try { await p.wait(event, 30000); assert.strictEqual(await p.exited, code, `${event} exits ${code}`); } finally { await p.kill(); }
  return p;
};

test('Start refusals and --migrate-only', { skip: skipNoDb, timeout: 180e3 }, async () => {
  ensureBuilt();
  const db = 'mmp_t_boot_mig';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().batch(`IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END; CREATE DATABASE [${db}]`);
  await m.close();

  // a privileged login is refused before anything is read or written
  const p0 = await refused(saEnv(db), 'runtime_privileged', 5);
  assert.ok(p0.events.find(e => e.event === 'runtime_privileged').checks.includes('sysadmin'));
  // a short first-admin password is refused without DDL
  await refused({ ...saEnv(db), MMP_ADMIN_PASSWORD: 'short' }, 'admin_password_short', 4, ['--migrate-only']);
  const pool = await connect(dbConfig(saEnv(db)), { retries: 1 });
  try {
    assert.strictEqual((await pool.request().query("SELECT OBJECT_ID('schema_version') AS id")).recordset[0].id, null, 'no DDL ran');
    // migrate-only: migrations + grants + first administrator in one run
    const mig = spawnMmp({ ...saEnv(db), MMP_ADMIN_PASSWORD: ADMIN_PW }, ['--migrate-only']);
    assert.strictEqual(await mig.exited, 0);
    assert.deepStrictEqual(mig.events.filter(e => e.event === 'migration_applied').map(e => e.version), require('../src/server/db').migrationFiles().map(f => Number(f.name.slice(0, 3))), 'every shipped file, in order');
    assert.ok(mig.events.some(e => e.event === 'grants_applied') && mig.events.some(e => e.event === 'admin_created'));
    assert.deepStrictEqual((await pool.request().query("SELECT actor, action, entity_id FROM audit_log")).recordset, [{ actor: 'system', action: 'create', entity_id: 'admin' }]);
    // again: nothing pending, grants re-applied, no second administrator
    const again = spawnMmp({ ...saEnv(db), MMP_ADMIN_PASSWORD: ADMIN_PW }, ['--migrate-only']);
    assert.strictEqual(await again.exited, 0);
    assert.ok(!again.events.some(e => e.event === 'migration_applied' || e.event === 'admin_created'));

    // the runtime login (mmp_runtime only) starts, and is refused for each broken precondition
    const rt = await runtimeLogin('boot_mig', db);
    // it may not change the schema, though: said as that, not as SQL Server's "cannot find the object" (1088)
    const den = await refused({ ...rt.env, MMP_ADMIN_PASSWORD: ADMIN_PW }, 'migrate_denied', 5, ['--migrate-only']);
    assert.ok(!den.events.some(e => e.event === 'fatal') && !JSON.stringify(den.events).includes(rt.login), 'one reason, and no account in it');
    // it may create tables but not hand out rights (grants.sql): the same answer
    const ddl = await runtimeLogin('boot_ddl', db);
    await pool.request().batch(`ALTER ROLE db_ddladmin ADD MEMBER ${ddl.login}`);
    await refused({ ...ddl.env, MMP_ADMIN_PASSWORD: ADMIN_PW }, 'migrate_denied', 5, ['--migrate-only']);

    // a running platform holds the schema lock: --migrate-only is refused with nothing changed
    const ok = spawnMmp({ ...rt.env, MMP_PORT: '0' });
    try {
      await ok.wait('ready', 30000);
      await refused({ ...saEnv(db), MMP_MIGRATE_LOCK_MS: '500' }, 'migrate_locked', 3, ['--migrate-only']);
      // one platform per database: a second one is refused, the first keeps running
      await refused({ ...rt.env, MMP_PORT: '0' }, 'instance_running', 3);
      assert.strictEqual(ok.child.exitCode, null, 'the first platform is still running');
    } finally { await ok.kill(); }
    // a killed platform (its locks went with it) still has a fresh heartbeat: the next start waits until it is two cycles
    // + 10 s old — a platform whose lock connection merely dropped is caught the same way
    const crashed = await refused({ ...rt.env, MMP_PORT: '0' }, 'instance_running', 3);
    assert.strictEqual(crashed.events.find(e => e.event === 'instance_running').reason, 'heartbeat_recent');
    await pool.request().query("UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");   // window 12 s
    let next = null;
    for (let i = 0; i < 12 && !next; i++) {
      const p = spawnMmp({ ...rt.env, MMP_PORT: '0' });
      const ev = await Promise.race([p.wait('ready', 30000).then(() => 'ready'), p.wait('instance_running', 30000).then(() => 'busy')]).catch(() => 'other');
      if (ev === 'ready') next = p; else { await p.kill(); await sleep(2000); }
    }
    assert.ok(next, 'starts once the heartbeat is old');
    // a clean stop records itself: the next start (and a migration) need not wait
    next.child.kill('SIGTERM'); assert.strictEqual(await next.exited, 0);
    const after = spawnMmp({ ...rt.env, MMP_PORT: '0' });
    try { await after.wait('ready', 30000); } finally { await after.kill(); }
    await pool.request().query("UPDATE setting SET value = '10' WHERE [key] = 'cycle_s'; DELETE FROM heartbeat");
    // and a migration in progress (lock held exclusively) keeps the platform from starting
    const holder = new sql.Transaction(pool); await holder.begin();
    try {
      await new sql.Request(holder).query("EXEC sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Exclusive', @LockOwner = 'Transaction'");
      await refused(rt.env, 'migration_running', 3);
    } finally { await holder.rollback(); }

    const hash = (await pool.request().query('SELECT script_hash FROM schema_version WHERE version = 1')).recordset[0].script_hash;
    await pool.request().query("UPDATE schema_version SET script_hash = REPLICATE('0', 64) WHERE version = 1");
    const p1 = await refused(rt.env, 'schema_refused', 3);
    assert.deepStrictEqual(p1.events.find(e => e.event === 'schema_refused').problems, [{ code: 'hash_mismatch', version: 1 }]);
    await refused(saEnv(db), 'schema_refused', 3, ['--migrate-only']);   // the migrator refuses too, without DDL
    await pool.request().input('h', sql.Char(64), hash).query('UPDATE schema_version SET script_hash = @h WHERE version = 1');

    await pool.request().query("INSERT schema_version (version, script_hash) VALUES (999, REPLICATE('0', 64))");
    const p2 = await refused(rt.env, 'schema_refused', 3);
    assert.deepStrictEqual(p2.events.find(e => e.event === 'schema_refused').problems, [{ code: 'schema_newer', version: 999 }]);
    await pool.request().query('DELETE FROM schema_version WHERE version = 999');

    // the last migration not applied yet: a release put over a database of the one before
    const last = (await pool.request().query('DELETE FROM schema_version OUTPUT deleted.version, deleted.script_hash WHERE version = (SELECT MAX(version) FROM schema_version)')).recordset[0];
    const p3 = await refused(rt.env, 'schema_behind', 3);
    assert.deepStrictEqual(p3.events.find(e => e.event === 'schema_behind').pending, [last.version]);
    // a platform that lost its lock connection for a moment still writes heartbeats: a schema change is refused then too
    await pool.request().query('INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 1, 0, 0, 0, SYSUTCDATETIME(), 0)');
    const p3m = await refused(saEnv(db), 'migrate_locked', 3, ['--migrate-only']);
    assert.strictEqual(p3m.events.find(e => e.event === 'migrate_locked').reason, 'heartbeat_recent');
    assert.strictEqual((await pool.request().input('v', sql.Int, last.version).query('SELECT COUNT(*) AS n FROM schema_version WHERE version = @v')).recordset[0].n, 0, 'nothing applied');
    await pool.request().query('DELETE FROM heartbeat');
    await pool.request().input('v', sql.Int, last.version).input('h', sql.Char(64), last.script_hash).query('INSERT schema_version (version, script_hash) VALUES (@v, @h)');

    await pool.request().query("UPDATE app_user SET disabled = 1 WHERE login = 'admin'");
    await refused(rt.env, 'admin_missing', 4);
    await refused({ ...saEnv(db), MMP_ADMIN_PASSWORD: ADMIN_PW }, 'admin_disabled', 4, ['--migrate-only']);   // never silently replaced
    await pool.request().query("UPDATE app_user SET disabled = 0 WHERE login = 'admin'");

    // a grant taken away: refused with the table named; a role a DBA might add (db_ddladmin): refused as privileged
    await pool.request().query('REVOKE INSERT ON dbo.heartbeat FROM mmp_runtime; REVOKE DELETE ON dbo.app_session FROM mmp_runtime');
    const p4 = await refused(rt.env, 'runtime_grants_missing', 5);
    assert.deepStrictEqual([...p4.events.find(e => e.event === 'runtime_grants_missing').missing].sort(), ['app_session:DELETE', 'heartbeat:INSERT']);
    await pool.request().query('GRANT INSERT ON dbo.heartbeat TO mmp_runtime; GRANT DELETE ON dbo.app_session TO mmp_runtime');
    await pool.request().query(`ALTER ROLE db_ddladmin ADD MEMBER ${rt.login}`);
    const p5 = await refused(rt.env, 'runtime_privileged', 5);
    assert.ok(p5.events.find(e => e.event === 'runtime_privileged').checks.includes('db_ddladmin'));
    await pool.request().query(`ALTER ROLE db_ddladmin DROP MEMBER ${rt.login}`);
    // more ways to be too powerful, each refused by name
    for (const [give, take, check] of [
      [`ALTER ROLE db_datawriter ADD MEMBER ${rt.login}`, `ALTER ROLE db_datawriter DROP MEMBER ${rt.login}`, 'db_datawriter'],
      [`ALTER ROLE db_securityadmin ADD MEMBER ${rt.login}`, `ALTER ROLE db_securityadmin DROP MEMBER ${rt.login}`, 'db_securityadmin'],
      [`GRANT ALTER ON SCHEMA::dbo TO ${rt.login}`, `REVOKE ALTER ON SCHEMA::dbo FROM ${rt.login}`, 'schema_alter'],
      [`GRANT UPDATE (actor) ON dbo.audit_log TO mmp_runtime`, `REVOKE UPDATE (actor) ON dbo.audit_log FROM mmp_runtime`, 'audit_log.actor:UPDATE'],   // on the same principal a column grant beats the table DENY
      [`GRANT INSERT ON dbo.heartbeat TO ${rt.login} WITH GRANT OPTION`, `REVOKE INSERT ON dbo.heartbeat FROM ${rt.login} CASCADE`, 'heartbeat:INSERT:GRANT_OPTION'],   // may pass it on
      [`GRANT DELETE ON dbo.app_user TO ${rt.login}`, `REVOKE DELETE ON dbo.app_user FROM ${rt.login}`, 'app_user:DELETE'],   // anything grants.sql does not give
      [`GRANT UPDATE (name) ON dbo.signal_category TO ${rt.login}`, `REVOKE UPDATE (name) ON dbo.signal_category FROM ${rt.login}`, 'signal_category.name:UPDATE'],   // a column, on a table with no UPDATE
      [`GRANT DELETE ON dbo.audit_log TO ${rt.login}`, `REVOKE DELETE ON dbo.audit_log FROM ${rt.login}`, null],   // the role's DENY wins: still starts, and still cannot delete
    ]) {
      await pool.request().query(give);
      if (check) {
        const p6 = await refused(rt.env, 'runtime_privileged', 5);
        assert.ok(p6.events.find(e => e.event === 'runtime_privileged').checks.includes(check), check);
      } else {
        const ok2 = spawnMmp({ ...rt.env, MMP_PORT: '0' });
        try { await ok2.wait('ready', 30000); } finally { await ok2.kill(); }
        const rp = await rt.pool();
        try { const e = await rp.request().query('DELETE FROM audit_log').then(() => null, x => x); assert.strictEqual(e && e.number, 229); } finally { await rp.close(); }
      }
      await pool.request().query(take);
    }
  } finally { await pool.close(); }
});

test('Runtime login: does its whole job, cannot rewrite history or change the schema', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const sa = await freshDb('boot_rt');
  const rt = await runtimeLogin('boot_rt', 'mmp_t_boot_rt');
  const pool = await rt.pool();
  const app = await startApp(pool, { budgetMs: 1500 });
  const f = createFakeTarget(); f.setMode('down500'); const port = await f.listen();
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    // admin CRUD + audit, collection, alert, ack, settings, rollup and retention — all as the runtime login
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'rt-http', interval_s: 1, timeout_ms: 500, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const t = await c.post('/api/v1/admin/targets', { name: 't-rt' });
    const s = await c.post('/api/v1/admin/signals', { name: 'rt', category_id: cats.app, target_id: t.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    const r = await app.engine.runCycle({ force: true });
    assert.strictEqual(r.save_failed, 0);
    const alert = (await c.get('/api/v1/alerts')).find(a => a.signal_id === s.id);
    assert.ok(alert, 'the failing target opened an alert');
    await c.post(`/api/v1/alerts/${alert.id}/ack`, {});
    await c.put('/api/v1/admin/settings/raw_days', { value: '30' });
    // a 40-day-old final hour: roll, finalize and purge all run as the runtime login
    await sa.request().query(`DECLARE @h datetime2(0) = DATEADD(hour, DATEDIFF(hour, '2000-01-01', DATEADD(day, -40, SYSUTCDATETIME())), '2000-01-01');
      INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) SELECT id, @h, 1, 1, 0, 0 FROM signal WHERE name = 'rt';
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) SELECT id, DATEADD(minute, 1, @h), 1, 1, 1, 0 FROM signal WHERE name = 'rt'`);
    await sa.request().query("UPDATE setting SET value = '' WHERE [key] = 'last_purge_local_date'; UPDATE setting SET value = CAST(DATEPART(hour, SYSDATETIMEOFFSET() AT TIME ZONE 'Korea Standard Time') AS nvarchar) WHERE [key] = 'retention_hour_local'");
    const logs = [];
    await createMaintenance({ pool, log: e => logs.push(e) })(await settings(pool));
    assert.ok(!logs.some(e => /failed/.test(e.event)), JSON.stringify(logs));

    // history is append-only for this login: 229 = permission denied
    const denied = async q => { const e = await pool.request().query(q).then(() => null, x => x); assert.ok(e && e.number === 229 || e && e.number === 262 || e && e.number === 1088, `${q} -> ${e && e.number}`); };
    await pool.request().query("INSERT audit_log (actor, action, entity) VALUES ('t', 'probe', 'x')");
    await denied('UPDATE audit_log SET actor = actor');
    await denied('DELETE FROM audit_log');
    await denied('TRUNCATE TABLE audit_log');
    await denied('UPDATE state_transition SET value = value');
    await denied('DELETE FROM state_transition');
    await denied('DELETE FROM alert');
    await denied("UPDATE schema_version SET script_hash = script_hash");
    await denied('CREATE TABLE probe (x int)');
    // every GRANT line of grants.sql is in effect for the login, every DENY is not
    for (const g of grantRules()) {
      const ok = (await pool.request().input('t', sql.NVarChar(200), `dbo.${g.table}`).input('p', sql.NVarChar(32), g.perm).query("SELECT HAS_PERMS_BY_NAME(@t, 'OBJECT', @p) AS ok")).recordset[0].ok;
      assert.strictEqual(ok, g.want ? 1 : 0, `${g.table} ${g.perm}`);
    }
  } finally { await app.close(); await f.close(); await pool.close(); await sa.close(); }
});

test('Route ids, last administrator, health', { skip: skipNoDb, timeout: 90e3 }, async () => {
  const sa = await freshDb('boot_api');
  const proxy = dbProxy(); await proxy.up();
  const rt = await runtimeLogin('boot_api', 'mmp_t_boot_api');
  const pool = await connect(dbConfig({ ...rt.env, MMP_DB_PORT: String(proxy.port) }), { retries: 1 });
  const app = await startApp(pool);
  try {
    const anon = await fetch(`${app.base}/api/v1/signals/abc/transitions`);
    assert.strictEqual(anon.status, 401, 'login is checked before the id');
    const c = await client(app.base);
    for (const bad of ['abc', '-1', '0', '1.5', '2147483648', '1x']) {
      const e = await c.get(`/api/v1/signals/${bad}/transitions`).then(() => null, x => x);
      assert.strictEqual(e && e.status, 400, `id ${bad}`);
    }
    const e1 = await c.put('/api/v1/admin/targets/abc', { name: 'x' }).then(() => null, x => x);
    assert.strictEqual(e1 && e1.status, 400);
    const e2 = await c.post('/api/v1/alerts/99999999999999999999/ack', {}).then(() => null, x => x);
    assert.strictEqual(e2 && e2.status, 400);

    // the last active administrator can be neither disabled nor demoted; with a second one, it can
    const me = (await c.get('/api/v1/admin/users')).find(u => u.login === 'admin');
    for (const change of [{ disabled: true }, { role: 'viewer' }]) {
      const e = await c.put(`/api/v1/admin/users/${me.id}`, change).then(() => null, x => x);
      assert.strictEqual(e && e.status, 400, JSON.stringify(change));
      assert.ok(e.body.errors.includes('this is the last active administrator with a local password'));
    }
    const two = await c.post('/api/v1/admin/users', { login: 'admin2', role: 'admin', password: 'second-admin-pass-1' });
    await c.put(`/api/v1/admin/users/${two.id}`, { disabled: true });

    // health: one word, no login; 503 until a cycle saved everything, 200 after, 503 while the DB is gone, 200 again after
    const health = async () => { const r = await fetch(`${app.base}/api/v1/health`); return { code: r.status, body: await r.json(), cache: r.headers.get('cache-control') }; };
    assert.deepStrictEqual(await health(), { code: 503, body: { status: 'down' }, cache: 'no-store' }, 'collection loop not running');
    // the very first cycles fail (settings unreadable): degraded, not "starting" — nothing has ever been saved
    await sa.request().query("UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");
    await sa.request().query('DENY SELECT ON dbo.setting TO mmp_runtime');
    app.engine.start();
    let d0 = null;
    for (let i = 0; i < 40 && !(d0 && d0.body.status === 'degraded'); i++) { await sleep(250); d0 = await health(); }
    assert.deepStrictEqual(d0, { code: 503, body: { status: 'degraded' }, cache: 'no-store' });
    await sa.request().query('REVOKE SELECT ON dbo.setting FROM mmp_runtime');
    // (the answer that ends the wait is the one judged: with the whole suite running, a cycle can take seconds, and a
    //  second question a moment later could meet the next cycle half done)
    let h1 = null;
    for (let i = 0; i < 150 && !(h1 && h1.code === 200); i++) { await sleep(200); h1 = await health(); }
    assert.deepStrictEqual(h1, { code: 200, body: { status: 'ok' }, cache: 'no-store' });

    // one signal cannot be saved while the heartbeat still can: not ok, and the platform's own signal says why
    const f = createFakeTarget(); const port = await f.listen();
    try {
      const cats = await catIds(c);
      const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h-http', interval_s: 1, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` } });
      const t = await c.post('/api/v1/admin/targets', { name: 't-h' });
      await c.post('/api/v1/admin/signals', { name: 'h', category_id: cats.app, target_id: t.id, metric: 'up', source_id: src.id });
      await sa.request().query('REVOKE INSERT ON dbo.sample_raw FROM mmp_runtime');
      const r = await app.engine.runCycle({ force: true });
      assert.ok(r.save_failed >= 1);
      assert.deepStrictEqual((await health()).body, { status: 'degraded' });
      const self = (await sa.request().input('s', sql.Int, app.engine.selfSignalId).query('SELECT state, last_reason_code, last_value FROM signal_state WHERE signal_id = @s')).recordset[0];
      assert.deepStrictEqual({ state: self.state, reason: self.last_reason_code }, { state: 'red', reason: 'plat_save_failed' });
      await sa.request().query('GRANT INSERT ON dbo.sample_raw TO mmp_runtime');
      assert.strictEqual((await app.engine.runCycle({ force: true })).save_failed, 0);
      assert.strictEqual((await health()).code, 200);
    } finally { await f.close(); }
    // the database goes away: the very next cycle fails, and health says so at once (not after 3 cycles)
    // (the running loop, not a forced cycle: its first read is the settings, which must count as a failure too)
    await sa.request().query("UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");
    await sleep(1500);
    // settings unreadable: the loop fails before any cycle runs, and health says degraded (not merely stale later)
    await sa.request().query('DENY SELECT ON dbo.setting TO mmp_runtime');
    let d = null;
    for (let i = 0; i < 60 && !(d && d.body.status === 'degraded'); i++) { await sleep(250); d = await health(); }
    assert.deepStrictEqual(d, { code: 503, body: { status: 'degraded' }, cache: 'no-store' });
    await sa.request().query('REVOKE SELECT ON dbo.setting FROM mmp_runtime');
    for (let i = 0; i < 60 && (await health()).code !== 200; i++) await sleep(250);
    await proxy.down();
    // a query to a vanished server can wait for the driver's timeout: then the missing complete save says it (stale)
    let h = null;
    for (let i = 0; i < 80 && !(h && h.code === 503); i++) { await sleep(250); h = await health(); }
    assert.strictEqual(h.code, 503, 'within 20 s of the database going away (2 cycles + 10 s)');
    assert.ok(['degraded', 'stale'].includes(h.body.status), h.body.status);
    await proxy.up();
    let back = null;
    for (let i = 0; i < 20 && !(back && back.code === 200); i++) { await app.engine.runCycle({ force: true }).catch(() => {}); back = await health(); if (back.code !== 200) await sleep(500); }
    assert.strictEqual(back.code, 200, 'health returns to ok once a cycle saves everything again');
    const sum = await c.get('/api/v1/summary');
    assert.strictEqual(sum.platform.health, 'ok'); assert.strictEqual(sum.platform.save_failures, 0);
  } finally { await app.close(); await pool.close(); await proxy.down().catch(() => {}); await sa.close(); }
});

test('--migrate-only is all or nothing, and one at a time', { skip: skipNoDb }, async () => {
  const db = 'mmp_t_boot_atom';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().batch(`IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END; CREATE DATABASE [${db}]`);
  await m.close();
  const pool = await connect(dbConfig(saEnv(db)), { retries: 1 });
  const { migrate, migrationFiles } = require('../src/server/db');
  try {
    // a failing later file: the ones before it (already run inside the transaction) is rolled back with it
    const files = [...migrationFiles(), { name: '900_bad.sql', text: 'CREATE TABLE probe (x int);\nGO\nSELECT 1/0;' }];
    await assert.rejects(migrate(pool, { files, admin: { login: 'admin', pwHash: 'x' } }));
    const left = (await pool.request().query("SELECT COUNT(*) AS n FROM sys.tables")).recordset[0].n;
    assert.strictEqual(left, 0, 'no table left behind');
    assert.strictEqual((await pool.request().query("SELECT DATABASE_PRINCIPAL_ID('mmp_runtime') AS id")).recordset[0].id, null, 'no role left behind');
    // another migrator holds the lock: refused after lockMs, nothing applied
    const holder = new sql.Transaction(pool); await holder.begin();
    try {
      await new sql.Request(holder).query("EXEC sp_getapplock @Resource = 'mmp_migrate', @LockMode = 'Exclusive', @LockOwner = 'Transaction'");
      await assert.rejects(migrate(pool, { lockMs: 300 }), e => e.code === 'migrate_locked');
    } finally { await holder.rollback(); }
    assert.deepStrictEqual(await migrate(pool, {}), migrationFiles().map(f => Number(f.name.slice(0, 3))), 'applies once the lock is free');
  } finally { await pool.close(); }
});
