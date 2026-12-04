'use strict';
// sql_scan adapter: one read-only query -> numbers (named columns of the first row) + row_count.
// Guardrails: statement check (SELECT/WITH only), read-only intent, query timeout, row and size caps.
const sql = require('mssql');
const { envErrors, readEnv } = require('./creds');

const DENY = /\b(insert|update|delete|merge|exec|execute|drop|alter|create|truncate|grant|revoke|deny|dbcc|backup|restore|shutdown|kill|openrowset|opendatasource|openquery|bulk|waitfor|use|declare|set|into|reconfigure)\b|\bxp_|\bsp_/i;

function stripComments(q) { return String(q || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' '); }
function stripStrings(q) { return q.replace(/'(?:[^']|'')*'/g, "''").replace(/\[(?:[^\]]|\]\])*\]/g, '[x]'); }

// Returns null when the statement is allowed, otherwise a short reason.
function guard(query) {
  const q = stripStrings(stripComments(query)).trim().replace(/;\s*$/, '');
  if (!q) return 'empty query';
  if (!/^(select|with)\b/i.test(q)) return 'only SELECT or WITH statements';
  if (q.includes(';')) return 'one statement only';
  if (DENY.test(q)) return 'statement contains a write or control keyword';
  return null;
}

function validate(cfg) {
  const errs = [];
  if (!cfg.server) errs.push('server is required');
  if (!cfg.database) errs.push('database is required');
  if (!cfg.user_env || !cfg.password_env) errs.push('user_env and password_env (environment variable names) are required');
  errs.push(...envErrors(cfg));
  const g = guard(cfg.query);
  if (g) errs.push(`query: ${g}`);
  for (const [m, col] of Object.entries(cfg.values || {})) if (!/^[A-Za-z0-9_]+$/.test(m) || typeof col !== 'string' || !col) errs.push(`value "${m}" must name a result column`);
  return errs;
}

function failReason(e) {
  const n = e && (e.number || (e.originalError && e.originalError.number) || (e.originalError && e.originalError.info && e.originalError.info.number));
  if (n === 18456 || n === 4060 || n === 18452) return 'sql_login_fail';
  if (n === 229 || n === 230 || n === 297 || n === 300 || n === 262) return 'sql_permission';
  if (n === 102 || n === 156 || n === 207 || n === 208 || n === 2812 || n === 4104 || n === 1038 || n === 105) return 'sql_syntax';
  const c = (e && e.code) || '';
  if (c === 'ELOGIN') return 'sql_login_fail';
  if (c === 'ETIMEOUT' && e.name === 'RequestError') return 'sql_query_timeout';
  if (c === 'ETIMEOUT' || c === 'ESOCKET' || c === 'ECONNCLOSED' || c === 'EINSTLOOKUP' || c === 'ECONNREFUSED') return 'sql_conn_fail';
  if (e && e.name === 'ConnectionError') return 'sql_conn_fail';
  if (e && e.name === 'RequestError') return 'sql_syntax';
  return 'plat_adapter_error';
}

const textSizeFor = maxBytes => Math.min(2147483647, Math.max(1024, Number(maxBytes) || 1048576) + 1);
// A text or binary value at least half the TEXTSIZE cap may have been cut on the server (nvarchar counts 2 bytes a
// character). A measured column is never that long, so such a value is reported as cut instead of being read as a number.
const maybeCut = (v, textsize) => (typeof v === 'string' && v.length * 2 >= textsize - 1) || (Buffer.isBuffer(v) && v.length >= textsize - 1);

async function collect(cfg, ctx) {
  const env = ctx.env || process.env;
  const fail = (reason_code, quality = 'collector_fail') => [{ metric: '*', value: null, quality, reason_code }];
  const g = guard(cfg.query);
  if (g) return fail('sql_guard_reject');
  const cred = readEnv(env, [cfg.user_env, cfg.password_env]);
  if (cred.reason) return fail(cred.reason);
  const [user, password] = cred.values;
  if (ctx.signal && ctx.signal.aborted) return fail('plat_adapter_error');
  const pool = new sql.ConnectionPool({
    server: cfg.server, port: Number(cfg.port || 1433), database: cfg.database, user, password,
    options: { encrypt: cfg.encrypt !== false, trustServerCertificate: !!cfg.trust_cert, readOnlyIntent: true, appName: 'ems-monitor' },
    pool: { max: 1, min: 0 }, connectionTimeout: ctx.timeout_ms, requestTimeout: ctx.timeout_ms,
  });
  pool.on('error', () => {});
  let req = null;
  const onAbort = () => { if (req) req.cancel(); pool.close().catch(() => {}); };   // engine deadline: stop the query, not just stop waiting
  if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await pool.connect();
    const textsize = textSizeFor(ctx.max_bytes);
    const rows = await new Promise((resolve, reject) => {
      req = new sql.Request(pool);
      req.stream = true;
      const got = []; let bytes = 0; let cut = null;
      req.on('row', r => {
        if (cut) return;
        bytes += Buffer.byteLength(JSON.stringify(r), 'utf8');
        if (got.length >= ctx.max_rows) cut = 'sql_row_limit';
        else if (bytes > ctx.max_bytes) cut = 'sql_row_limit';
        else got.push(r);
        if (cut) req.cancel();
      });
      req.on('error', e => { if (!cut) reject(e); });
      req.on('done', () => (cut ? reject(Object.assign(new Error('cut'), { ems_reason: cut })) : resolve(got)));
      // TEXTSIZE caps every (n)varchar(max)/varbinary(max) value on the server, so one huge value never reaches memory whole
      req.query(`SET TEXTSIZE ${textsize};\n${cfg.query}`);
    });
    const out = [{ metric: 'row_count', value: rows.length, quality: 'ok' }];
    const first = rows[0] || {};
    for (const [m, col] of Object.entries(cfg.values || {})) {
      if (maybeCut(first[col], textsize)) { out.push({ metric: m, value: null, quality: 'collector_fail', reason_code: 'sql_value_truncated' }); continue; }
      const v = first[col] == null ? NaN : Number(first[col]);
      out.push(Number.isFinite(v) ? { metric: m, value: v, quality: 'ok' } : { metric: m, value: null, quality: 'collector_fail', reason_code: 'sql_result_shape' });
    }
    return out;
  } catch (e) {
    if (e.ems_reason) return fail(e.ems_reason);
    return fail(failReason(e));   // the classifier decides target vs collector; this is only the reason code
  } finally {
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    pool.close().catch(() => {});
  }
}

module.exports = { textSizeFor, type: 'sql_scan', validate, collect, guard, failReason };
