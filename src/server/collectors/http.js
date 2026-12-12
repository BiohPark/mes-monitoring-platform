'use strict';
// http_check adapter: status code, response time and body conditions -> samples. Credentials come only from auth
// references to EMS_SRC_ variables; other headers are limited to a short allow list.
const { envErrors, readEnv } = require('./creds');

const OPS = {
  '==': (a, b) => a == b, '!=': (a, b) => a != b, // eslint-disable-line eqeqeq
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  contains: (a, b) => String(a ?? '').includes(String(b)),
};
const HEADERS = ['accept', 'accept-language', 'cache-control', 'user-agent', 'x-request-id'];
const HEADER_MAX = 200;
const FIELD = /^(status|response_ms|body(\.[A-Za-z0-9_]+)*)$/;

const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);
function validate(cfg) {
  if (!isObj(cfg)) return ['config must be an object'];
  const errs = [];
  try { const u = new URL(cfg.url); if (!/^https?:$/.test(u.protocol)) errs.push('url must be http or https'); if (u.username || u.password) errs.push('url must not carry credentials'); } catch { errs.push('url is not valid'); }
  if (cfg.method && !['GET', 'HEAD', 'POST'].includes(cfg.method)) errs.push('method must be GET, HEAD or POST');
  if (cfg.body != null && typeof cfg.body !== 'string') errs.push('body must be a string');
  if (cfg.conditions != null && !Array.isArray(cfg.conditions)) errs.push('conditions must be a list');
  else for (const c of cfg.conditions || []) {
    if (!isObj(c)) { errs.push('a condition must be an object with field, op and value'); continue; }
    if (typeof c.field !== 'string') errs.push('condition field must be status, response_ms or body.<path>');
    else if (!FIELD.test(c.field)) errs.push(`condition field "${c.field.slice(0, 80)}" is not status, response_ms or body.<path>`);
    if (typeof c.op !== 'string' || !Object.hasOwn(OPS, c.op)) errs.push(`condition op is not one of ${Object.keys(OPS).join(' ')}`);
  }
  if (cfg.values != null && !isObj(cfg.values)) errs.push('values must be an object');
  else for (const [m, f] of Object.entries(cfg.values || {})) if (typeof f !== 'string' || !/^body(\.[A-Za-z0-9_]+)+$/.test(f)) errs.push(`value "${m}" must point at body.<path>`);
  if (cfg.headers != null && !isObj(cfg.headers)) errs.push('headers must be an object');
  else for (const [k, v] of Object.entries(cfg.headers || {})) {
    if (!HEADERS.includes(k.toLowerCase())) errs.push(`header "${k}" is not allowed (allowed: ${HEADERS.join(', ')}; credentials go in auth)`);
    if (typeof v !== 'string' || v.length > HEADER_MAX || /[\r\n]/.test(v)) errs.push(`header "${k}" must be a single-line string of at most ${HEADER_MAX} characters`);
  }
  if (cfg.auth != null) {
    if (!isObj(cfg.auth)) errs.push('auth must be an object');
    else if (cfg.auth.type === 'basic') { if (!cfg.auth.user_env || !cfg.auth.password_env) errs.push('auth basic needs user_env and password_env'); }
    else if (cfg.auth.type === 'bearer') { if (!cfg.auth.token_env) errs.push('auth bearer needs token_env'); }
    else errs.push('auth.type must be basic or bearer');
  }
  errs.push(...envErrors(cfg));
  return errs;
}
// the read-only rule of a test collection: only requests that ask and change nothing
// (null for a configuration that is not well formed: validation names that)
const readOnly = cfg => (isObj(cfg) && typeof cfg.method === 'string' && cfg.method !== 'GET' && cfg.method !== 'HEAD' ? `method ${cfg.method.slice(0, 16)} is not GET or HEAD` : null);

const pick = (obj, dotted) => dotted.split('.').slice(1).reduce((o, k) => (o == null ? undefined : o[k]), obj);

function failReason(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'http_timeout';
  const c = (e && e.cause && e.cause.code) || (e && e.code) || '';
  if (c === 'ECONNREFUSED' || c === 'ECONNRESET' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'UND_ERR_SOCKET') return 'http_conn_refused';
  if (c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_HEADERS_TIMEOUT' || c === 'UND_ERR_BODY_TIMEOUT' || c === 'ETIMEDOUT') return 'http_timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'http_dns';
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c)) return 'http_tls';
  return 'http_request_error';   // unknown: never guessed as a target failure
}

function headersFor(cfg, env) {
  const h = { 'user-agent': 'ems-monitor' };
  for (const [k, v] of Object.entries(cfg.headers || {})) {   // a row written around the API still only gets allowed headers
    if (HEADERS.includes(k.toLowerCase()) && typeof v === 'string' && v.length <= HEADER_MAX && !/[\r\n]/.test(v)) h[k.toLowerCase()] = v;
  }
  const a = cfg.auth;
  if (!a) return { h };
  if (a.type === 'basic') {
    const r = readEnv(env, [a.user_env, a.password_env]);
    if (r.reason) return { reason: r.reason };
    h.authorization = 'Basic ' + Buffer.from(`${r.values[0]}:${r.values[1]}`).toString('base64');
  } else if (a.type === 'bearer') {
    const r = readEnv(env, [a.token_env]);
    if (r.reason) return { reason: r.reason };
    h.authorization = `Bearer ${r.values[0]}`;
  } else return { reason: 'secret_env_forbidden' };
  return { h };
}

// A measured value must be a finite number or a numeric string; null, missing, booleans and text are parse failures.
function numberOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) { const n = Number(v); return Number.isFinite(n) ? n : null; }   // '1e999' is not a measurement
  return null;
}

async function readCapped(res, maxBytes) {
  const reader = res.body && res.body.getReader();
  if (!reader) return { text: '' };
  const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > maxBytes) { reader.cancel().catch(() => {}); return { tooLarge: true, bytes: n }; }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8') };
}

// -> [{ metric, value, quality, reason_code }]; metric '*' = applies to every signal of this source.
async function collect(cfg, ctx) {
  const fail = (quality, reason_code, extra = {}) => [{ metric: '*', value: null, quality, reason_code, ...extra }];
  const { h, reason } = headersFor(cfg, ctx.env || process.env);
  if (reason) return fail('collector_fail', reason);
  const t0 = performance.now();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeout_ms)]) : AbortSignal.timeout(ctx.timeout_ms);
  let res;
  try {
    res = await fetch(cfg.url, { method: cfg.method || 'GET', headers: h, body: cfg.method === 'POST' ? cfg.body || '' : undefined, redirect: 'manual', signal });
  } catch (e) { return fail('target_fail', failReason(e)); }
  // the status decides first: a failed response is that failure whatever its body size
  const s = res.status;
  const failed = s >= 500 ? ['target_fail', 'http_5xx'] : s === 401 || s === 403 ? ['collector_fail', 'http_auth'] : s >= 400 ? ['collector_fail', 'http_4xx_other'] : null;
  if (failed) {
    if (res.body) res.body.cancel().catch(() => {});
    return fail(failed[0], failed[1], { status: s, response_ms: Math.round(performance.now() - t0) });
  }
  let body;
  try { body = await readCapped(res, ctx.max_bytes); } catch (e) { return fail('target_fail', failReason(e)); }
  const ms = Math.round(performance.now() - t0);
  if (body.tooLarge) return fail('collector_fail', 'http_too_large', { status: s, response_ms: ms });

  const needsBody = (cfg.conditions || []).some(c => c.field.startsWith('body')) || Object.keys(cfg.values || {}).length > 0;
  let json;
  if (needsBody) { try { json = JSON.parse(body.text); } catch { return fail('collector_fail', 'http_body_parse', { status: s, response_ms: ms }); } }
  const facts = { status: s, response_ms: ms };
  const get = f => (f.startsWith('body') ? pick(json, f) : facts[f]);
  for (const c of cfg.conditions || []) if (!OPS[c.op](get(c.field), c.value)) return fail('target_fail', 'http_cond_fail', { status: s, response_ms: ms });

  const out = [{ metric: 'up', value: 1, quality: 'ok' }, { metric: 'status', value: s, quality: 'ok' }, { metric: 'response_ms', value: ms, quality: 'ok' }];
  for (const [m, f] of Object.entries(cfg.values || {})) {
    const v = numberOf(pick(json, f));
    out.push(v != null ? { metric: m, value: v, quality: 'ok' } : { metric: m, value: null, quality: 'collector_fail', reason_code: 'http_body_parse' });
  }
  return out;
}

module.exports = { type: 'http_check', validate, collect, readOnly, failReason, numberOf, HEADERS };
