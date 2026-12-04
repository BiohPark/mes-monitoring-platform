'use strict';
// EMS entry: connect (retrying), migrate, first admin, preset boards (only if missing), scheduler, HTTP.
const path = require('node:path');
const t0 = process.hrtime.bigint();
const { sql, dbConfig, connect, migrate } = require('./db');
const { createEngine, settings } = require('./engine');
const { createApi } = require('./api');
const { createLogger } = require('./logger');
const { createMaintenance } = require('./retention');
const { hashPassword } = require('./auth');
const { BOARDS } = require('./presets');
const { inSea } = require('./assets');

const env = process.env;
const baseDir = inSea ? path.dirname(process.execPath) : process.cwd();
const logDir = path.resolve(baseDir, env.EMS_LOG_DIR || 'logs');
const log = createLogger({ dir: logDir });

async function ensureUsers(pool) {
  const admins = (await pool.request().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin'")).recordset[0].n;
  if (!admins) {
    if (!env.EMS_ADMIN_PASSWORD || env.EMS_ADMIN_PASSWORD.length < 12) { log({ event: 'admin_missing', hint: 'set EMS_ADMIN_PASSWORD (12+ characters) for the first start' }); return; }
    await pool.request().input('h', sql.NVarChar(256), await hashPassword(env.EMS_ADMIN_PASSWORD)).query("INSERT app_user (login, pw_hash, role) VALUES ('admin', @h, 'admin')");
    await pool.request().query("INSERT audit_log (actor, action, entity, entity_id) VALUES ('system', 'create', 'app_user', 'admin')");
    log({ event: 'admin_created', login: 'admin' });
  }
}

// FR-BRD-2: preset boards are inserted only when their UID is missing; edited boards are never overwritten.
async function ensurePresets(pool) {
  for (const b of BOARDS) {
    const r = await pool.request().input('u', sql.NVarChar(64), b.uid).input('k', sql.NVarChar(16), b.kind).input('t', sql.NVarChar(128), b.title).input('d', sql.NVarChar(sql.MAX), JSON.stringify(b.definition))
      .query("IF NOT EXISTS (SELECT 1 FROM board WHERE uid = @u) BEGIN INSERT board (uid, kind, title, definition_json, origin, updated_by) VALUES (@u, @k, @t, @d, 'preset', 'system'); SELECT 1 AS inserted END ELSE SELECT 0 AS inserted");
    if (r.recordset[0].inserted) log({ event: 'preset_inserted', uid: b.uid });
  }
}

async function main() {
  const pool = await connect(dbConfig(env), { log });
  await migrate(pool, { log });
  await ensureUsers(pool);
  await ensurePresets(pool);
  const engine = createEngine({ pool, log, env, logDir });
  await engine.startup();
  engine.start();
  const maintenance = createMaintenance({ pool, log });
  let mt = null;   // the next run is scheduled when the previous one has finished, so two never overlap
  const loop = () => { mt = setTimeout(() => settings(pool).then(maintenance).catch(e => log({ event: 'maintenance_failed', code: e.code || e.name })).finally(loop), 60000); };
  loop();
  const { app } = createApi({ pool, engine, log, cookieSecure: env.EMS_COOKIE_SECURE === '1' });
  const port = Number(env.EMS_PORT || 8480);
  await app.listen({ port, host: env.EMS_HOST || '127.0.0.1' });
  log({ event: 'ready', port, sea: inSea, startup_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e6), restart_count: engine.restartCount });
  const shutdown = async () => { engine.stop(); clearTimeout(mt); mt = null; await app.close().catch(() => {}); await pool.close().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}

process.on('unhandledRejection', e => log({ event: 'unhandled_rejection', code: (e && (e.code || e.name)) || 'unknown' }));
main().catch(e => { log({ event: 'fatal', code: e.code || e.name, number: e.number }); process.exit(1); });
