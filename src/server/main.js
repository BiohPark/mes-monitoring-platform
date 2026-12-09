'use strict';
// EMS entry.
//   ems                  run: refuse to start unless the schema, the runtime login's permissions and an administrator
//                        are in order (exit codes below), then preset boards (only if missing), scheduler, HTTP.
//   ems --migrate-only   with the schema owner's login: apply pending migrations + grants.sql (+ the first administrator)
//                        in one transaction, then exit. The runtime never runs DDL.
// Stop: <run dir>/stop.<run_id> (ops/stop.ps1), SIGINT or SIGTERM — the cycle in progress and a running maintenance
// finish their writes, collections still in flight are cancelled, then the process ends on its own (exit 0).
const path = require('node:path');
const t0 = process.hrtime.bigint();
const { sql, dbConfig, connect, migrate, checkSchema, checkRuntimeAccess, migrationFiles } = require('./db');
const { createEngine, settings } = require('./engine');
const { createApi } = require('./api');
const { createLogger } = require('./logger');
const { createMaintenance } = require('./retention');
const { hashPassword } = require('./auth');
const { BOARDS } = require('./presets');
const { inSea } = require('./assets');
const { createControl } = require('./control');

// exit codes: 0 stopped cleanly or migrated · 1 fatal / shutdown timeout · 3 schema refused · 4 no administrator · 5 login too privileged or missing grants
const EXIT = { fatal: 1, schema: 3, admin: 4, access: 5 };
const env = process.env;
const baseDir = inSea ? path.dirname(process.execPath) : process.cwd();
const logDir = path.resolve(baseDir, env.EMS_LOG_DIR || 'logs');
const runDir = path.resolve(baseDir, env.EMS_RUN_DIR || 'run');
const log = createLogger({ dir: logDir });
const migrateOnly = process.argv.includes('--migrate-only');

class Refused extends Error { constructor(exit, event, detail) { super(event); this.exit = exit; this.event = event; this.detail = detail; } }

// S-26: running needs an active administrator. The first one is created by --migrate-only, never by the runtime,
// so the administrator password never has to stay in the machine environment.
async function checkAdmin(pool) {
  const n = (await pool.request().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0")).recordset[0].n;
  if (!n) throw new Refused(EXIT.admin, 'admin_missing', { hint: 'run --migrate-only with EMS_ADMIN_PASSWORD, or re-enable an administrator (docs/operations.md)' });
  if (env.EMS_ADMIN_PASSWORD) log({ event: 'admin_password_env_left', hint: 'remove EMS_ADMIN_PASSWORD from the machine environment' });
}

// FR-BRD-2: preset boards are inserted only when their UID is missing; edited boards are never overwritten.
async function ensurePresets(pool) {
  for (const b of BOARDS) {
    const r = await pool.request().input('u', sql.NVarChar(64), b.uid).input('k', sql.NVarChar(16), b.kind).input('t', sql.NVarChar(128), b.title).input('d', sql.NVarChar(sql.MAX), JSON.stringify(b.definition))
      .query("IF NOT EXISTS (SELECT 1 FROM board WHERE uid = @u) BEGIN INSERT board (uid, kind, title, definition_json, origin, updated_by) VALUES (@u, @k, @t, @d, 'preset', 'system'); SELECT 1 AS inserted END ELSE SELECT 0 AS inserted");
    if (r.recordset[0].inserted) log({ event: 'preset_inserted', uid: b.uid });
  }
}

async function runMigrations(stopSignal) {
  const cfg = dbConfig({ ...env, EMS_DB_USER: env.EMS_MIGRATE_USER || env.EMS_DB_USER, EMS_DB_PASSWORD: env.EMS_MIGRATE_PASSWORD || env.EMS_DB_PASSWORD });
  const pool = await connect(cfg, { log, retries: 3, signal: stopSignal });
  try {
    const pw = env.EMS_ADMIN_PASSWORD;
    if (pw != null && pw.length < 12) throw new Refused(EXIT.admin, 'admin_password_short', { hint: '12+ characters' });
    const admin = pw ? { login: 'admin', pwHash: await hashPassword(pw) } : null;
    const alive = Number(env.EMS_MIGRATE_ALIVE_S || 120);   // a heartbeat this recent means a platform is still running
    const applied = await migrate(pool, { log, admin, aliveS: alive }).catch(e => {
      if (e.code === 'schema_refused') throw new Refused(EXIT.schema, 'schema_refused', { problems: e.problems });
      if (e.code === 'runtime_alive') throw new Refused(EXIT.schema, 'runtime_alive', { hint: 'stop the task first (ops/stop.ps1 -Disable)' });
      throw e;
    });
    log({ event: 'migrate_done', applied });
  } finally { await pool.close().catch(() => {}); }
}

async function main() {
  let pool = null, engine = null, app = null, maintenance = null, mt = null, mRun = null, stopping = null, control = null;
  const ac = new AbortController();

  // shutdown: once, whatever asks for it. A deadline guards against anything that does not finish; it does not keep
  // the process alive by itself (unref), so a clean stop ends with an empty event loop, not process.exit.
  const shutdown = reason => stopping || (stopping = (async () => {
    log({ event: 'shutdown_start', reason });
    const limit = Number(env.EMS_SHUTDOWN_MS || 30000);
    setTimeout(() => { log({ event: 'shutdown_timeout', ms: limit }); process.exit(EXIT.fatal); }, limit).unref();
    ac.abort();
    clearTimeout(mt); mt = null;
    const closing = app ? app.close().catch(() => {}) : null;
    const dropped = engine ? await engine.stop() : null;
    await mRun;   // a maintenance run in progress finishes its batch
    await closing;
    if (pool) await pool.close().catch(() => {});
    if (control) control.clear();
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    log({ event: 'shutdown_complete', reason, pending_dropped: dropped ? dropped.pending_dropped : 0, abandoned: dropped ? dropped.abandoned : 0 });
    process.exitCode = 0;
  })());
  const onSignal = s => shutdown(s);
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);

  if (migrateOnly) return runMigrations(ac.signal);

  control = createControl({ dir: runDir, log, onStop: shutdown });
  try {
    pool = await connect(dbConfig(env), { log, signal: ac.signal });
  } catch (e) { if (e.code === 'stopped') return; throw e; }
  if (stopping) return;

  // S-24 / S-25: refuse before touching anything
  const access = await checkRuntimeAccess(pool);
  if (access.privileged.length) throw new Refused(EXIT.access, 'runtime_privileged', { checks: access.privileged, hint: 'run as a login that is only a member of ems_runtime' });
  if (access.missing.length) throw new Refused(EXIT.access, 'runtime_grants_missing', { missing: access.missing, hint: 'run --migrate-only (re-applies grants.sql) and add the login to ems_runtime' });
  const schema = await checkSchema(pool, migrationFiles());
  if (schema.problems.length) throw new Refused(EXIT.schema, 'schema_refused', { problems: schema.problems });
  if (schema.pending.length) throw new Refused(EXIT.schema, 'schema_behind', { pending: schema.pending.map(f => f.version), hint: 'run --migrate-only' });
  await checkAdmin(pool);
  await ensurePresets(pool);

  engine = createEngine({ pool, log, env, logDir });
  await engine.startup();
  if (stopping) return;
  engine.start();
  maintenance = createMaintenance({ pool, log });
  // the next run is scheduled when the previous one has finished, so two never overlap; none is scheduled once stopping
  const loop = () => { if (!stopping) mt = setTimeout(() => { mRun = settings(pool).then(maintenance).catch(e => log({ event: 'maintenance_failed', code: e.code || e.name })).finally(loop); }, 60000); };
  loop();
  ({ app } = createApi({ pool, engine, log, cookieSecure: env.EMS_COOKIE_SECURE === '1' }));
  const port = Number(env.EMS_PORT || 8480);
  await app.listen({ port, host: env.EMS_HOST || '127.0.0.1' });
  log({ event: 'ready', port, sea: inSea, run_id: control.runId, startup_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e6), restart_count: engine.restartCount });
  if (stopping) await app.close().catch(() => {});
}

process.on('unhandledRejection', e => log({ event: 'unhandled_rejection', code: (e && (e.code || e.name)) || 'unknown' }));
main().catch(e => {
  if (e instanceof Refused) log({ event: e.event, ...e.detail });
  else log({ event: 'fatal', code: e.code || e.name, number: e.number });
  process.exit(e instanceof Refused ? e.exit : EXIT.fatal);
});
