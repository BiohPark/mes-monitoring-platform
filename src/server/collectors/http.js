'use strict';
// http_check adapter: status code, response time and body conditions -> samples. Credentials come from env var names only.

const OPS = {
  '==': (a, b) => a == b, '!=': (a, b) => a != b, // eslint-disable-line eqeqeq
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  contains: (a, b) => String(a ?? '').includes(String(b)),
};
const FIELD = /^(status|response_ms|body(\.[A-Za-z0-9_]+)*)$/;

function validate(cfg) {
  const errs = [];
  try { const u = new URL(cfg.url); if (!/^https?:$/.test(u.protocol)) errs.push('url must be http or https'); if (u.username || u.password) errs.push('url must not carry credentials'); } catch { errs.push('url is not valid'); }
  if (cfg.method && !['GET', 'HEAD', 'POST'].includes(cfg.method)) errs.push('method must be GET, HEAD or POST');
  for (const c of cfg.conditions || []) {
    if (!FIELD.test(c.field || '')) errs.push(`condition field "${c.field}" is not status, response_ms or body.<path>`);
    if (!OPS[c.op]) errs.push(`condition op "${c.op}" is not one of ${Object.keys(OPS).join(' ')}`);
  }
  for (const [m, f] of Object.entries(cfg.values || {})) if (!/^body(\.[A-Za-z0-9_]+)+$/.test(f)) errs.push(`value "${m}" must point at body.<path>`);
  if (cfg.auth && !['basic', 'bearer'].includes(cfg.auth.type)) errs.push('auth.type must be basic or bearer');
  return errs;
}

const pick = (obj, dotted) => dotted.split('.').slice(1).reduce((o, k) => (o == null ? undefined : o[k]), obj);

function failReason(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'http_timeout';
  const c = (e && e.cause && e.cause.code) || (e && e.code) || '';
  if (c === 'ECONNREFUSED' || c === 'ECONNRESET' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'UND_ERR_SOCKET') return 'http_conn_refused';
  if (c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_HEADERS_TIMEOUT' || c === 'UND_ERR_BODY_TIMEOUT' || c === 'ETIMEDOUT') return 'http_timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'http_dns';
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c)) return 'http_tls';
  return 'http_conn_refused';
}

function headersFor(cfg, env) {
  const h = { 'user-agent': 'ems-monitor', ...(cfg.headers || {}) };
  const a = cfg.auth;
  if (!a) return { h };
  if (a.type === 'basic') {
    const u = env[a.user_env], p = env[a.password_env];
    if (u == null || p == null) return { missing: true };
    h.authorization = 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
  } else {
    const t = env[a.token_env];
    if (t == null) return { missing: true };
    h.authorization = `Bearer ${t}`;
  }
  return { h };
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
  const { h, missing } = headersFor(cfg, ctx.env || process.env);
  if (missing) return fail('collector_fail', 'secret_env_missing');
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(cfg.url, { method: cfg.method || 'GET', headers: h, body: cfg.method === 'POST' ? cfg.body || '' : undefined, redirect: 'manual', signal: AbortSignal.timeout(ctx.timeout_ms) });
  } catch (e) { return fail('target_fail', failReason(e)); }
  let body;
  try { body = await readCapped(res, ctx.max_bytes); } catch (e) { return fail('target_fail', failReason(e)); }
  const ms = Math.round(performance.now() - t0);
  if (body.tooLarge) return fail('collector_fail', 'http_too_large', { response_ms: ms });
  const s = res.status;
  if (s >= 500) return fail('target_fail', 'http_5xx', { status: s, response_ms: ms });
  if (s === 401 || s === 403) return fail('collector_fail', 'http_auth', { status: s });
  if (s >= 400) return fail('collector_fail', 'http_4xx_other', { status: s });

  const needsBody = (cfg.conditions || []).some(c => c.field.startsWith('body')) || Object.keys(cfg.values || {}).length > 0;
  let json;
  if (needsBody) { try { json = JSON.parse(body.text); } catch { return fail('collector_fail', 'http_body_parse', { status: s, response_ms: ms }); } }
  const facts = { status: s, response_ms: ms };
  const get = f => (f.startsWith('body') ? pick(json, f) : facts[f]);
  for (const c of cfg.conditions || []) if (!OPS[c.op](get(c.field), c.value)) return fail('target_fail', 'http_cond_fail', { status: s, response_ms: ms });

  const out = [{ metric: 'up', value: 1, quality: 'ok' }, { metric: 'status', value: s, quality: 'ok' }, { metric: 'response_ms', value: ms, quality: 'ok' }];
  for (const [m, f] of Object.entries(cfg.values || {})) {
    const v = Number(pick(json, f));
    out.push(Number.isFinite(v) ? { metric: m, value: v, quality: 'ok' } : { metric: m, value: null, quality: 'collector_fail', reason_code: 'http_body_parse' });
  }
  return out;
}

module.exports = { type: 'http_check', validate, collect, failReason };
