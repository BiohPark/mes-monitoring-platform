'use strict';
// Diagnostics for remote support (D1). The developer never sees the site: the site's administrator copies a SHARE text
// into a conversation. The share text is built from fields known to be safe (numbers, codes, our own names) — never by
// masking free text — so site names, addresses, accounts and paths cannot leak through it. The full view (names,
// hosts, paths) is only shown on the site's own screen.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sql, checkSchema, migrationFiles, runtimePrivileges, runtimeObjectAccess } = require('./db');
const { build } = require('./build-info');
const { inSea } = require('./assets');

const ENV_NAMES = ['EMS_DB_SERVER', 'EMS_DB_PORT', 'EMS_DB_NAME', 'EMS_DB_USER', 'EMS_DB_PASSWORD', 'EMS_DB_TRUST_CERT', 'EMS_PORT', 'EMS_HOST', 'EMS_LOG_DIR', 'EMS_RUN_DIR',
  'EMS_COOKIE_SECURE', 'EMS_SHUTDOWN_MS', 'EMS_LOCK_CHECK_MS', 'EMS_ADMIN_PASSWORD', 'EMS_MIGRATE_USER', 'EMS_MIGRATE_PASSWORD', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
const EXPRESS_DATA_LIMIT = 10 * 1024 ** 3;   // SQL Server Express: 10 GB of data per database

const step = async (fn, fallback = null) => { try { return await fn(); } catch (e) { return fallback === null ? { error: e.code || e.name || 'error', number: e.number } : fallback; } };
function dirState(dir) {
  const out = { writable: false, free_bytes: null };
  try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); out.writable = true; } catch { /* not writable */ }
  try { const s = fs.statfsSync(dir); out.free_bytes = s.bavail * s.bsize; } catch { /* unknown */ }
  return out;
}
const hostOf = cfg => { try { if (cfg.url) return new URL(cfg.url).hostname; } catch { /* not a URL */ } return cfg.server || cfg.host || null; };

// what the database says about itself: version, size against the Express limit, schema, the start checks again
async function dbFacts(pool) {
  const t0 = Date.now();
  const info = (await pool.request().query(`SELECT LEFT(@@VERSION, CHARINDEX(CHAR(10), @@VERSION + CHAR(10)) - 1) AS version, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
      CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(32)) AS product_version, DB_NAME() AS db_name, SUSER_SNAME() AS login, CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS collation,
      CAST(DATABASEPROPERTYEX(DB_NAME(), 'Recovery') AS nvarchar(32)) AS recovery, (SELECT compatibility_level FROM sys.databases WHERE name = DB_NAME()) AS compat, SYSUTCDATETIME() AS now_utc`)).recordset[0];
  const rtt = Date.now() - t0;
  const skew = new Date(info.now_utc).getTime() - (t0 + rtt / 2);
  const files = await step(async () => (await pool.request().query("SELECT type_desc AS kind, SUM(CAST(size AS bigint)) * 8192 AS bytes FROM sys.database_files GROUP BY type_desc")).recordset, []);
  const data = files.find(f => f.kind === 'ROWS'); const logf = files.find(f => f.kind === 'LOG');
  const dataBytes = data ? Number(data.bytes) : null;
  const express = /express/i.test(info.edition || '');
  const schema = await step(async () => { const c = await checkSchema(pool, migrationFiles()); return { applied: c.applied, pending: c.pending.map(f => f.version), problems: c.problems }; });
  const powers = await step(() => runtimePrivileges(pool));
  const access = await step(() => runtimeObjectAccess(pool));
  const rows = await step(async () => Object.fromEntries((await pool.request().query(`SELECT t.name, SUM(p.rows) AS n FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
      WHERE t.name IN ('sample_raw', 'sample_hourly', 'state_transition', 'alert', 'audit_log', 'heartbeat') GROUP BY t.name`)).recordset.map(r => [r.name, Number(r.n)])), {});
  return { version: info.version, edition: info.edition, product_version: info.product_version, collation: info.collation, recovery: info.recovery, compat: info.compat,
    db_name: info.db_name, login: info.login, rtt_ms: rtt, clock_skew_ms: Math.round(skew), data_bytes: dataBytes, log_bytes: logf ? Number(logf.bytes) : null,
    express_used_pct: express && dataBytes != null ? Math.round(dataBytes / EXPRESS_DATA_LIMIT * 1000) / 10 : null, schema, powers, access, rows };
}

// the full picture (site screen). lock: () => { state, at } from the running platform; engine, log: may be absent (--diagnose)
async function collect({ pool, engine = null, log = null, env = process.env, logDir = null, runDir = null, lock = null, startedMs = null }) {
  const out = {
    at_utc: new Date().toISOString(),
    app: { ...build, sea: inSea, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, pid: process.pid,
      uptime_s: Math.round(process.uptime()), started_utc: startedMs ? new Date(startedMs).toISOString() : null, restart_count: engine ? engine.restartCount : null },
    config: {
      env: Object.fromEntries(ENV_NAMES.map(n => [n, env[n] != null && env[n] !== ''])),
      port: Number(env.EMS_PORT || 8480), bind: !env.EMS_HOST || env.EMS_HOST === '127.0.0.1' || env.EMS_HOST === 'localhost' ? 'loopback' : env.EMS_HOST === '0.0.0.0' || env.EMS_HOST === '::' ? 'all' : 'address',
      cookie_secure: env.EMS_COOKIE_SECURE === '1', trust_cert: env.EMS_DB_TRUST_CERT === '1',
      log_dir: logDir, log_dir_state: logDir ? dirState(logDir) : null, run_dir: runDir, run_dir_state: runDir ? dirState(runDir) : null,
    },
    db: pool ? await step(() => dbFacts(pool)) : { error: 'no_connection' },
  };
  if (!pool || out.db.error) return out;
  const set = await step(async () => Object.fromEntries((await pool.request().query('SELECT [key], value FROM setting')).recordset.map(r => [r.key, r.value])), {});
  out.settings = set;
  const hb = await step(async () => (await pool.request().query('SELECT TOP (1) at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, restart_count FROM heartbeat ORDER BY id DESC')).recordset[0] || null);
  out.engine = {
    running: engine ? !engine.stopped : null, health: engine ? { ...engine.health } : null, pending: engine ? engine.pendingCount : null, in_flight: engine ? engine.running.size : null,
    last_heartbeat: hb, heartbeat_age_s: hb && hb.at_utc ? Math.round((Date.now() - new Date(hb.at_utc).getTime()) / 1000) : null,
    lock: lock ? lock() : null,
  };
  const srcs = await step(async () => (await pool.request().query('SELECT id, source_type, name, enabled, interval_s, timeout_ms, config_json, secret_env_names FROM source ORDER BY id')).recordset, []);
  out.sources = srcs.map(s => {
    let cfg = {}; try { cfg = JSON.parse(s.config_json || '{}'); } catch { /* shown as is */ }
    const names = (s.secret_env_names || '').split(',').map(x => x.trim()).filter(Boolean);
    return { id: s.id, type: s.source_type, name: s.name, host: hostOf(cfg), enabled: !!s.enabled, interval_s: s.interval_s, timeout_ms: s.timeout_ms,
      secrets: names.map(n => ({ name: n, set: env[n] != null && env[n] !== '' })), stats: engine && engine.sourceStats.get(s.id) || null };
  });
  out.signals = await step(async () => {
    const r = (await pool.request().query(`SELECT COALESCE(st.state, 'none') AS state, st.gray_kind, st.last_reason_code AS reason, COUNT(*) AS n
        FROM signal s JOIN target t ON t.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id
        WHERE s.enabled = 1 AND t.enabled = 1 GROUP BY st.state, st.gray_kind, st.last_reason_code`)).recordset;
    const by = {}; const gray = {};
    for (const x of r) {
      const k = x.state === 'gray' && x.gray_kind === 'hold' ? 'hold' : x.state; by[k] = (by[k] || 0) + x.n;
      if (x.state === 'gray' && x.gray_kind !== 'hold') gray[x.reason || 'none'] = (gray[x.reason || 'none'] || 0) + x.n;
    }
    return { by_state: by, gray_reasons: gray };
  });
  out.alerts = await step(async () => {
    const r = (await pool.request().query("SELECT status, reason_code, COUNT(*) AS n FROM alert WHERE status <> 'resolved' GROUP BY status, reason_code")).recordset;
    return { unresolved: r.reduce((a, x) => a + x.n, 0), by_reason: Object.fromEntries(r.map(x => [`${x.status}:${x.reason_code || 'none'}`, x.n])) };
  });
  out.events = log && log.recent ? log.recent() : [];
  return out;
}

// --- share text: only safe fields; names become numbers
const SAFE_EVENT_KEYS = new Set(['at', 'event', 'code', 'number', 'attempt', 'count', 'ms', 'reason', 'exit', 'version', 'signal_id', 'alert_id', 'restart_count', 'startup_ms', 'sea',
  'pending_dropped', 'abandoned', 'route', 'applied', 'pending', 'checks', 'missing', 'problems', 'hours', 'rows', 'deleted', 'local_date', 'port']);
const SAFE_SETTINGS = new Set(['cycle_s', 'self_stale_s', 'raw_days', 'hourly_days', 'heartbeat_days', 'retention_hour_local', 'retention_batch', 'display_tz', 'buffer_max',
  'rollup_hour_utc', 'rollup_mark_utc', 'raw_purged_before_utc', 'last_purge_local_date', 'stopped_utc']);
const val = v => (v == null ? '-' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function shareText(d) {
  const L = [`EMS diagnostics ${d.at_utc}`];
  const kv = (prefix, o, keys) => { for (const k of keys || Object.keys(o || {})) if (o && k in o) L.push(`${prefix}.${k}: ${val(o[k])}`); };
  kv('app', d.app, ['version', 'commit', 'dirty', 'built_utc', 'sea', 'node', 'os', 'uptime_s', 'started_utc', 'restart_count']);
  kv('config', d.config, ['port', 'bind', 'cookie_secure', 'trust_cert']);
  L.push(`config.env_set: ${Object.entries(d.config.env).filter(([, v]) => v).map(([k]) => k).join(' ') || '-'}`);
  L.push(`config.env_missing: ${Object.entries(d.config.env).filter(([, v]) => !v).map(([k]) => k).join(' ') || '-'}`);
  for (const k of ['log_dir_state', 'run_dir_state']) if (d.config[k]) L.push(`config.${k}: writable=${d.config[k].writable} free_bytes=${val(d.config[k].free_bytes)}`);
  if (d.db.error) L.push(`db.error: ${d.db.error}${d.db.number ? ` (${d.db.number})` : ''}`);
  else kv('db', d.db, ['version', 'edition', 'product_version', 'collation', 'recovery', 'compat', 'rtt_ms', 'clock_skew_ms', 'data_bytes', 'log_bytes', 'express_used_pct', 'schema', 'powers', 'access', 'rows']);
  if (d.settings) L.push(`settings: ${Object.entries(d.settings).filter(([k]) => SAFE_SETTINGS.has(k)).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  if (d.engine) {
    kv('engine', d.engine, ['running', 'pending', 'in_flight', 'heartbeat_age_s', 'lock']);
    if (d.engine.health) kv('engine.health', d.engine.health);
    if (d.engine.last_heartbeat) kv('engine.heartbeat', d.engine.last_heartbeat, ['at_utc', 'cycle_ms', 'sources_run', 'target_fail', 'collector_fail', 'skipped', 'restart_count']);
  }
  const hosts = new Map(); const hostId = h => { if (!h) return '-'; if (!hosts.has(h)) hosts.set(h, `host#${hosts.size + 1}`); return hosts.get(h); };
  for (const s of d.sources || []) {
    const st = s.stats;
    L.push(`source#${s.id}: ${s.type} ${hostId(s.host)} enabled=${s.enabled} every=${s.interval_s}s timeout=${s.timeout_ms}ms secrets=${s.secrets.filter(x => x.set).length}/${s.secrets.length}`
      + (st ? ` runs=${st.runs} fails=${st.fails} last=${st.last_quality || '-'}/${st.last_reason || '-'} ${st.last_ms ?? '-'}ms at=${st.last_utc || '-'} last_ok=${st.last_ok_utc || '-'} overrun=${st.overrun_skips} abandoned=${st.abandoned}` : ''));
  }
  if (d.signals) kv('signals', d.signals);
  if (d.alerts) kv('alerts', d.alerts);
  for (const e of (d.events || []).slice(-100)) L.push(`event: ${Object.entries(e).filter(([k]) => SAFE_EVENT_KEYS.has(k)).map(([k, v]) => `${k}=${val(v)}`).join(' ')}`);
  return L.join('\n') + '\n';
}

// the last events of the log file (for --diagnose, which has no events of its own): the tail, parsed line by line
function logTail(file, n = 100) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size; const len = Math.min(size, 128 * 1024); const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').split('\n').slice(1).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-n);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

module.exports = { collect, shareText, dirState, logTail, ENV_NAMES };
