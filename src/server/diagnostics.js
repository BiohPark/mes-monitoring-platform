'use strict';
// Diagnostics for remote support (D1). The developer never sees the site: the site's administrator copies a SHARE text
// into a conversation. The share text is built from fields known to be safe (numbers, codes, our own names) — never by
// masking free text — so site names, addresses, accounts and paths cannot leak through it. The full view (names,
// hosts, paths) is only shown on the site's own screen.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sql, dbCertState, expressLimitBytes, checkSchema, migrationFiles, runtimePrivileges, runtimeObjectAccess } = require('./db');
const { adapters } = require('./collectors');
const { build } = require('./build-info');
const { inSea } = require('./assets');
const { verdict, finalizeLag } = require('./diag-rules');
const { isReason, isEventCode } = require('./reasons');
const { WAITS_FOR_HOLD } = require('./outbox');

const { LOOPBACK, validity } = require('./tlsconf');
const ENV_NAMES = ['MMP_DB_CA_FILE', 'MMP_DB_SERVER', 'MMP_DB_PORT', 'MMP_DB_NAME', 'MMP_DB_USER', 'MMP_DB_PASSWORD', 'MMP_DB_TRUST_CERT', 'MMP_PORT', 'MMP_HOST', 'MMP_HOSTS', 'MMP_TLS_PFX', 'MMP_TLS_PFX_PASSWORD', 'MMP_PLAIN_HTTP', 'MMP_PROXY', 'MMP_HSTS', 'MMP_LDAP_URL', 'MMP_LDAP_DOMAIN', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_MAX_FAILURES', 'MMP_LDAP_FAILURE_MINUTES', 'MMP_SECRETS_FILE', 'MMP_SETTINGS_FILE', 'MMP_LOG_DIR', 'MMP_RUN_DIR',
  'MMP_COOKIE_SECURE', 'MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_ADMIN_PASSWORD', 'MMP_MIGRATE_USER', 'MMP_MIGRATE_PASSWORD', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];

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
    express_used_pct: express && dataBytes != null ? Math.round(dataBytes / expressLimitBytes(info.product_version) * 1000) / 10 : null,
    now_utc: new Date(info.now_utc).toISOString(), ops: await opsFacts(pool) };
  if (light) return base;   // a migration holds the schema: table reads would wait on its locks
  const schema = await step(async () => { const c = await checkSchema(pool, migrationFiles()); return { applied: c.applied, pending: c.pending.map(f => f.version), problems: c.problems }; });
  // (asked before an upgrade too: a database of the release before 002 has no directory accounts, all are local)
  const admins_active = await step(async () => {
    const auth = (await pool.request().query("SELECT COL_LENGTH('dbo.app_user', 'auth') AS n")).recordset[0].n != null;
    return (await pool.request().query(`SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0${auth ? " AND auth = 'local'" : ''}`)).recordset[0].n;
  });
  const powers = await step(() => runtimePrivileges(pool));
  const access = await step(() => runtimeObjectAccess(pool));
  const rows = await step(async () => Object.fromEntries((await pool.request().query(`SELECT t.name, SUM(p.rows) AS n FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
      WHERE t.name IN ('sample_raw', 'sample_hourly', 'bucket_state', 'late_samples', 'state_transition', 'alert', 'audit_log', 'heartbeat') GROUP BY t.name`)).recordset.map(r => [r.name, Number(r.n)])), {});
  return { ...base, schema, admins_active, powers, access, rows };
}

// operating facts of the database (Q19, D2): each read on its own; a missing permission is a result, not a failure.
// System views only — nothing of ours, so this also runs while a migration holds the schema
const NO_PERMISSION = new Set([229, 297, 300, 916, 262]);
const denied = r => (r && r.error ? (NO_PERMISSION.has(r.number) ? 'no_permission' : r) : r);
const fileGrowth = f => (f.growth === 0 || Number(f.max_size) === 0 ? 'none' : f.is_percent_growth ? `pct${f.growth}` : f.growth * 8 < 1024 ? `kb${f.growth * 8}` : `mb${Math.round(f.growth * 8 / 1024)}`);
async function opsFacts(pool) {
  const q = async text => (await pool.request().query(text)).recordset;
  const one = (v, keep) => (v === null || v === undefined ? null : keep(v));
  const out = {};
  out.view_server_state = denied(await step(async () => one((await q("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') AS v"))[0].v, Number)));
  out.view_server_performance_state = denied(await step(async () => one((await q("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE') AS v"))[0].v, Number)));
  out.encrypted = denied(await step(async () => { const r = (await q('SELECT encrypt_option AS e FROM sys.dm_exec_connections WHERE session_id = @@SPID'))[0]; return r ? String(r.e).toUpperCase() : 'unknown'; }));
  out.options = await step(async () => { const r = (await q('SELECT recovery_model_desc AS recovery, log_reuse_wait_desc AS log_reuse_wait, is_auto_close_on AS auto_close, is_auto_shrink_on AS auto_shrink FROM sys.databases WHERE database_id = DB_ID()'))[0];
    return r ? { recovery: r.recovery, log_reuse_wait: r.log_reuse_wait, auto_close: !!r.auto_close, auto_shrink: !!r.auto_shrink } : null; });
  out.files = await step(async () => {
    const rows = await q("SELECT type_desc AS kind, size, max_size, growth, is_percent_growth FROM sys.database_files WHERE type_desc IN ('ROWS', 'LOG')");
    const by = {};
    for (const kind of ['ROWS', 'LOG']) {
      const fs2 = rows.filter(r => r.kind === kind); if (!fs2.length) continue;
      const growth = [...new Set(fs2.map(fileGrowth))];
      by[kind === 'ROWS' ? 'data' : 'log'] = { files: fs2.length, size_mb: Math.round(fs2.reduce((a, r) => a + Number(r.size), 0) * 8 / 1024),
        max_mb: fs2.some(r => Number(r.max_size) === -1) ? 'unlimited' : fs2.every(r => Number(r.max_size) === 0) ? 'fixed' : Math.round(fs2.reduce((a, r) => a + Number(r.max_size), 0) * 8 / 1024), growth: growth.length === 1 ? growth[0] : 'mixed' };
    }
    return by;
  });
  const vol = denied(await step(async () => (await q('SELECT MIN(v.available_bytes * 100.0 / NULLIF(v.total_bytes, 0)) AS pct FROM sys.database_files f CROSS APPLY sys.dm_os_volume_stats(DB_ID(), f.file_id) v'))[0].pct));
  out.volume_free_pct = vol != null && typeof vol !== 'object' && typeof vol !== 'string' ? Math.round(Number(vol) * 10) / 10 : vol;
  // backups of THIS database, by its GUID (kept by a rename; a database of the same name made earlier has another); the server's local
  // clock on both sides. Seen only with read access to msdb; a restore test is not something the history can show
  out.backup = denied(await step(async () => {
    const rows = await q(`SELECT b.type, DATEDIFF(hour, MAX(b.backup_finish_date), SYSDATETIME()) AS age_h FROM msdb.dbo.backupset b
      WHERE b.database_guid = (SELECT database_guid FROM sys.database_recovery_status WHERE database_id = DB_ID())
         OR ((SELECT database_guid FROM sys.database_recovery_status WHERE database_id = DB_ID()) IS NULL
             AND b.database_name = DB_NAME() AND b.database_creation_date = (SELECT create_date FROM sys.databases WHERE database_id = DB_ID()))
      GROUP BY b.type`);
    const age = t => { const r = rows.find(x => x.type === t); return r ? Number(r.age_h) : 'none'; };
    return { full: age('D'), diff: age('I'), log: age('L') };
  }));
  return out;
}

// timings the database keeps (D2): the cycle's length over 24 hours, late samples, how far finalize is
async function perfFacts(pool) {
  const out = {};
  out.cycle = await step(async () => {
    const r = (await pool.request().query(`SELECT COUNT(*) AS n, MAX(cycle_ms) AS mx,
        (SELECT TOP (1) PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY cycle_ms) OVER () FROM heartbeat WHERE at_utc >= DATEADD(hour, -24, SYSUTCDATETIME())) AS p50,
        (SELECT TOP (1) PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY cycle_ms) OVER () FROM heartbeat WHERE at_utc >= DATEADD(hour, -24, SYSUTCDATETIME())) AS p95
      FROM heartbeat WHERE at_utc >= DATEADD(hour, -24, SYSUTCDATETIME())`)).recordset[0];
    return { n: r.n, p50: r.p50 == null ? null : Math.round(r.p50), p95: r.p95 == null ? null : Math.round(r.p95), max: r.mx };
  });
  out.late_24h = await step(async () => (await pool.request().query('SELECT COUNT(*) AS n FROM late_samples WHERE received_utc >= DATEADD(hour, -24, SYSUTCDATETIME())')).recordset[0].n);
  // notifications (S-34): waiting to be sent and for how long, waiting for the end of a hold (not late), given up or skipped in the last day
  // (times written by the platform are compared with the platform's clock, like the heartbeat age — not the server's)
  out.outbox = await step(async () => {
    const r = (await pool.request().input('since', sql.DateTime2(3), new Date(Date.now() - 24 * 3600e3)).query(`SELECT
        (SELECT COUNT(*) FROM notify_outbox o WHERE o.state = 'pending' AND NOT ${WAITS_FOR_HOLD}) AS pending,
        (SELECT MIN(o.created_utc) FROM notify_outbox o WHERE o.state = 'pending' AND NOT ${WAITS_FOR_HOLD}) AS oldest,
        (SELECT COUNT(*) FROM notify_outbox o WHERE o.state = 'pending' AND ${WAITS_FOR_HOLD}) AS held,
        (SELECT COUNT(*) FROM notify_outbox WHERE state = 'failed' AND done_utc >= @since) AS failed_24h,
        (SELECT COUNT(*) FROM notify_outbox WHERE state = 'skipped' AND done_utc >= @since) AS skipped_24h`)).recordset[0];
    return { pending: r.pending, held: r.held, oldest_pending_s: r.oldest ? Math.max(0, Math.round((Date.now() - new Date(r.oldest).getTime()) / 1000)) : null, failed_24h: r.failed_24h, skipped_24h: r.skipped_24h };
  });
  return out;
}

// the full picture (site screen). lock: () => { state, at } from the running platform; engine, log: may be absent (--diagnose)
// tls: { mode, cert } and secrets: { source, count, ignored, shadowed } | { error } as main knows them
async function collect({ pool, engine = null, log = null, env = process.env, logDir = null, runDir = null, lock = null, startedMs = null, light = false, host = null, maintenance = null, tls = null, secrets = null, envFile = null, directory = null }) {
  const out = {
    at_utc: new Date().toISOString(),
    app: { ...build, sea: inSea, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, pid: process.pid,
      uptime_s: Math.round(process.uptime()), started_utc: startedMs ? new Date(startedMs).toISOString() : null, restart_count: engine ? engine.restartCount : null },
    config: {
      env: Object.fromEntries(ENV_NAMES.map(n => [n, env[n] != null && env[n] !== ''])),
      port: Number(env.MMP_PORT || 8480), bind: !env.MMP_HOST || LOOPBACK.test(env.MMP_HOST) ? 'loopback' : env.MMP_HOST === '0.0.0.0' || env.MMP_HOST === '::' ? 'all' : 'address',
      cookie_secure: env.MMP_COOKIE_SECURE === '1', trust_cert: env.MMP_DB_TRUST_CERT === '1', db_cert: dbCertState(env),
      tls: tls ? { mode: tls.mode, ...(tls.reason ? { reason: tls.reason } : {}), cert: tls.cert ? { ...tls.cert, ...validity(tls.cert) } : null } : null, secrets,
      // where the settings come from (C1): the settings file, or the environment
      directory: directory || null,
      env_file: envFile ? (envFile.error ? { error: envFile.error, reason: envFile.reason, line: envFile.line } : { source: envFile.source, names: envFile.names, shadowed: envFile.shadowed || [] }) : null,
      log_dir: logDir, log_dir_state: logDir ? dirState(logDir) : null, run_dir: runDir, run_dir_state: runDir ? dirState(runDir) : null,
    },
    db: pool ? await step(() => dbFacts(pool, { light })) : { error: 'no_connection' },
    host,
  };
  const done = () => { out.finalize = finalizeLag(out); out.verdict = verdict(out); return out; };
  // what the platform itself remembers needs no database: with the database away it is what tells since when and why
  out.events = log && log.recent ? log.recent() : [];
  if (!pool || out.db.error || light) return done();
  const setRows = await step(async () => (await pool.request().query('SELECT [key], value, updated_utc FROM setting')).recordset, []);
  const set = Object.fromEntries(setRows.map(r => [r.key, r.value]));
  out.settings = set;
  // finalize_pending_utc holds the hour being finalized; when that started is the row's write time
  const pend = setRows.find(r => r.key === 'finalize_pending_utc' && r.value);
  out.finalize_pending_since_utc = pend && pend.updated_utc ? new Date(pend.updated_utc).toISOString() : null;
  const hb = await step(async () => (await pool.request().query('SELECT TOP (1) at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, restart_count FROM heartbeat ORDER BY id DESC')).recordset[0] || null);
  out.engine = {
    running: engine ? !engine.stopped : null, health: engine ? { ...engine.health } : null, pending: engine ? engine.pendingCount : null, in_flight: engine ? engine.running.size : null,
    last_heartbeat: hb, heartbeat_age_s: hb && hb.at_utc ? Math.round((Date.now() - new Date(hb.at_utc).getTime()) / 1000) : null,
    lock: lock ? lock() : null,
    perf: engine && engine.perf ? engine.perf.summary() : null,
  };
  out.maintenance = maintenance ? maintenance() : null;
  out.perf_db = await perfFacts(pool);
  const srcs = await step(async () => (await pool.request().query('SELECT id, source_type, name, enabled, interval_s, timeout_ms, config_json, secret_env_names FROM source ORDER BY id')).recordset, []);
  out.sources = srcs.map(s => {
    let cfg = {}; try { cfg = JSON.parse(s.config_json || '{}'); } catch { /* shown as is */ }
    const names = (s.secret_env_names || '').split(',').map(x => x.trim()).filter(Boolean);
    return { id: s.id, type: s.source_type, unsupported: !adapters.has(s.source_type), name: s.name, host: hostOf(cfg), enabled: !!s.enabled, interval_s: s.interval_s, timeout_ms: s.timeout_ms,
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
    const r = (await pool.request().query("SELECT status, severity, reason_code, COUNT(*) AS n FROM alert WHERE status <> 'resolved' GROUP BY status, severity, reason_code")).recordset;
    return { unresolved: r.reduce((a, x) => a + x.n, 0), by_reason: Object.fromEntries(r.map(x => [`${x.status}:${x.severity}:${x.reason_code || 'none'}`, x.n])) };
  });
  return done();
}

// --- share text: only safe fields; names become numbers
const SAFE_EVENT_KEYS = new Set(['at', 'event', 'line', 'code', 'kind', 'attempts', 'number', 'attempt', 'count', 'ms', 'reason', 'exit', 'version', 'signal_id', 'source_id', 'alert_id', 'restart_count', 'startup_ms', 'sea',
  'pending_dropped', 'abandoned', 'route', 'applied', 'pending', 'checks', 'missing', 'problems', 'hours', 'rows', 'deleted', 'local_date', 'port', 'servers', 'sent', 'seconds']);
const SAFE_SETTINGS = new Set(['cycle_s', 'self_stale_s', 'raw_days', 'hourly_days', 'heartbeat_days', 'retention_hour_local', 'retention_batch', 'display_tz', 'buffer_max', 'collect_max',
  'accept_hours', 'finalized_before_utc', 'finalize_pending_utc', 'engine_generation', 'last_purge_local_date', 'stopped_utc', 'hourly_purged_before_utc']);
const val = v => (v == null ? '-' : typeof v === 'object' ? JSON.stringify(v) : String(v));
// values: the share text keeps a value only when it has the form of what we produce — a code (letters, digits, "_"; no
// dot, slash, colon or "@", so never a URL, address, path, account or host name), a number, a time. Anything else,
// whoever wrote it (a setting, a code written into the database by hand, a log line), becomes "?". Fields with a
// known source and form (our version, SQL Server's own properties, the time zone) have their own rule.
const CODE = /^[A-Za-z0-9][A-Za-z0-9_]{0,63}$/;
const TIME = /^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d{1,7})?)?Z?)?$/;
const NUM = /^-?\d{1,15}(\.\d{1,6})?$/;
const ALERT_STATUS = ['open', 'ack', 'resolved']; const ALERT_SEVERITY = ['red', 'unknown'];
const word = (list, v) => (list.includes(v) ? v : '?');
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
function shareText(d, { events = 100 } = {}) {
  const tableIds = new Map();
  if (d.db && d.db.access && !d.db.access.error) d = { ...d, db: { ...d.db, access: { missing: siteSafePerm(d.db.access.missing, tableIds), denied: siteSafePerm(d.db.access.denied, tableIds) } } };
  const L = [`MMP diagnostics ${d.at_utc}`];
  const kv = (prefix, o, keys) => { for (const k of keys || Object.keys(o || {})) if (o && k in o) L.push(`${prefix}.${k}: ${val(deep(o[k]))}`); };
  // stored reason codes: only ours or the failure map's (reasons.js says why a shape test is not enough here)
  // counts under a key that became "?" add up instead of overwriting each other
  const tally = (o, keyOf) => { const t = {}; for (const [k, n] of Object.entries(o || {})) { const kk = keyOf(k); t[kk] = (t[kk] || 0) + (Number(n) || 0); } return t; };
  const reason = v => (v == null ? '-' : isReason(v) ? String(v) : '?');
  const errCode = v => (v == null ? '-' : isEventCode(v) ? String(v) : '?');
  if (Array.isArray(d.verdict)) for (const lv of ['fail', 'warn', 'info']) L.push(`verdict.${lv}: ${d.verdict.filter(x => x.level === lv).map(x => code(x.code)).join(' ') || '-'}`);
  kv('app', d.app, ['commit', 'dirty', 'built_utc', 'sea', 'uptime_s', 'started_utc', 'restart_count']);
  L.push(`app.version: ${VERSION.test(String(d.app.version)) ? d.app.version : '?'}`); L.push(`app.node: ${VERSION.test(String(d.app.node).replace(/^v/, '')) ? d.app.node : '?'}`);
  if (d.app.os) L.push(`app.os: ${d.app.os}`);   // os.type() release arch: no host name
  kv('config', d.config, ['port', 'bind', 'cookie_secure', 'trust_cert', 'db_cert']);
  // the certificate's names and the collectors' variable names are the site's: counted, not printed
  if (d.config.tls) { const c = d.config.tls.cert; L.push(`tls.mode: ${code(d.config.tls.mode)}`); if (d.config.tls.reason) L.push(`tls.reason: ${errCode(d.config.tls.reason)}`); if (c) L.push(`tls.cert: days_left=${val(c.days_left)} self_signed=${!!c.self_signed} names=${(c.dns || []).length + (c.ips || []).length}`); }
  if (d.config.secrets) { const s = d.config.secrets; L.push(s.error ? `secrets.error: ${code(s.error)}` : `secrets.source: ${code(s.source)}`); if (!s.error) { L.push(`secrets.count: ${val(s.count)}`); L.push(`secrets.ignored: ${val(s.ignored)}`); L.push(`secrets.shadowed: ${(s.shadowed || []).length}`); } }
  if (d.config.env_file) { const f = d.config.env_file; L.push(f.error ? `config.env_file_error: ${code(f.error)} ${code(f.reason)}${f.line ? ` line=${val(f.line)}` : ''}` : `config.source: ${code(f.source)}`); if (!f.error) { L.push(`config.env_file_names: ${val(f.names)}`); L.push(`config.env_shadowed: ${(f.shadowed || []).length}`); } }
  // the directory's servers by their place in the setting: our words only
  if (d.config.directory) { const x = d.config.directory; L.push(`directory: ${code(x.state)}${x.reason ? ` ${errCode(x.reason)}` : ''}${x.servers ? ` servers=${val(x.servers)}` : ''}`); (x.probe || []).forEach((p, i) => L.push(`directory.server_${i + 1}: ${String(p).split(' ').map(errCode).join(' ')}`)); }
  L.push(`config.env_set: ${Object.entries(d.config.env).filter(([, v]) => v).map(([k]) => k).join(' ') || '-'}`);
  L.push(`config.env_missing: ${Object.entries(d.config.env).filter(([, v]) => !v).map(([k]) => k).join(' ') || '-'}`);
  for (const k of ['log_dir_state', 'run_dir_state']) if (d.config[k]) L.push(`config.${k}: exists=${d.config[k].exists} writable=${d.config[k].writable} free_bytes=${val(d.config[k].free_bytes)}`);
  if (d.host) {
    const h = d.host;
    L.push(`host.platform: ${code(h.platform)}`); L.push(`host.checked_utc: ${timeOr(h.checked_utc)}`); L.push(`host.active: ${!!h.active}`);
    L.push(`host.os_tz: ${h.os_tz ? zone(h.os_tz) : '-'}`); L.push(`host.session: ${code(h.session)}`);
    L.push(`host.exe_sha256: ${/^[0-9a-f]{64}$/.test(String(h.exe_sha256)) ? h.exe_sha256 : '-'}`); L.push(`host.motw_zone: ${code(h.motw_zone)}`);
    if (h.ps) kv('host.ps', h.ps, ['run', 'exit', 'ms', 'complete', 'last_step', 'ps_language', 'integrity', 'session_id', 'dpapi_load', 'dpapi_current_user', 'dpapi_local_machine', 'users_can_write_exe', 'users_can_write_dir']);
  }
  if (d.db.error) L.push(`db.error: ${errCode(d.db.error)}${d.db.number ? ` (${errCode(d.db.number)})` : ''}`);
  else {
    // the server's own version line and edition are not tokens; they are SQL Server's text, kept as they are
    L.push(`db.version: ${d.db.version}`); L.push(`db.edition: ${d.db.edition}`);
    L.push(`db.product_version: ${VERSION.test(String(d.db.product_version)) ? d.db.product_version : '?'}`);
    kv('db', d.db, ['collation', 'recovery', 'compat', 'rtt_ms', 'clock_skew_ms', 'data_bytes', 'log_bytes', 'express_used_pct', 'now_utc', 'schema', 'admins_active', 'powers', 'rows']);
    if (d.db.ops) kv('db.ops', d.db.ops);
    if (d.db.access) L.push(`db.access: ${d.db.access.error ? val(deep(d.db.access)) : JSON.stringify(d.db.access)}`);   // made by siteSafePerm above
  }
  if (d.settings) L.push(`settings: ${Object.entries(d.settings).filter(([k]) => SAFE_SETTINGS.has(k)).map(([k, v]) => `${k}=${settingValue(k, v)}`).join(' ')}`);
  if (d.engine) {
    kv('engine', d.engine, ['running', 'pending', 'in_flight', 'heartbeat_age_s', 'lock']);
    if (d.engine.health) kv('engine.health', d.engine.health);
    if (d.engine.perf) { const { failed, ...rest } = d.engine.perf; kv('engine.perf', rest); L.push(`engine.perf.failed: ${JSON.stringify(tally(failed, errCode))}`); }
    if (d.engine.last_heartbeat) kv('engine.heartbeat', d.engine.last_heartbeat, ['at_utc', 'cycle_ms', 'sources_run', 'target_fail', 'collector_fail', 'skipped', 'restart_count']);
  }
  const hosts = new Map(); const hostId = h => { if (!h) return '-'; if (!hosts.has(h)) hosts.set(h, `host#${hosts.size + 1}`); return hosts.get(h); };
  for (const s of d.sources || []) {
    const st = s.stats;
    L.push(`source#${s.id}: ${code(s.type)}${s.unsupported ? ' source_unsupported' : ''} ${hostId(s.host)} enabled=${s.enabled} every=${s.interval_s}s timeout=${s.timeout_ms}ms secrets=${s.secrets.filter(x => x.set).length}/${s.secrets.length}`
      + (st ? ` runs=${st.runs} fails=${st.fails} last=${code(st.last_quality)}/${reason(st.last_reason)} ${st.last_ms ?? '-'}ms at=${timeOr(st.last_utc)} last_ok=${timeOr(st.last_ok_utc)} overrun=${st.overrun_skips} queue=${st.queue_skips ?? 0} abandoned=${st.abandoned}` : ''));
  }
  if (d.perf_db) kv('perf', d.perf_db);
  if (d.perf_db && d.perf_db.outbox && !d.perf_db.outbox.error) kv('outbox', d.perf_db.outbox, ['pending', 'held', 'oldest_pending_s', 'failed_24h', 'skipped_24h']);
  if (d.engine && d.engine.health && d.engine.health.gate) kv('engine.gate', d.engine.health.gate, ['max', 'running', 'queued', 'abandoned']);
  if (d.finalize) kv('finalize', d.finalize);
  if (d.maintenance) kv('maintenance', d.maintenance);
  if (d.signals && !d.signals.error) {
    L.push(`signals.by_state: ${val(deep(d.signals.by_state))}`);
    L.push(`signals.gray_reasons: ${JSON.stringify(tally(d.signals.gray_reasons, k => (k === 'none' ? 'none' : reason(k))))}`);
  } else if (d.signals) kv('signals', d.signals);
  if (d.alerts && !d.alerts.error) {
    L.push(`alerts.unresolved: ${val(d.alerts.unresolved)}`);
    L.push(`alerts.by_reason: ${JSON.stringify(tally(d.alerts.by_reason, k => { const [st, sev, ...rest] = k.split(':'); const r = rest.join(':'); return `${word(ALERT_STATUS, st)}:${word(ALERT_SEVERITY, sev)}:${r === 'none' ? 'none' : reason(r)}`; }))}`);
  } else if (d.alerts) kv('alerts', d.alerts);
  for (const e of (d.events || []).slice(-events)) {
    if (!e || typeof e !== 'object') continue;
    const perms = {}; for (const k of ['checks', 'missing']) if (Array.isArray(e[k])) perms[k] = JSON.stringify(siteSafePerm(e[k], tableIds));
    const one = (k, v) => (perms[k] ? perms[k] : k === 'code' || k === 'reason' ? errCode(v) : k === 'route' ? (ROUTE.test(String(v)) ? v : '?') : k === 'version' ? (VERSION.test(String(v)) ? v : '?') : val(deep(v)));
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
