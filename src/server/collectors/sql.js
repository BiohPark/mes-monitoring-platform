'use strict';
// sql_scan adapter: one read-only query -> numbers (named columns of the first row, or of every row when `instance_column`
// says which column tells the rows apart: a drive, a queue, a line) + row_count.
// Guardrails: statement check (SELECT/WITH only), read-only intent, query timeout, row and size caps.
const sql = require('mssql');
const iconv = require('iconv-lite');
const { envErrors, readEnv } = require('./creds');
const { instanceKey, instanceError } = require('../services');

// Words of a statement that writes, controls, or reaches outside the database. A word is what the server reads as one:
// USE여부 and SP_QTY are column names, the delete of "1delete" is a keyword.
const DENY = new Set(('insert update delete merge exec execute drop alter create truncate grant revoke deny dbcc backup restore shutdown kill openrowset opendatasource '
  + 'openquery bulk waitfor use declare set into reconfigure writetext updatetext receive send checkpoint disable enable while goto raiserror throw revert openxml begin '
  + 'commit rollback save print readtext lineno return if setuser open close deallocate conversation add').split(' '));
// Functions that read files of the server with the server's own account: quoted or not, the name is the same function.
const FILES = new Set('fn_xe_file_target_read_file fn_trace_gettable fn_get_audit_file fn_get_audit_file_v2'.split(' '));
// A SELECT that holds what it reads against the ones that write it: allowed to a read-only login, and felt by the business.
const LOCKS = new Set('tablock tablockx xlock updlock holdlock serializable repeatableread readcommittedlock paglock rowlock'.split(' '));
const HINTS = new Set([...LOCKS, ...'nolock readuncommitted readcommitted readpast snapshot nowait noexpand forceseek forcescan index'.split(' ')]);
// Only where a hint stands — anywhere in WITH (…), in other parentheses between commas or other hints (FROM t (HOLDLOCK) is
// one without WITH). Elsewhere it is a word like any other: AS rowlock. (COUNT(rowlock) looks like the second: [rowlock].)
function lockHint(w) {
  const open = [];   // the parentheses we are in: is it a WITH (…)
  for (const [i, x] of w.entries()) {
    if (x === '(') open.push(w[i - 1] === 'with'); else if (x === ')') open.pop();
    else if (open.length && LOCKS.has(x) && (open.at(-1) || ((['(', ',', ')'].includes(w[i - 1]) || HINTS.has(w[i - 1])) && ([')', ','].includes(w[i + 1]) || HINTS.has(w[i + 1]))))) return true;
  }
  return false;
}

// One pass over the text, as the server reads it: a comment marker inside a string is text and a quote inside a comment
// is comment, so neither can hide the other. Strings become '', quoted names [x] (but one of FILES, which stays readable), comments a
// space (block comments nest in T-SQL). null: something is left open (the server would read the rest differently from us).
function plain(query) {
  const q = String(query ?? ''); let out = ''; let i = 0;
  while (i < q.length) {
    const c = q[i]; const d = q[i + 1];
    if (c === '-' && d === '-') { while (i < q.length && q[i] !== '\n' && q[i] !== '\r') i++; out += ' '; continue; }   // a line comment ends at CR or LF
    if (c === '/' && d === '*') {
      let depth = 1; i += 2;
      while (i < q.length && depth) { if (q[i] === '/' && q[i + 1] === '*') { depth++; i += 2; } else if (q[i] === '*' && q[i + 1] === '/') { depth--; i += 2; } else i++; }
      if (depth) return null;
      out += ' '; continue;
    }
    if (c === "'" || c === '"' || c === '[') {
      const end = c === '[' ? ']' : c; i++; const from = i;
      for (;;) {
        if (i >= q.length) return null;
        if (q[i] === end) { if (q[i + 1] === end) { i += 2; continue; } i++; break; }
        i++;
      }
      const name = q.slice(from, i - 1).toLowerCase();
      out += c === "'" ? "''" : FILES.has(name) ? ` ${name} ` : '[x]'; continue;
    }
    out += c; i++;
  }
  return out;
}

// the words and marks of a text that went through plain(), in small letters ('[x]' is any quoted name)
const TOKEN = /\[x\]|[\p{L}_#@$][\p{L}\p{N}\p{M}_#@$]*|\p{N}+|\S/gu;
const isName = w => w === '[x]' || /^[\p{L}_#@$]/u.test(w || '');
const XML_METHOD = new Set(['value', 'query', 'nodes', 'exist']);
// server.database.schema.table (parts may be left out: srv..t has three dots all the same): another server, reached with
// whatever rights the link has there. A column written with all four parts looks the same: an alias says it shorter.
// (schema.table.column.value('…') is a method of an xml column: its first argument is always written out as a text)
function fourParts(w) {
  for (let i = 0; i < w.length; i++) {
    if (!isName(w[i]) || w[i + 1] !== '.' || w[i - 1] === '.') continue;
    let j = i; let dots = 0;
    while (w[j + 1] === '.') { dots++; j++; if (isName(w[j + 1])) j++; }
    const method = dots === 3 && XML_METHOD.has(w[j]) && w[j + 1] === '(' && w[w[j + 2] === 'n' ? j + 3 : j + 2] === "'";
    if (dots >= 3 && !method) return true;
  }
  return false;
}
// T-SQL needs no semicolon between two statements: outside parentheses there is one SELECT, or more joined by UNION and the like.
function secondSelect(w) {
  let depth = 0; let seen = false;
  for (const [i, x] of w.entries()) {
    if (x === '(') depth++; else if (x === ')') depth--;
    else if (x === 'select' && depth === 0) {
      const before = w[i - 1] === 'all' ? w[i - 2] : w[i - 1];
      if (seen && !['union', 'except', 'intersect'].includes(before)) return true;
      seen = true;
    }
  }
  return false;
}

// Returns null when the statement is allowed, otherwise a short reason. A guard against mistakes, not the guarantee:
// that is the collecting login having read permissions only (docs/operations.md).
function guard(query) {
  if (typeof query !== 'string') return 'empty query';
  const p = plain(query);
  if (p == null) return 'unterminated string, name or comment';
  // (what the server makes of a character nobody sees is not for us to guess)
  if (/[^\P{C}\t\r\n]/u.test(p)) return 'an invisible character outside a string';
  const w = (p.toLowerCase().match(TOKEN) || []);
  while (w[0] === ';') w.shift();   // (;WITH … is how many write it)
  while (w.at(-1) === ';') w.pop();
  if (!w.length) return 'empty query';
  if (w[0] !== 'select' && w[0] !== 'with') return 'only SELECT or WITH statements';
  if (w.includes(';') || secondSelect(w)) return 'one statement only';
  if (w.some((x, i) => DENY.has(x) || FILES.has(x) || x.startsWith('xp_') || (x === 'next' && w[i + 1] === 'value' && w[i + 2] === 'for'))) return 'statement contains a write or control keyword';
  if (lockHint(w)) return 'a lock hint would hold the rows the business writes';
  if (fourParts(w)) return 'a name of four parts reaches another server (for a column, give the table an alias)';
  return null;
}

const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);
function validate(cfg) {
  if (!isObj(cfg)) return ['config must be an object'];
  const errs = [];
  if (!cfg.server || typeof cfg.server !== 'string') errs.push('server is required');
  if (!cfg.database || typeof cfg.database !== 'string') errs.push('database is required');
  // (a port saved as text of digits still collects: the collector reads it as a number)
  if (cfg.port != null && !((Number.isInteger(cfg.port) || (typeof cfg.port === 'string' && /^\d{1,5}$/.test(cfg.port))) && Number(cfg.port) >= 1 && Number(cfg.port) <= 65535)) errs.push('port must be 1..65535');
  if (!cfg.user_env) errs.push('user_env (an environment variable name) is required');
  if (!cfg.password_env) errs.push('password_env (an environment variable name) is required');
  errs.push(...envErrors(cfg));
  const g = guard(cfg.query);
  if (g) errs.push(`query: ${g}`);
  if (cfg.encrypt != null && cfg.encrypt !== true) errs.push('encrypt cannot be switched off (the connection is always encrypted; a self-signed server certificate needs trust_cert: true)');
  if (cfg.values != null && !isObj(cfg.values)) errs.push('values must be an object');
  else for (const [m, col] of Object.entries(cfg.values || {})) if (!/^[A-Za-z0-9_]+$/.test(m) || typeof col !== 'string' || !col) errs.push(`value "${m}" must name a result column`);
  if (cfg.instance_column != null) {
    if (typeof cfg.instance_column !== 'string' || !cfg.instance_column.trim() || cfg.instance_column.length > 128) errs.push('instance_column must name a result column');
    // (the count of the rows is the whole answer's; a column of that name would be another number for each row)
    if (isObj(cfg.values) && Object.hasOwn(cfg.values, 'row_count')) errs.push('value "row_count" is the number of rows when instance_column is set: give the column another name');
  }
  return errs;
}
// the read-only rule of a test collection (a draft is run only when this is null)
// (null for a configuration that is not well formed: validation names that)
const readOnly = cfg => (isObj(cfg) && typeof cfg.query === 'string' && cfg.query.trim() ? guard(cfg.query) : null);

const NO_PERMISSION = 'MMP_NO_PERMISSION';
function failReason(e) {
  const n = e && (e.number || (e.originalError && e.originalError.number) || (e.originalError && e.originalError.info && e.originalError.info.number));
  if (n === 18456 || n === 4060 || n === 18452) return 'sql_login_fail';
  if (n === 229 || n === 230 || n === 297 || n === 300 || n === 262) return 'sql_permission';
  if (n === 245 && String(e.message).includes(NO_PERMISSION)) return 'sql_permission';   // a preset that found its right missing (presets.js)
  if (n === 1222 || n === 1205) return 'sql_blocked';   // LOCK_TIMEOUT below ran out; the victim of a deadlock
  if (n === 102 || n === 156 || n === 207 || n === 208 || n === 2812 || n === 4104 || n === 1038 || n === 105) return 'sql_syntax';
  const c = (e && e.code) || '';
  if (c === 'ELOGIN') return 'sql_login_fail';
  if (c === 'ETIMEOUT' && e.name === 'RequestError') return 'sql_query_timeout';
  if (c === 'ETIMEOUT' || c === 'ESOCKET' || c === 'ECONNCLOSED' || c === 'EINSTLOOKUP' || c === 'ECONNREFUSED') return 'sql_conn_fail';
  if (e && e.name === 'ConnectionError') return 'sql_conn_fail';
  if (e && e.name === 'RequestError') return 'sql_syntax';
  return 'plat_adapter_error';
}

// A measured value: a finite number, a numeric string (decimal and bigint columns arrive as text), or a bit (1/0).
// Null, an empty or blank string, text, dates and binary are not measurements (C4) — Number('') is 0 and a date is its
// milliseconds, neither of which the query meant.
function numberOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (typeof v === 'string' && /^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
}

const textSizeFor = maxBytes => Math.min(2147483647, Math.max(1024, Number(maxBytes) || 1048576) + 1);
// TEXTSIZE cuts only (n)varchar(max), varbinary(max), text, ntext and image values on the server. A measured value is
// reported as cut when its size on the server reaches the cap, counted in the column's own unit: nvarchar/ntext 2 bytes a
// UTF-16 unit, binary 1 byte. varchar/text bytes depend on the column's code page: all-ASCII text is 1 byte a character in
// every code page; other text is re-encoded in the code page the server reports for that column (see codePageOf), and
// counted at the widest (4 bytes a character) only when the server cannot tell. A cut in a multi-byte code page can drop a
// partial character, hence the slack.
const MAX_LEN = 65535;   // the length the driver reports for a (max) column
const isAscii = str => { for (let i = 0; i < str.length; i++) if (str.charCodeAt(i) >= 0x80) return false; return true; };
const SINGLE_BYTE = new Set([437, 850, 874, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258]);
function encodedBytes(str, codePage) {
  if (codePage === 65001) return { bytes: Buffer.byteLength(str, 'utf8'), slack: 4 };
  if (SINGLE_BYTE.has(codePage)) return { bytes: str.length, slack: 1 };   // every character the server sent is one byte
  if (codePage && iconv.encodingExists(`cp${codePage}`)) return { bytes: iconv.encode(str, `cp${codePage}`).length, slack: 2 };
  return null;
}
function serverSize(v, col, codePage) {
  if (v == null || (typeof v !== 'string' && !Buffer.isBuffer(v))) return null;
  const t = col && col.type;
  if (!t) return Buffer.isBuffer(v) ? { bytes: v.length, slack: 1 } : { bytes: v.length * 4, slack: 4 };   // no column info: widest unit
  const max = col.length === MAX_LEN;
  if (t === sql.NText || (t === sql.NVarChar && max)) return { bytes: String(v).length * 2, slack: 1 };
  if (t === sql.Image || (t === sql.VarBinary && max)) return { bytes: v.length, slack: 1 };
  if (t === sql.Text || (t === sql.VarChar && max)) {
    const str = String(v);
    if (isAscii(str)) return { bytes: str.length, slack: 1 };
    return encodedBytes(str, codePage) || { bytes: str.length * 4, slack: 4 };
  }
  return null;
}
const maybeCut = (v, col, textsize, codePage) => { const z = serverSize(v, col, codePage); return !!z && z.bytes >= textsize - z.slack; };
// Only a non-ASCII varchar/text value whose widest size reaches the cap needs the column's code page from the server.
const needsCodePage = (v, col, textsize) => typeof v === 'string' && !!col && (col.type === sql.Text || (col.type === sql.VarChar && col.length === MAX_LEN))
  && !isAscii(v) && v.length * 4 >= textsize - 4;
// The code page of one result column, as the server describes the query (the query is not run again). null when the server
// cannot describe it (temporary tables, dynamic SQL) — the caller then counts at the widest.
// track(r) hands the request to the caller's abort handler, so the engine deadline cancels this lookup like the main query.
async function codePageOf(pool, query, column, track = () => {}) {
  try {
    const req = new sql.Request(pool);
    track(req);
    const r = await req.input('q', sql.NVarChar(sql.MAX), query).input('c', sql.NVarChar(128), column)
      .query("SELECT TOP 1 CONVERT(int, COLLATIONPROPERTY(collation_name, 'CodePage')) AS cp FROM sys.dm_exec_describe_first_result_set(@q, NULL, 0) WHERE name = @c ORDER BY column_ordinal");
    const cp = r.recordset[0] && r.recordset[0].cp;
    return Number.isInteger(cp) && cp > 0 ? cp : null;
  } catch { return null; }
}

const MAX_SAMPLES = 20000;   // rows x metrics of a query with an instance column
async function collect(cfg, ctx) {
  const env = ctx.env || process.env;
  const fail = (reason_code, quality = 'collector_fail') => [{ metric: '*', value: null, quality, reason_code }];
  const g = guard(cfg.query);
  if (g) return fail('sql_guard_reject');
  if (cfg.encrypt != null && cfg.encrypt !== true) return fail('sql_tls_required');   // a row from before the rule, or written around the API: not connected
  const cred = readEnv(env, [cfg.user_env, cfg.password_env]);
  if (cred.reason) return fail(cred.reason);
  const [user, password] = cred.values;
  if (ctx.signal && ctx.signal.aborted) return fail('plat_adapter_error');
  const pool = new sql.ConnectionPool({
    server: cfg.server, port: Number(cfg.port || 1433), database: cfg.database, user, password,
    options: { encrypt: true, trustServerCertificate: cfg.trust_cert === true, readOnlyIntent: true, appName: 'mmp-monitor' },
    pool: { max: 1, min: 0 }, connectionTimeout: ctx.timeout_ms, requestTimeout: ctx.timeout_ms,
  });
  pool.on('error', () => {});
  let req = null;
  const onAbort = () => { if (req) req.cancel(); pool.close().catch(() => {}); };   // engine deadline: stop the query, not just stop waiting
  if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await pool.connect();
    if (ctx.signal && ctx.signal.aborted) throw Object.assign(new Error('aborted'), { mmp_reason: 'plat_adapter_error' });   // cancelled during the login: no query
    const textsize = textSizeFor(ctx.max_bytes);
    let columns = null;   // the first result set's column types
    const rows = await new Promise((resolve, reject) => {
      req = new sql.Request(pool);
      req.stream = true;
      const got = []; let bytes = 0; let cut = null;
      // (a second result set is a second statement the guard did not see: its rows are not this query's answer)
      req.on('recordset', c => { if (columns) { cut = cut || 'sql_result_shape'; req.cancel(); } else columns = c; });
      req.on('row', r => {
        if (cut) return;
        bytes += Buffer.byteLength(JSON.stringify(r), 'utf8');
        if (got.length >= ctx.max_rows) cut = 'sql_row_limit';
        else if (bytes > ctx.max_bytes) cut = 'sql_row_limit';
        else got.push(r);
        if (cut) req.cancel();
      });
      req.on('error', e => { if (!cut) reject(e); });
      req.on('done', () => (cut ? reject(Object.assign(new Error('cut'), { mmp_reason: cut })) : resolve(got)));
      // TEXTSIZE caps every (n)varchar(max)/varbinary(max) value on the server, so one huge value never reaches memory whole.
      // Waiting for a lock the query keeps the ones it has, and writers queue behind it: it gives up before the time is out,
      // and of two that block each other it is the one to go.
      req.query(`SET TEXTSIZE ${textsize}; SET LOCK_TIMEOUT ${Math.max(1, Math.floor(ctx.timeout_ms * 0.8)) || 4000}; SET DEADLOCK_PRIORITY LOW;\n${cfg.query}`);
    });
    const out = [{ metric: 'row_count', value: rows.length, quality: 'ok' }];
    const pages = new Map();   // one code-page lookup per result column, however many metrics read it
    const pageOf = col => {
      if (!pages.has(col)) pages.set(col, ctx.signal && ctx.signal.aborted ? Promise.resolve(null) : codePageOf(pool, cfg.query, col, r => { req = r; }));
      return pages.get(col);
    };
    const isCut = async (row, col) => {
      const meta = columns && columns[col];
      const cp = needsCodePage(row[col], meta, textsize) ? await pageOf(col) : null;
      if (ctx.signal && ctx.signal.aborted) throw Object.assign(new Error('aborted'), { mmp_reason: 'plat_adapter_error' });   // deadline hit during the lookup: aborted, not "cut"
      return maybeCut(row[col], meta, textsize, cp);
    };
    const bad = reason_code => ({ value: null, quality: 'collector_fail', reason_code });
    const measure = async (row, col) => {
      if (await isCut(row, col)) return bad('sql_value_truncated');
      const v = numberOf(row[col]);
      return v != null ? { value: v, quality: 'ok' } : bad('sql_result_shape');
    };
    const by = cfg.instance_column;
    const values = Object.entries(isObj(cfg.values) ? cfg.values : {}).filter(([m]) => by == null || m !== 'row_count');
    if (by == null) {
      for (const [m, col] of values) out.push({ metric: m, ...(await measure(rows[0] || {}, col)) });
      return out;
    }
    // One sample per row and metric, under the row's instance. A row whose instance cannot be told (no such column, NULL,
    // empty, a date, too long, cut) is a failure of a row nobody can place (instance null); two rows of one instance are
    // a failure of that instance — which of the two is meant nobody knows.
    // The limits on rows and bytes are the answer's: many metrics over many rows are bounded here, and the loop lets the
    // deadline's timer run.
    if (rows.length * values.length > MAX_SAMPLES) return fail('sql_row_limit');
    const at = new Map();
    for (const [i, row] of rows.entries()) {
      if (i && i % 500 === 0) {
        await new Promise(setImmediate);
        if (ctx.signal && ctx.signal.aborted) throw Object.assign(new Error('aborted'), { mmp_reason: 'plat_adapter_error' });
      }
      const cut = await isCut(row, by);
      const text = ['string', 'number', 'bigint', 'boolean'].includes(typeof row[by]) ? String(row[by]).trim() : '';
      const instance = !cut && text && !instanceError(text) ? text : null;
      for (const [m, col] of values) {
        const key = `${m}\n${instance === null ? '' : instanceKey(instance)}`;   // (an instance is never empty here)
        if (at.has(key)) { if (instance !== null) Object.assign(at.get(key), bad('sql_result_shape')); continue; }
        const x = { metric: m, instance, ...(instance !== null ? await measure(row, col) : bad(cut ? 'sql_value_truncated' : 'sql_result_shape')) };
        at.set(key, x); out.push(x);
      }
    }
    return out;
  } catch (e) {
    if (e.mmp_reason) return fail(e.mmp_reason);
    return fail(failReason(e));   // the classifier decides target vs collector; this is only the reason code
  } finally {
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    pool.close().catch(() => {});
  }
}

module.exports = { textSizeFor, maybeCut, codePageOf, type: 'sql_scan', validate, collect, guard, plain, readOnly, denied: 'sql_guard_reject', numberOf, failReason };
