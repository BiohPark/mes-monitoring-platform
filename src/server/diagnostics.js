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
// read only: a missing folder is reported, not made
function dirState(dir) {
  const out = { exists: fs.existsSync(dir), writable: false, free_bytes: null };
  try { fs.accessSync(dir, fs.constants.W_OK); out.writable = true; } catch { /* missing or not writable */ }
  try { const s = fs.statfsSync(dir); out.free_bytes = s.bavail * s.bsize; } catch { /* unknown */ }
  return out;
}
const hostOf = cfg => { try { if (cfg.url) return new URL(cfg.url).hostname; } catch { /* not a URL */ } return cfg.server || cfg.host || null; };

// what the database says about itself: version, size against the Express limit, schema, the start checks again
async function dbFacts(pool, { light = false } = {}) {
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
  const base = { version: info.version, edition: info.edition, product_version: info.product_version, collation: info.collation, recovery: info.recovery, compat: info.compat,
    db_name: info.db_name, login: info.login, rtt_ms: rtt, clock_skew_ms: Math.round(skew), data_bytes: dataBytes, log_bytes: logf ? Number(logf.bytes) : null,
    express_used_pct: express && dataBytes != null ? Math.round(dataBytes / EXPRESS_DATA_LIMIT * 1000) / 10 : null };
  if (light) return base;   // a migration holds the schema: table reads would wait on its locks
  const schema = await step(async () => { const c = await checkSchema(pool, migrationFiles()); return { applied: c.applied, pending: c.pending.map(f => f.version), problems: c.problems }; });
  const admins_active = await step(async () => (await pool.request().query("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0")).recordset[0].n);
  const powers = await step(() => runtimePrivileges(pool));
  const access = await step(() => runtimeObjectAccess(pool));
  const rows = await step(async () => Object.fromEntries((await pool.request().query(`SELECT t.name, SUM(p.rows) AS n FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
      WHERE t.name IN ('sample_raw', 'sample_hourly', 'bucket_state', 'late_samples', 'state_transition', 'alert', 'audit_log', 'heartbeat') GROUP BY t.name`)).recordset.map(r => [r.name, Number(r.n)])), {});
  return { ...base, schema, admins_active, powers, access, rows };
}

// the full picture (site screen). lock: () => { state, at } from the running platform; engine, log: may be absent (--diagnose)
async function collect({ pool, engine = null, log = null, env = process.env, logDir = null, runDir = null, lock = null, startedMs = null, light = false }) {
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
    db: pool ? await step(() => dbFacts(pool, { light })) : { error: 'no_connection' },
  };
  if (!pool || out.db.error || light) return out;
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
        FROM signal s JOIN target t ON t.id = s.target_id LEFT JOIN source so ON so.id = s.source_id LEFT JOIN signal_state st ON st.signal_id = s.id
        JOIN signal_category c ON c.id = s.category_id
        WHERE s.enabled = 1 AND t.enabled = 1 AND (s.source_id IS NULL OR so.enabled = 1) AND NOT (c.code = 'platform' AND t.name = 'platform' AND s.metric IN ('self', 'capacity_pct')) GROUP BY st.state, st.gray_kind, st.last_reason_code`)).recordset;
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
  'accept_hours', 'finalized_before_utc', 'engine_generation', 'last_purge_local_date', 'stopped_utc']);
const val = v => (v == null ? '-' : typeof v === 'object' ? JSON.stringify(v) : String(v));
// values: the share text keeps a value only when it has the form of what we produce — a code (letters, digits, "_"; no
// dot, slash, colon or "@", so never a URL, address, path, account or host name), a number, a time. Anything else,
// whoever wrote it (a setting, a code written into the database by hand, a log line), becomes "?". Fields with a
// known source and form (our version, SQL Server's own properties, the time zone) have their own rule.
const CODE = /^[A-Za-z0-9][A-Za-z0-9_]{0,63}$/;
const TIME = /^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d{1,7})?)?Z?)?$/;
const NUM = /^-?\d{1,15}(\.\d{1,6})?$/;
const VERSION = /^\d{1,4}(\.\d{1,6}){1,3}([-+][0-9A-Za-z.]{1,24})?$/;   // ours (package.json), SQL Server's product version
const ROUTE = /^\/api\/v1(\/(:?[a-z_]{1,32}))*$/;                        // our route patterns (":id"), never a requested URL
const code = v => (v == null ? '-' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : CODE.test(String(v)) ? String(v) : '?');
const timeOr = v => (v instanceof Date ? v.toISOString() : typeof v === 'string' && TIME.test(v) ? v : code(v));
let ZONES = null;
const zone = v => { if (!ZONES) { try { ZONES = new Set(Intl.supportedValuesOf('timeZone')); } catch { ZONES = new Set(); } ZONES.add('UTC'); } return ZONES.has(v) ? v : '?'; };
// a key "a:b" built by us (alert status:reason) is kept part by part
const key = k => String(k).split(':').map(x => (CODE.test(x) ? x : '?')).join(':');
const deep = (v, depth = 0) => {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return timeOr(v);
  if (depth >= 6) return '?';   // a log line can hold anything; nothing we write nests this deep
  if (Array.isArray(v)) return v.slice(0, 200).map(x => deep(x, depth + 1));
  return Object.fromEntries(Object.entries(v).slice(0, 200).map(([k, x]) => [key(k), deep(x, depth + 1)]));
};
const settingValue = (k, v) => (k === 'display_tz' ? zone(v) : NUM.test(String(v)) ? String(v) : TIME.test(String(v)) ? String(v) : '?');
// our own tables and words (from the migrations): any other table or column name in a permission finding is the site's.
// A finding is "<table>[.<column>]:<PERMISSION>[:GRANT_OPTION]", read from the right: a name may itself hold "." or ":"
let OURS = null; let WORDS = null;
function ourNames() {
  if (!OURS) {
    OURS = new Set(); WORDS = new Set();
    try { for (const f of migrationFiles()) { for (const m of f.text.matchAll(/CREATE TABLE (?:dbo\.)?(\w+)/gi)) OURS.add(m[1].toLowerCase()); for (const m of f.text.matchAll(/\w+/g)) WORDS.add(m[0].toLowerCase()); } } catch { /* none */ }
  }
  return OURS;
}
function siteSafePerm(list, ids) {
  if (!Array.isArray(list)) return list;
  return list.map(x => {
    let rest = String(x); let grant = '';
    if (rest.endsWith(':GRANT_OPTION')) { grant = ':GRANT_OPTION'; rest = rest.slice(0, -':GRANT_OPTION'.length); }
    const i = rest.lastIndexOf(':'); const perm = i >= 0 ? rest.slice(i + 1) : '';
    if (i < 0 || !/^[A-Z][A-Z ]{0,40}$/.test(perm)) return '?';
    const name = rest.slice(0, i); const ours = ourNames();
    if (ours.has(name.toLowerCase()) || name === 'database' || name === 'dbo') return `${name}:${perm}${grant}`;
    const dot = name.indexOf('.'); const t = dot > 0 ? name.slice(0, dot) : null;
    if (t && ours.has(t.toLowerCase())) return `${t}.${WORDS.has(name.slice(dot + 1).toLowerCase()) ? name.slice(dot + 1) : 'col'}:${perm}${grant}`;
    if (!ids.has(name)) ids.set(name, `table#${ids.size + 1}`);
    return `${ids.get(name)}:${perm}${grant}`;
  });
}
function shareText(d) {
  const tableIds = new Map();
  if (d.db && d.db.access && !d.db.access.error) d = { ...d, db: { ...d.db, access: { missing: siteSafePerm(d.db.access.missing, tableIds), denied: siteSafePerm(d.db.access.denied, tableIds) } } };
  const L = [`EMS diagnostics ${d.at_utc}`];
  const kv = (prefix, o, keys) => { for (const k of keys || Object.keys(o || {})) if (o && k in o) L.push(`${prefix}.${k}: ${val(deep(o[k]))}`); };
  kv('app', d.app, ['commit', 'dirty', 'built_utc', 'sea', 'uptime_s', 'started_utc', 'restart_count']);
  L.push(`app.version: ${VERSION.test(String(d.app.version)) ? d.app.version : '?'}`); L.push(`app.node: ${VERSION.test(String(d.app.node).replace(/^v/, '')) ? d.app.node : '?'}`);
  if (d.app.os) L.push(`app.os: ${d.app.os}`);   // os.type() release arch: no host name
  kv('config', d.config, ['port', 'bind', 'cookie_secure', 'trust_cert']);
  L.push(`config.env_set: ${Object.entries(d.config.env).filter(([, v]) => v).map(([k]) => k).join(' ') || '-'}`);
  L.push(`config.env_missing: ${Object.entries(d.config.env).filter(([, v]) => !v).map(([k]) => k).join(' ') || '-'}`);
  for (const k of ['log_dir_state', 'run_dir_state']) if (d.config[k]) L.push(`config.${k}: exists=${d.config[k].exists} writable=${d.config[k].writable} free_bytes=${val(d.config[k].free_bytes)}`);
  if (d.db.error) L.push(`db.error: ${d.db.error}${d.db.number ? ` (${d.db.number})` : ''}`);
  else {
    // the server's own version line and edition are not tokens; they are SQL Server's text, kept as they are
    L.push(`db.version: ${d.db.version}`); L.push(`db.edition: ${d.db.edition}`);
    L.push(`db.product_version: ${VERSION.test(String(d.db.product_version)) ? d.db.product_version : '?'}`);
    kv('db', d.db, ['collation', 'recovery', 'compat', 'rtt_ms', 'clock_skew_ms', 'data_bytes', 'log_bytes', 'express_used_pct', 'schema', 'admins_active', 'powers', 'rows']);
    if (d.db.access) L.push(`db.access: ${d.db.access.error ? val(deep(d.db.access)) : JSON.stringify(d.db.access)}`);   // made by siteSafePerm above
  }
  if (d.settings) L.push(`settings: ${Object.entries(d.settings).filter(([k]) => SAFE_SETTINGS.has(k)).map(([k, v]) => `${k}=${settingValue(k, v)}`).join(' ')}`);
  if (d.engine) {
    kv('engine', d.engine, ['running', 'pending', 'in_flight', 'heartbeat_age_s', 'lock']);
    if (d.engine.health) kv('engine.health', d.engine.health);
    if (d.engine.last_heartbeat) kv('engine.heartbeat', d.engine.last_heartbeat, ['at_utc', 'cycle_ms', 'sources_run', 'target_fail', 'collector_fail', 'skipped', 'restart_count']);
  }
  const hosts = new Map(); const hostId = h => { if (!h) return '-'; if (!hosts.has(h)) hosts.set(h, `host#${hosts.size + 1}`); return hosts.get(h); };
  for (const s of d.sources || []) {
    const st = s.stats;
    L.push(`source#${s.id}: ${code(s.type)} ${hostId(s.host)} enabled=${s.enabled} every=${s.interval_s}s timeout=${s.timeout_ms}ms secrets=${s.secrets.filter(x => x.set).length}/${s.secrets.length}`
      + (st ? ` runs=${st.runs} fails=${st.fails} last=${code(st.last_quality)}/${code(st.last_reason)} ${st.last_ms ?? '-'}ms at=${timeOr(st.last_utc)} last_ok=${timeOr(st.last_ok_utc)} overrun=${st.overrun_skips} abandoned=${st.abandoned}` : ''));
  }
  if (d.signals) kv('signals', d.signals);
  if (d.alerts) kv('alerts', d.alerts);
  for (const e of (d.events || []).slice(-100)) {
    if (!e || typeof e !== 'object') continue;
    const perms = {}; for (const k of ['checks', 'missing']) if (Array.isArray(e[k])) perms[k] = JSON.stringify(siteSafePerm(e[k], tableIds));
    const one = (k, v) => (perms[k] ? perms[k] : k === 'route' ? (ROUTE.test(String(v)) ? v : '?') : k === 'version' ? (VERSION.test(String(v)) ? v : '?') : val(deep(v)));
    L.push(`event: ${Object.entries(e).filter(([k]) => SAFE_EVENT_KEYS.has(k)).map(([k, v]) => `${k}=${one(k, v)}`).join(' ')}`);
  }
  return L.join('\n') + '\n';
}

// the last events of the log file (for --diagnose, which has no events of its own): the tail, parsed line by line
function logTail(file, n = 100) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size; const len = Math.min(size, 128 * 1024); const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').split('\n').slice(len < size ? 1 : 0).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-n);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

module.exports = { collect, shareText, dirState, logTail, ENV_NAMES };
