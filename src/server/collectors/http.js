'use strict';
// http_check adapter: status code, response time and body conditions -> samples. Credentials come only from auth
// references to MMP_SRC_ variables; other headers are limited to a short allow list.
// Where it may connect is decided on addresses (dest.js, setting http_allow): the name is resolved first, every address
// must be allowed, and the request goes over a socket opened to the address that was checked — never through a proxy,
// never over a reused connection, never to a redirect target.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns');
const zlib = require('node:zlib');
const { Transform } = require('node:stream');
const { envErrors, readEnv } = require('./creds');
const { DEFAULT_ALLOW, parsePolicy, denied, normalize } = require('./dest');

const OPS = {
  '==': (a, b) => a == b, '!=': (a, b) => a != b, // eslint-disable-line eqeqeq
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  contains: (a, b) => String(a ?? '').includes(String(b)),
};
const { secretKey } = require('../redact');
const HEADERS = ['accept', 'accept-language', 'cache-control', 'user-agent', 'x-request-id'];
const HEADER_MAX = 200;
const FIELD = /^(status|response_ms|body(\.[A-Za-z0-9_]+)*)$/;

const METHODS = ['GET', 'HEAD'];
// A body beside one of them is left from when POST was allowed: it was never sent. Without it the source asks the same.
const withoutBody = cfg => { if (!isObj(cfg) || !('body' in cfg) || !(cfg.method == null || cfg.method === '' || METHODS.includes(cfg.method))) return cfg; const { body: _, ...rest } = cfg; return rest; };

const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);
function validate(cfg) {
  if (!isObj(cfg)) return ['config must be an object'];
  const errs = [];
  try {
    const u = new URL(cfg.url);
    if (!/^https?:$/.test(u.protocol)) errs.push('url must be http or https');
    if (u.username || u.password) errs.push('url must not carry credentials');
    // nor in its query: the address is stored, audited and shown (a credential is a variable's name under auth)
    if ([...u.searchParams.keys()].some(k => secretKey(k))) errs.push('url must not carry a credential in its query: use auth');
    if (u.port === '0') errs.push('url port 0 is not a port');
    // an address that no setting can allow is refused at once (what http_allow allows is decided when collecting)
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && denied(parsePolicy('0.0.0.0/0,::/0'), host)) errs.push('url points at an address that is never collected (unspecified, link-local, multicast or reserved)');
  } catch { errs.push('url is not valid'); }
  // what MMP sends to a target only asks: a site approves the collector on that promise, so no configuration can break it
  if (cfg.method != null && cfg.method !== '' && !METHODS.includes(cfg.method)) errs.push('method must be GET or HEAD');
  if (cfg.body != null) errs.push('body is not allowed: only GET and HEAD are sent');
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
// the read-only rule: only requests that ask and change nothing, in a test and in the cycle alike
// (null for a configuration that is not well formed: validation names that)
const readOnly = cfg => (isObj(cfg) && typeof cfg.method === 'string' && cfg.method !== '' && !METHODS.includes(cfg.method) ? `method ${cfg.method.slice(0, 16)} is not GET or HEAD` : null);

const pick = (obj, dotted) => dotted.split('.').slice(1).reduce((o, k) => (o == null ? undefined : o[k]), obj);

function failReason(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'http_timeout';
  const c = (e && e.cause && e.cause.code) || (e && e.code) || '';
  if (c === 'MMP_DEST_DENIED') return 'http_dest_denied';
  if (c === 'ECONNREFUSED' || c === 'ECONNRESET' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'UND_ERR_SOCKET' || c === 'EPIPE' || c === 'ECONNABORTED' || c === 'EADDRNOTAVAIL' || c === 'EAFNOSUPPORT') return 'http_conn_refused';
  if (c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_HEADERS_TIMEOUT' || c === 'UND_ERR_BODY_TIMEOUT' || c === 'ETIMEDOUT') return 'http_timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'http_dns';
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c)) return 'http_tls';
  return 'http_request_error';   // unknown: never guessed as a target failure
}

function headersFor(cfg, env) {
  // (accept-language and sec-fetch-mode: what the collector sent before it had its own transport)
  const h = { 'user-agent': 'mmp-monitor', accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'accept-encoding': 'gzip' };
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

const err = (code, name = 'Error') => Object.assign(new Error(code), { code, name });

// The addresses a host name stands for, every one of them checked: -> [ip, ...] or throws MMP_DEST_DENIED.
// lookup is replaceable for tests.
// A name lookup of the operating system cannot be cancelled and runs on Node's few worker threads: at most LOOKUPS at a
// time, the others wait their turn (a caller whose deadline passed meanwhile — wanted() false — starts none). The
// place is given back when the lookup has really ended.
const LOOKUPS = 3; let lookupsOut = 0; const lookupLine = [];
const lookupTurn = () => (lookupsOut < LOOKUPS ? (lookupsOut++, Promise.resolve()) : new Promise(r => lookupLine.push(r)));
const lookupDone = () => { const next = lookupLine.shift(); if (next) next(); else lookupsOut--; };
async function resolveAll(host, lookup, wanted) {
  await lookupTurn();
  try {
    if (!wanted()) throw err('ABORT_ERR', 'AbortError');
    return await lookup(host, { all: true, verbatim: true });
  } finally { lookupDone(); }
}
async function addressesOf(host, policy, lookup = dns.promises.lookup, wanted = () => true) {
  const literal = net.isIP(host);
  const list = literal ? [host] : (await resolveAll(host, lookup, wanted)).map(x => x.address);
  if (!list.length) throw err('ENOTFOUND');
  for (const a of list) if (denied(policy, a)) throw err('MMP_DEST_DENIED');
  // connect to the address in the form it was judged in (an IPv4 address written inside IPv6 is dialled as IPv4)
  return list.map(a => normalize(a).ip);
}

// "deflate" on the wire is either a zlib stream (RFC 1950) or, from some servers, a bare deflate stream (RFC 1951):
// decided by the first two bytes, as browsers do
class Inflate extends Transform {
  constructor() { super(); this.inner = null; this.head = Buffer.alloc(0); }
  _start(chunk) {
    const zlibHeader = chunk.length >= 2 && (chunk[0] & 0x0f) === 0x08 && ((chunk[0] << 8) | chunk[1]) % 31 === 0;
    this.inner = zlibHeader ? zlib.createInflate({ chunkSize: 16384 }) : zlib.createInflateRaw({ chunkSize: 16384 });
    this.inner.on('data', c => this.push(c));
    this.inner.on('error', e => this.destroy(e));
  }
  // (the two bytes may come in separate chunks: nothing is decided on one)
  _transform(chunk, enc, cb) {
    if (this.inner) return this.inner.write(chunk, cb);
    this.head = Buffer.concat([this.head, chunk]);
    if (this.head.length < 2) return cb();
    this._start(this.head); this.inner.write(this.head, cb);
  }
  _flush(cb) {
    if (!this.inner) { if (!this.head.length) return cb(); this._start(this.head); this.inner.write(this.head); }
    this.inner.once('end', () => cb()); this.inner.end();
  }
  _destroy(e, cb) { if (this.inner) this.inner.destroy(); cb(e); }
}
// the decoders of a Content-Encoding (the last applied first); an encoding we do not know — or more layers than anyone
// sends — leaves the body as it is. Nothing is created before every token is known.
function decoders(header) {
  const toks = String(header || '').toLowerCase().split(',').map(x => x.trim()).filter(x => x && x !== 'identity').reverse();
  if (toks.length > 3 || toks.some(t => !['gzip', 'x-gzip', 'deflate', 'br'].includes(t))) return [];
  return toks.map(t => (t === 'deflate' ? new Inflate() : t === 'br' ? zlib.createBrotliDecompress({ chunkSize: 16384 }) : zlib.createGunzip({ chunkSize: 16384 })));
}

// One request to one checked address. Resolves { status, text } | { status, tooLarge } | { status, failed: true }
// (a failing status: the body is not read); rejects with the transport error. `state` is shared with the caller's
// deadline: once state.done is set nothing here settles any more, and state.kill() tears everything down.
function requestOnce(u, ip, { method, headers, maxBytes, connectMs }, state) {
  return new Promise((resolve, reject) => {
    const secure = u.protocol === 'https:';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const port = u.port !== '' ? Number(u.port) : (secure ? 443 : 80);
    const streams = []; let ct = null; let settled = false;
    const kill = () => { clearTimeout(ct); for (const x of streams) { try { x.destroy(); } catch { /* gone */ } } try { agent.destroy(); } catch { /* gone */ } if (!settled) { settled = true; reject(err('ABORT_ERR', 'AbortError')); } };
    // the conclusion first, the teardown after: destroying a stream fires its own error and abort events, which must not
    // replace the conclusion that caused the teardown. (When the deadline has already decided, the caller ignores this.)
    const end = (fn, v) => { if (settled) return; settled = true; fn(v); kill(); };
    state.kill = kill;
    // our own socket to the checked address: no agent pool, no environment proxy, no second name lookup. For TLS the
    // certificate is still checked against what the URL gave — its name, or its address as written there (not the form
    // that is dialled, when an IPv4 address came inside an IPv6 one). The socket is
    // opened only when Node asks for it — after the request and its headers were accepted — and listened to from birth.
    const agent = new (secure ? https : http).Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => {
      const socket = secure ? tls.connect({ host: ip, port, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'], checkServerIdentity: (h, cert) => tls.checkServerIdentity(host, cert) }) : net.connect({ host: ip, port });
      streams.push(socket);
      socket.on('error', e => { clearTimeout(ct); end(reject, e); });
      // connectMs: how long this address may take to accept the connection when another one could still be tried
      if (connectMs) ct = setTimeout(() => end(reject, Object.assign(err('ETIMEDOUT', 'TimeoutError'), { connecting: true })), connectMs);
      socket.once(secure ? 'secureConnect' : 'connect', () => clearTimeout(ct));
      return socket;
    };
    let req;
    try {
      req = (secure ? https : http).request(u, { agent, method, headers });
    } catch (e) { return end(reject, Object.assign(e, { code: e.code && /^ERR_/.test(e.code) ? 'ERR_REQUEST' : e.code })); }   // a header Node refuses: nothing was opened, not a failure of the target
    streams.push(req);
    req.on('error', e => { end(reject, e); });
    // an answer that switches protocols was not asked for: the exchange is broken, now (not at the deadline)
    req.on('upgrade', (res, socket) => { streams.push(socket); end(reject, err('ECONNRESET')); });
    req.on('response', res => {
      streams.push(res);
      res.on('error', e => { end(reject, e); });   // from here on: tearing down mid-answer must never be an unheard error
      const status = res.statusCode;
      if (status >= 400) return end(resolve, { status, failed: true });   // the status decides first, whatever the body
      if (method === 'HEAD' || status === 204 || status === 205 || status === 304) { res.resume(); return end(resolve, { status, text: '' }); }
      const chain = decoders(res.headers['content-encoding']);
      for (const d of chain) streams.push(d);
      const chunks = []; let wire = 0; let n = 0; let cut = false;
      const tooLarge = () => { if (cut) return; cut = true; end(resolve, { status, tooLarge: true }); };
      // the limit is on the decoded body; what comes over the wire is bounded too (a compressed flood), with room for
      // the framing of a body that just fits
      const wireMax = chain.length ? maxBytes + 65536 : maxBytes;
      res.on('data', c => { wire += c.length; if (wire > wireMax) tooLarge(); });
      res.on('aborted', () => { end(reject, err('ECONNRESET')); });   // the connection went mid-body: a failure of the target, as before
      let out = res;
      // a stream that ends early is the connection's failure; anything else the decoder refuses is a body that is not
      // what its header says (the same answer however the bytes were split into packets)
      for (const d of chain) { d.on('error', e => { end(reject, e && e.code === 'Z_BUF_ERROR' && !res.complete ? err('ECONNRESET') : err('ERR_CONTENT_DECODING')); }); out = out.pipe(d); }
      out.on('data', c => { n += c.length; if (n > maxBytes) return tooLarge(); chunks.push(c); });
      out.on('end', () => { end(resolve, { status, text: Buffer.concat(chunks).toString('utf8') }); });
    });
    req.end();
  });
}

// The whole exchange under one deadline (name lookup, connect, TLS, headers, body) and the caller's cancel.
// -> { status, text | tooLarge | failed } or throws: TimeoutError / AbortError / MMP_DEST_DENIED / a transport error.
async function exchange(cfg, ctx, headers) {
  const u = new URL(cfg.url);
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port === '0') throw err('ERR_REQUEST');   // a row written around the API
  if (ctx.signal && ctx.signal.aborted) throw err('ABORT_ERR', 'AbortError');   // cancelled before it began: not even a name lookup
  const policy = parsePolicy(ctx.http_allow ?? DEFAULT_ALLOW);   // ?? : an empty setting means "nothing", not the default
  const state = { done: false, kill: () => {} };
  let stop;
  const gone = new Promise((_, rej) => { stop = e => { if (state.done) return; state.done = true; rej(e); state.kill(); }; });   // the deadline decides first, then tears down
  gone.catch(() => {});
  const timer = setTimeout(() => stop(err('ETIMEDOUT', 'TimeoutError')), ctx.timeout_ms);
  const onAbort = () => stop(err('ABORT_ERR', 'AbortError'));
  if (ctx.signal) { if (ctx.signal.aborted) onAbort(); else ctx.signal.addEventListener('abort', onAbort, { once: true }); }
  const method = cfg.method || 'GET';
  const t0 = Date.now();   // the shares below are of what is left of the whole deadline, the name lookup included
  const work = (async () => {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const ips = await addressesOf(host, policy, ctx.lookup, () => !state.done);
    let last = null;
    for (let i = 0; i < ips.length; i++) {   // one after the other: the next address only when this one could not be reached at all
      if (state.done) break;
      // while another address is left, this one gets its share of the remaining time to accept the connection
      const left = ips.length - i; const connectMs = left > 1 ? Math.max(1, Math.floor((ctx.timeout_ms - (Date.now() - t0)) / left)) : 0;
      try { return await requestOnce(u, ips[i], { method, headers, maxBytes: ctx.max_bytes, connectMs }, state); } catch (e) {
        last = e;
        if (!e.connecting && !['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(e.code)) throw e;
      }
    }
    throw last || err('ECONNREFUSED');
  })();
  work.catch(() => {});
  try { return await Promise.race([work, gone]); } finally {
    clearTimeout(timer); state.done = true; state.kill();
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
  }
}

// -> [{ metric, value, quality, reason_code }]; metric '*' = applies to every signal of this source.
async function collect(cfg, ctx) {
  const fail = (quality, reason_code, extra = {}) => [{ metric: '*', value: null, quality, reason_code, ...extra }];
  // a source saved before only GET and HEAD were allowed, or a row written around the API: nothing is sent
  if (cfg.method != null && cfg.method !== '' && !METHODS.includes(cfg.method)) return fail('collector_fail', 'http_method_denied');
  const { h, reason } = headersFor(cfg, ctx.env || process.env);
  if (reason) return fail('collector_fail', reason);
  const t0 = performance.now();
  let got;
  try { got = await exchange(cfg, ctx, h); } catch (e) {
    const why = failReason(e);
    // refused by the destination policy or not sendable at all: ours to fix, never the target's failure
    return fail(why === 'http_dest_denied' || why === 'http_request_error' ? 'collector_fail' : 'target_fail', why);
  }
  const s = got.status;
  const ms = Math.round(performance.now() - t0);
  // the status decides first: a failed response is that failure whatever its body size
  const failed = s >= 500 ? ['target_fail', 'http_5xx'] : s === 401 || s === 403 ? ['collector_fail', 'http_auth'] : s >= 400 ? ['collector_fail', 'http_4xx_other'] : null;
  if (failed) return fail(failed[0], failed[1], { status: s, response_ms: ms });
  if (got.tooLarge) return fail('collector_fail', 'http_too_large', { status: s, response_ms: ms });
  const body = { text: got.text };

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

module.exports = { type: 'http_check', validate, collect, readOnly, withoutBody, denied: 'http_method_denied', failReason, numberOf, addressesOf, HEADERS, Inflate };
