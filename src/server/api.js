'use strict';
// HTTP API: login/session, summary, boards, signals, alerts, admin CRUD (validated, audited, no deletes — disable instead).
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { Readable } = require('node:stream');
const Fastify = require('fastify');
const { sql, storeDown } = require('./db');
const { createLimiter, sourceKey, addrKey, isLoopback } = require('./loginlimit');
const { collect: collectDiagnostics, shareText } = require('./diagnostics');
const { hashPassword, verifyPassword } = require('./auth');
const { PASSWORD_OLD, LIMITS, stateOf } = require('./ldap');
const { adapters } = require('./collectors');
const { makeClassifier } = require('./classify');
const { fileNameOk } = require('./alertlog');
const { parsePolicy } = require('./collectors/dest');
const { withoutBody } = require('./collectors/http');
const rag = require('./rag');
const { readAsset, typeOf, inSea } = require('./assets');
const { probeHost } = require('./hostcheck');
const { daily, writerLock, adminLock, lowering, SYSTEM_SIGNAL } = require('./retention');
const bundle = require('./bundle');
const reads = require('./reads');
const maintView = require('./maint-view');
const { inWindow, applies: mwApplies } = require('./maintenance');
const { ROLES, withServices, instanceKey, instanceError, pickSample } = require('./services');
const { ofBefore } = require('./alerts');
const POLICY_DEFAULT = { direction: 'high', amber_on: null, red_on: null, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900 };   // as the engine's (engine.js DEFAULT_POLICY)

// Sessions (B5a), in seconds: a person's ends 12 h after its last use and at most 7 days after the login; a wall
// account's ends 30 days after its last use (a wall screen must not fall to the login by itself); a directory account's
// ends 14 h after the login, used or not (MMP does not hear that the directory switched somebody off: a working day is
// how long that may go unnoticed). `renew`: the end is
// moved only when it would move by more than this — one write per session per 5 minutes. The end is also the order
// of last use: at an account's number of sessions the one with the earliest end goes.
const SESSION = { person: { idle: 12 * 3600, max: 7 * 86400, renew: 300, cap: 20, cookie: 7 * 86400 }, directory: { idle: 14 * 3600, max: 14 * 3600, renew: 300, cap: 20, cookie: 14 * 3600 }, wall: { idle: 30 * 86400, max: 0, renew: 300, cap: 100, cookie: 400 * 86400 } };
const sha = v => crypto.createHash('sha256').update(v).digest();
const WIDGETS = ['category_tiles', 'red_list', 'unknown_gray_list', 'problem_list', 'platform_status', 'signal_table'];
const settings = require('./settings');   // what may be saved, how a stored value is read
const { SECRETISH, hasSecret, maskText, maskPlain, changedKeys, csvCell } = require('./redact');
const { BOARDS: PRESETS } = require('./presets');
const PRESET_UIDS = new Set(PRESETS.map(b => b.uid.toLowerCase()));

class Answer extends Error { constructor(status, body) { super('answer'); this.status = status; this.body = body; } }
// code: invalid, or reserved — the row is the platform's own (reservedErrors)
class Invalid extends Error { constructor(errors, fields = {}, code = 'invalid') { super(code); this.errors = errors; this.fields = fields; this.code = code; } }

// Which form field an error text is about (U3a): { <path>: [text, ...] }. The checks write "<field> ..." or
// "config.<path>: ..."; adapter checks name their configuration key first. A text that names no field the form has is
// left out here (it is still in `errors`).
const CONFIG_WORDS = { url: 'url', method: 'method', body: 'body', conditions: 'conditions', condition: 'conditions', a: 'conditions', values: 'values', value: 'values',
  headers: 'headers', header: 'headers', auth: 'auth', 'auth.type': 'auth', server: 'server', port: 'port', database: 'database', trust_cert: 'trust_cert', user_env: 'user_env', password_env: 'password_env', 'query:': 'query', encrypt: 'encrypt', instance_column: 'instance_column' };
const WORDS = { definition: 'definition_json', failure_overrides: 'failure_overrides_json', 'failure_overrides:': 'failure_overrides_json', 'scope_id:': 'scope_id', 'wall_board_uid:': 'wall_board_uid', a: 'start_utc', 'definition:': 'definition_json', rotation: 'kind' };
function fieldsOf(cols, errs, config = null) {
  const out = {};
  const add = (k, m) => { (out[k] = out[k] || []).push(m); };
  for (const m of errs) {
    const cfg = /^config\.([A-Za-z0-9_.]+)/.exec(m);
    if (cfg) { add(`config_json.${cfg[1].replace(/\.$/, '')}`, m); continue; }
    const def = 'definition_json' in cols && /^definition\.([A-Za-z0-9_.]+)/.exec(m);   // definition.widgets.1.w: a board's own path, down to the row
    if (def) { add(`definition_json.${def[1].replace(/\.$/, '')}`, m); continue; }
    const w = m.split(/[\s.]/)[0]; const w2 = m.split(/\s/)[0];
    if (w in cols || w === 'password') add(w, m);
    else if (Object.hasOwn(WORDS, w2) && WORDS[w2] in cols) add(WORDS[w2], m);
    else if (Object.hasOwn(WORDS, w) && WORDS[w] in cols) add(WORDS[w], m);
    else if (config && Object.hasOwn(CONFIG_WORDS, w2)) add(`${config}.${CONFIG_WORDS[w2]}`, m);
    else if (config && Object.hasOwn(CONFIG_WORDS, w)) add(`${config}.${CONFIG_WORDS[w]}`, m);
  }
  return out;
}
// a unique key was violated: which one, said so that the form can point at it
const DUPLICATE = { signal: ['metric', 'a signal with this category, target, metric and instance already exists'], rag_policy: ['signal_id', 'this signal already has a policy (edit that one)'],
  service_target: ['target_id', 'this target already belongs to this service (edit that one)'],
  app_user: ['login', 'login already exists'], board: ['uid', 'uid already exists'] };
const duplicate = table => { const [f, m] = DUPLICATE[table] || ['name', 'name already exists']; return new Invalid([m], { [f]: [m] }); };

function noSecretValues(obj, where, errs) {
  const walk = (o, p) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (SECRETISH.test(k) && !/_env$/.test(k)) errs.push(`${where}.${p}${k}: put the environment variable name in "${k}_env", never the value`);
      if (k.toLowerCase() === 'authorization') errs.push(`${where}.${p}${k}: use auth.token_env instead of a literal header`);
      walk(v, `${p}${k}.`);
    }
  };
  walk(obj, '');
}
const envNamesOf = cfg => [...new Set(JSON.stringify(cfg).match(/"[a-z_]*_env":"([A-Za-z_][A-Za-z0-9_]*)"/g)?.map(m => m.split(':')[1].replace(/"/g, '')) || [])].join(',');
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
// numeric route ids are checked before the handler: "abc", "-1", "1.5" or out of range is 400, never a SQL type error (500)
const idParam = (name, max = 2147483647) => ({ params: { type: 'object', required: [name], properties: { [name]: { type: 'integer', minimum: 1, maximum: max } } } });

// hosts: names this server is opened by, besides its addresses, `localhost` and the machine's own name (MMP_HOSTS).
// owner: whether this process still holds the database (main's runtime lock); changes are refused while it does not.
// limiter, sourceOf, kdfMax, kdfQueue, auditPerMin: the login limit's numbers (tests make them small).
// tls: { pfx, passphrase, facts } — HTTPS is spoken (and nothing else on this port); hsts: say so to browsers for a year
// (the whole host name, every port: only for a name that is MMP's own). proxy: the address of the approved
// TLS-terminating proxy in front (plain HTTP on the network): only it and this machine are answered, the browser's side
// is HTTPS (Secure cookie), and the last X-Forwarded-For entry — the one the proxy adds — says where a sign-in comes from.
function createApi({ pool, engine, log = () => {}, cookieSecure: cookieSecureOpt = false, diag = {}, hosts = [], owner = () => true, limiter: limiterOpts = {}, tls = null, hsts = false, proxy = null, sourceOf: sourceOfOpt = null, peerOf = req => req.socket.remoteAddress,
  exportMax = 5000, exportBytes = 16 * 1048576, exportSendMs = 120e3, kdfMax = 2, kdfQueue = 16, kdfPerSource = 4, auditPerMin = 60, verify = verifyPassword, requestTimeoutMs = 30000, directory = null, directoryTurnMs = 4000 }) {
  // a request must arrive (headers and body) within 30 s; Node looks for late ones every 5 s. No limit on the answer: a
  // source test may take as long as the source's own time limit.
  const limits = { requestTimeout: requestTimeoutMs, headersTimeout: requestTimeoutMs, connectionsCheckingInterval: Math.min(5000, requestTimeoutMs) };
  const app = Fastify({ logger: false, bodyLimit: 1048576, requestTimeout: requestTimeoutMs,
    ...(tls ? { https: { pfx: tls.pfx, passphrase: tls.passphrase, minVersion: 'TLSv1.2', handshakeTimeout: Math.min(10000, requestTimeoutMs), ...limits } } : { http: limits }) });
  const cookieSecure = cookieSecureOpt || !!tls || !!proxy;
  const proxyKey = proxy ? addrKey(proxy) : null;   // the proxy is one address, compared whole
  // an address as some proxies write it: with the client's port (10.1.1.5:54321, [fd00::5]:54321)
  const bare = a => { const b = /^\[([^\]]+)\](?::\d+)?$/.exec(a); return b ? b[1] : /^\d+\.\d+\.\d+\.\d+:\d+$/.test(a) ? a.replace(/:\d+$/, '') : a; };
  const fromProxy = req => !!proxyKey && addrKey(peerOf(req)) === proxyKey;
  const sourceOf = sourceOfOpt || (req => {
    const from = sourceKey(peerOf(req));
    if (fromProxy(req)) { const last = bare(String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()); if (net.isIP(last)) return sourceKey(last); }   // what the proxy itself added: the last entry
    return from;
  });
  const routes = []; app.addHook('onRoute', r => { for (const m of [].concat(r.method)) routes.push({ method: m, url: r.url }); });
  const limiter = createLimiter(limiterOpts);

  // req: request factory of the caller's transaction, so a change and its audit row commit together
  const audit = (actor, action, entity, id, before, after, req = () => pool.request()) => req().input('a', sql.NVarChar(64), actor).input('ac', sql.NVarChar(32), action).input('e', sql.NVarChar(32), entity)
    .input('id', sql.NVarChar(64), id == null ? null : String(id)).input('b', sql.NVarChar(sql.MAX), before ? JSON.stringify(before) : null).input('af', sql.NVarChar(sql.MAX), after ? JSON.stringify(after) : null)
    .query('INSERT audit_log (actor, action, entity, entity_id, before_json, after_json) VALUES (@a, @ac, @e, @id, @b, @af)');

  // --- every request: the name it was sent to; and for a request that changes something, where it comes from.
  // A page of another origin (another site, or another port of this machine, which SameSite does not tell apart) cannot
  // send JSON without a preflight, which this server never answers; a browser that says where the request comes from
  // (Origin, Sec-Fetch-Site) is also believed. The name check keeps a foreign name pointed at this address (DNS
  // rebinding) from being "the same origin".
  // (a certificate's names are not taken as names of this server: a shared or wildcard certificate names other things too)
  const NAMES = new Set(['localhost', os.hostname(), ...hosts].map(h => String(h).trim().toLowerCase()).filter(Boolean));
  let tlsFacts = tls ? tls.facts : null;
  // a renewed certificate: connections made from now on get it
  const reloadTls = next => { app.server.setSecureContext({ pfx: next.pfx, passphrase: next.passphrase, minVersion: 'TLSv1.2' }); tlsFacts = next.facts; };
  if (tls && hsts) app.addHook('onSend', async (req, reply) => { reply.header('strict-transport-security', 'max-age=31536000'); });
  // the proxy exception: plain HTTP is for the proxy (and this machine) only
  const peerOk = req => !proxyKey || fromProxy(req) || isLoopback(peerOf(req));
  // (a request that asks "may I send the body?" is answered by Node before any hook runs: the same rule there)
  if (proxyKey) app.server.on('checkContinue', (req, res) => { if (!peerOk(req)) { res.writeHead(403, { 'content-type': 'application/json', connection: 'close' }); return res.end('{"error":"proxy_only"}'); } res.writeContinue(); return app.server.emit('request', req, res); });
  const nameOf = h => { const b = /^\[([^\]]+)\](?::\d+)?$/.exec(h); return b ? b[1] : h.replace(/:\d+$/, ''); };
  const hostOk = h => { const n = nameOf(String(h || '').toLowerCase()); return net.isIP(n) !== 0 || NAMES.has(n); };
  app.addHook('onRequest', async (req, reply) => {
    if (!peerOk(req)) return reply.code(403).send({ error: 'proxy_only' });
    if (!hostOk(req.headers.host)) return reply.code(421).send({ error: 'unknown_host', hint: 'open MMP by the address or the name of its server; any other name must be listed in MMP_HOSTS' });
    // every request that is not a read, whatever its path looks like (the router decodes a path; this hook does not)
    if (req.method === 'GET' || req.method === 'HEAD') return undefined;
    if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return reply.code(415).send({ error: 'json_required' });
    const o = req.headers.origin;
    if (o != null) {
      // host and port as the origin's scheme reads them (":80" of http and ":443" of https are the same as none)
      let same = false; try {
        const u = new URL(o);
        // the browser's side is HTTPS under TLS and behind the proxy (there, plain only for a browser on this machine itself)
        const https = tls || (proxyKey && !isLoopback(peerOf(req)));
        same = (https ? u.protocol === 'https:' : /^https?:$/.test(u.protocol)) && u.host === new URL(`${u.protocol}//${req.headers.host}`).host; } catch { /* "null", or not an origin */ }
      if (!same) return reply.code(403).send({ error: 'cross_origin' });
    }
    const site = req.headers['sec-fetch-site'];
    if (site != null && site !== 'same-origin' && site !== 'none') return reply.code(403).send({ error: 'cross_origin' });
    // another platform has this database, or the lock is not held just now: nothing is changed from here
    if (engine.superseded || !owner()) return reply.code(503).header('retry-after', '5').send({ error: 'storage_unavailable' });
    return undefined;
  });

  // (an address no route has: answered here, so that the checks above run for it as for any other)
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not found' }));

  function cookieOf(req) { const m = /(?:^|;\s*)mmp_sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || ''); return m && m[1]; }
  const cookie = (sid, maxAge) => `mmp_sid=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`;
  const kindOf = u => (u.role === 'wall' ? SESSION.wall : u.auth === 'ldap' ? SESSION.directory : SESSION.person);
  // what a session was opened with: the password MMP keeps, or the directory's name of the account — another password,
  // another domain or no directory any more ends it
  const markOf = u => sha(u.auth === 'ldap' ? `ldap\0${directory ? directory.domain() : ''}\0${u.login}` : u.pw_hash);
  // A session row holds who signed in and with which password; role and disabled are read from the account on every
  // request, so a role change applies at once and a disabled account or a changed password ends the session. Only the
  // database clock decides whether it has ended.
  async function session(req, reply) {
    const sid = cookieOf(req); if (!sid) return null;
    const h = sha(sid);
    const r = (await pool.request().input('h', sql.VarBinary(32), h).query(`SELECT u.id, u.login, u.role, u.auth, u.disabled, u.pw_hash, u.wall_board_uid, s.pw_mark,
        DATEDIFF(second, SYSUTCDATETIME(), s.expires_utc) AS left_s, DATEDIFF(second, s.created_utc, SYSUTCDATETIME()) AS age_s
      FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.sid_hash = @h AND s.expires_utc > SYSUTCDATETIME()`)).recordset[0];
    if (!r) return null;
    const k = kindOf(r);
    const mine = !engine.superseded && owner();   // rows are written (removed, moved) only while the database is known to be ours
    if (r.disabled || !markOf(r).equals(r.pw_mark) || (k.max && r.age_s >= k.max)) {
      if (mine) await pool.request().input('h', sql.VarBinary(32), h).query('DELETE FROM app_session WHERE sid_hash = @h').catch(() => {});
      return null;
    }
    // sliding end: one statement that moves the end only for a session still alive, only forward, and only when it
    // moves by more than `renew` (requests arriving together write once; at the 7-day end nothing is written)
    const target = k.max ? Math.min(k.idle, k.max - r.age_s) : k.idle;   // (at the 7-day end there is nothing to move: nothing is sent)
    if (mine && r.left_s < target - k.renew) {
      const moved = await pool.request().input('h', sql.VarBinary(32), h).input('idle', sql.Int, k.idle).input('max', sql.Int, k.max).input('renew', sql.Int, k.renew)
        .query(`UPDATE s SET expires_utc = x.e FROM app_session s
          CROSS APPLY (SELECT CASE WHEN @max = 0 OR DATEADD(second, @idle, SYSUTCDATETIME()) < DATEADD(second, @max, s.created_utc) THEN DATEADD(second, @idle, SYSUTCDATETIME()) ELSE DATEADD(second, @max, s.created_utc) END AS e) x
          WHERE s.sid_hash = @h AND s.expires_utc > SYSUTCDATETIME() AND s.expires_utc < DATEADD(second, -@renew, x.e)`).then(x => x.rowsAffected[0] > 0, () => false);
      // a wall screen's cookie is sent again with it, so the browser keeps it; a person's lasts as long as the session can
      if (moved && r.role === 'wall' && reply) reply.header('set-cookie', cookie(sid, k.cookie));
    }
    return { login: r.login, role: r.role, auth: r.auth, userId: r.id, wallBoard: r.wall_board_uid, sidHash: h };
  }
  // a new session row for an account (inside the caller's transaction, after it has locked the account row): ended rows
  // of the account go, then the least recently used ones beyond the account's number
  async function openSession(txReq, u) {
    const sid = crypto.randomBytes(32).toString('base64url'); const k = kindOf(u);
    await txReq().input('u', sql.Int, u.id).input('cap', sql.Int, k.cap).input('h', sql.VarBinary(32), sha(sid)).input('m', sql.VarBinary(32), markOf(u)).input('idle', sql.Int, k.idle)
      .query(`DELETE FROM app_session WHERE user_id = @u AND expires_utc <= SYSUTCDATETIME();
        WITH x AS (SELECT ROW_NUMBER() OVER (ORDER BY expires_utc DESC, created_utc DESC) AS rn FROM app_session WHERE user_id = @u) DELETE FROM x WHERE rn >= @cap;
        INSERT app_session (sid_hash, user_id, pw_mark, expires_utc) VALUES (@h, @u, @m, DATEADD(second, @idle, SYSUTCDATETIME()))`);
    return cookie(sid, k.cookie);
  }
  const need = roles => async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply.code(401).send({ error: 'login required' });
    if (roles && !roles.includes(s.role)) return reply.code(403).send({ error: 'not allowed' });
    req.user = s;
  };
  const anyRole = need(null); const admin = need(['admin']); const person = need(['admin', 'operator', 'viewer']);

  app.setErrorHandler((e, req, reply) => {
    if (e instanceof Invalid) return reply.code(400).send({ error: e.code, errors: e.errors, fields: e.fields });
    if (e.validation) return reply.code(400).send({ error: 'invalid', errors: [e.message] });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.code || 'bad request' });
    // the storage cannot be reached (or no connection came free in time): said as that — the screen stays as it is and
    // asks again; it is not a reason to sign anybody out
    if (e.number === 1205) return reply.code(503).header('retry-after', '1').send({ error: 'busy', hint: 'the database is busy; try again' });   // chosen to give way to another transaction
    if (storeDown(e)) { log({ event: 'api_storage_unavailable', route: req.routeOptions && req.routeOptions.url, code: e.code || e.name }); return reply.code(503).header('retry-after', '5').send({ error: 'storage_unavailable' }); }
    log({ event: 'api_error', route: req.routeOptions && req.routeOptions.url, code: e.code || e.name, number: e.number });
    return reply.code(500).send({ error: 'internal' });
  });

  // --- health (S-28): no login, no database query, nothing but one word, so an outside watcher can poll it and learn
  // nothing else. 200 only when the last cycle saved everything and is recent; details are in the signed-in summary.
  const healthOf = () => {
    const h = engine.health; const now = Date.now();
    if (engine.stopped || closing) return 'down';
    if (h.lastSaveFailures > 0) return 'degraded';   // before 'starting': a platform whose first cycles all fail is not starting
    if (h.lastFullSaveMs == null) return 'starting';
    if (now - h.lastFullSaveMs > 2 * h.cycleS * 1000 + 10000) return 'stale';   // also a cycle stuck waiting on an unreachable database
    return 'ok';
  };
  let closing = false;
  app.addHook('preClose', async () => { closing = true; if (directory) directory.close(); });
  // a request still running when the stop began (a source test waits up to its grace) answers on a connection that would
  // then stay open, idle, and hold up the close until its keep-alive ends: answer and close it
  app.addHook('onSend', async (req, reply) => { if (closing) reply.header('connection', 'close'); });
  app.get('/api/v1/health', async (req, reply) => {
    const status = healthOf();
    reply.header('cache-control', 'no-store');
    return reply.code(status === 'ok' ? 200 : 503).send({ status });
  });

  // --- auth
  // password checks (scrypt) for sign-in: a few at a time, a short line, the rest are told to come back. The
  // collectors' name lookups and the alert file use the same threads.
  // One source holds at most `kdfPerSource` places (running or waiting), so one machine cannot fill the line.
  const kdf = { active: 0, wait: [], by: new Map() };
  const kdfEnter = source => {
    const mine = kdf.by.get(source) || 0;
    if (mine >= kdfPerSource || (kdf.active >= kdfMax && kdf.wait.length >= kdfQueue)) return false;   // said at once (no turn of the event loop in between)
    kdf.by.set(source, mine + 1);
    if (kdf.active < kdfMax) { kdf.active++; return true; }
    return new Promise(r => kdf.wait.push(r));
  };
  // the password work itself, in the line (the database reads and writes around it are not): -> undefined when there is no place
  const inLine = async (source, fn) => { const place = kdfEnter(source); if (place === false) return undefined; await place; try { return await fn(); } finally { kdfLeave(source); } };
  const kdfLeave = source => { const n = (kdf.by.get(source) || 1) - 1; if (n > 0) kdf.by.set(source, n); else kdf.by.delete(source); const next = kdf.wait.shift(); if (next) next(true); else kdf.active--; };
  let dummy = null;   // what a name that is no account is checked against: the same work, the same answer
  // failed sign-ins in the audit trail (which nobody can empty): at most so many rows a minute for the whole platform
  const spent = { n: 0, at: 0, told: false };
  const auditRoom = () => { const t = Date.now(); if (t - spent.at >= 60000) { spent.n = 0; spent.at = t; spent.told = false; } if (spent.n < auditPerMin) { spent.n++; return true; } if (!spent.told) { spent.told = true; log({ event: 'login_audit_suppressed' }); } return false; };
  const refuse = async (reply, b, actor, source) => {
    if (b.first && auditRoom()) await audit(actor, 'login_throttled', 'app_user', null, null, { source, by: b.refused }).catch(() => {});
    return reply.code(429).header('retry-after', String(b.retryAfterS)).send({ error: 'too many attempts, wait a minute' });
  };
  const failed = async (token, actor, account, source, action = 'login_failed', reason = null) => {
    const f = limiter.fail(token, account);
    if (f.many) { log({ event: 'login_many_failures' }); if (auditRoom()) await audit(actor, 'login_many_failures', 'app_user', account, null, null).catch(() => {}); }
    if (f.audit && auditRoom()) await audit(actor, action, 'app_user', account, null, { source, ...(reason ? { reason } : {}) });
  };
  // A directory account's password is asked of the directory (ldap.js) -> { right: true } | { right: false, reason } |
  // { status, error, reason } when there is no answer to give about the password.
  // A wrong one counts toward the account's lockout there, so MMP sends only so many (MMP_LDAP_MAX_FAILURES) within
  // MMP_LDAP_FAILURE_MINUTES of the last: the place is taken in the database before the password is sent — attempts
  // together, or on both sides of a restart, share it — and given back only when it is known not to have counted.
  // One sign-in at a time for an account, until its session is made: only then does "right: the count starts over" say
  // something about every password sent before, and giving a place back is putting the row as it was. The others wait a
  // little for their turn.
  const DIRECTORY_DOWN = { status: 503, error: 'directory_unavailable' };
  const BUSY = { status: 503, error: 'busy' };
  const turns = new Map();
  async function turnOf(id) {   // -> what ends the turn, or null when it did not come in time
    const before = turns.get(id); let end; const mine = new Promise(r => { end = r; });
    // over when this one AND everybody before it is: one that stopped waiting must not open the way past the one still asking
    const all = before ? before.then(() => mine) : mine; turns.set(id, all);
    all.then(() => { if (turns.get(id) === all) turns.delete(id); });
    if (!before) return end;
    let timer; const came = await Promise.race([before.then(() => true), new Promise(r => { timer = setTimeout(r, directoryTurnMs, false); })]);
    clearTimeout(timer);
    if (came) return end;
    end(); return null;
  }
  // the place is taken before the connection is made, and the directory counts from when the password arrives there: MMP's
  // time is longer than the setting by more than one attempt can take (ldap.js, totalMs)
  const ATTEMPT_S = 10;
  async function askDirectory(u, password, source) {   // in its turn only
    if (!password || password.includes('\0')) return { right: false, reason: 'dir_refused' };   // (never sent: takes no place)
    let cfg = null; const began = Date.now();
    try { cfg = directory && directory.config(); } catch (e) { log({ event: 'ldap_config_invalid', reason: e.reason || 'other' }); return DIRECTORY_DOWN; }
    if (!cfg) { log({ event: 'directory_unavailable', code: 'ldap_not_configured' }); return DIRECTORY_DOWN; }
    const place = (await pool.request().input('id', sql.Int, u.id).input('l', sql.NVarChar(64), u.login).input('max', sql.Int, cfg.failures).input('s', sql.Int, cfg.minutes * 60 + ATTEMPT_S)
      .query(`UPDATE app_user SET dir_tries = CASE WHEN dir_tried_utc > DATEADD(second, -@s, SYSUTCDATETIME()) THEN dir_tries + 1 ELSE 1 END, dir_tried_utc = SYSUTCDATETIME()
        OUTPUT inserted.dir_tries, inserted.dir_tried_utc AS at, deleted.dir_tries AS had, deleted.dir_tried_utc AS had_at WHERE id = @id AND login = @l AND auth = 'ldap' AND disabled = 0
          AND (dir_tries < @max OR dir_tried_utc IS NULL OR dir_tried_utc <= DATEADD(second, -@s, SYSUTCDATETIME()))`)).recordset[0];
    if (!place) return { status: 429, error: 'directory_paused', reason: 'dir_paused', retryAfterS: cfg.minutes * 60 };
    // only while the row is as this attempt left it: an administrator who changed the account meanwhile (another name,
    // another way in, off and on) also started the count over
    const giveBack = () => pool.request().input('id', sql.Int, u.id).input('mine', sql.DateTime2(3), place.at).input('n', sql.Int, place.had).input('at', sql.DateTime2(3), place.had_at)
      .query('UPDATE app_user SET dir_tries = @n, dir_tried_utc = @at WHERE id = @id AND dir_tried_utc = @mine').catch(() => {});   // (not written: the place stays taken — the safe side)
    // (the database took so long that the time the place stands for no longer covers the attempt)
    if (Date.now() - began > ATTEMPT_S * 1000 - LIMITS.totalMs) { await giveBack(); return BUSY; }
    // the last place is used up: from here nothing more is sent. Its own row — a failure row is written once a minute, so
    // the first wrong password would otherwise hide why the right one is refused afterwards
    const usedUp = async () => { if (place.dir_tries >= cfg.failures && auditRoom()) await audit(u.login, 'login_throttled', 'app_user', u.id, null, { source, reason: 'dir_paused' }).catch(() => {}); };
    try {
      const a = await directory.check(cfg, u.login, password);
      if (a.ok) return { right: true, at: place.at };   // (the count is cleared with the session, below)
      if (a.spent) await usedUp(); else await giveBack();
      return { right: false, reason: a.reason };
    } catch (e) {
      if (typeof e.sent !== 'boolean') throw e;
      if (e.sent) await usedUp(); else await giveBack();
      log({ event: 'directory_unavailable', code: e.code, ...(e.reason ? { reason: e.reason } : {}), sent: e.sent });
      return e.code === 'ldap_busy' ? BUSY : DIRECTORY_DOWN;
    }
  }
  app.post('/api/v1/login', async (req, reply) => {
    const { login, password, auth } = req.body || {};
    if (typeof login !== 'string' || typeof password !== 'string') return reply.code(400).send({ error: 'login and password required' });
    // a login name is at most 64 characters (the column): anything longer is not an account and is not remembered
    if (!login || login.length > 64 || password.length > 1024) return reply.code(401).send({ error: 'wrong login or password' });
    // the name as the database compares it (no case, no trailing blanks): Admin, ADMIN and 'admin ' are one account
    // (compatibility forms too: a collation that ignores width takes a full-width spelling for the same name)
    const who = login.normalize('NFKC').trimEnd().toLowerCase(); const source = sourceOf(req);
    // counted before anything else is done (no database, no password check for a refused attempt)
    const b = limiter.begin({ name: who, source });
    if (b.refused) return refuse(reply, b, login, source);
    let settled = false; let turn = null;
    try {
      const u = (await pool.request().input('l', sql.NVarChar(64), login).query('SELECT id, login, auth, pw_hash, role, disabled, wall_board_uid FROM app_user WHERE login = @l')).recordset[0];
      const real = u && !u.disabled;
      // (a directory account takes no place in the scrypt line: which accounts are the directory's can be told from the
      // answers and their time anyway — docs/adr/010)
      // (auth 'local': a caller whose password can only be one MMP keeps — a variable of the config tool — never has it sent on)
      let dir = null;
      if (real && u.auth === 'ldap') dir = auth === 'local' ? { right: false, reason: 'dir_refused' } : (turn = await turnOf(u.id)) ? await askDirectory(u, password, source) : BUSY;
      if (dir && dir.status) {
        if (dir.reason === 'dir_paused') { settled = true; await failed(b.token, login, u.id, source, 'login_failed', dir.reason); }
        return reply.code(dir.status).header('retry-after', String(dir.retryAfterS || 5)).send({ error: dir.error });
      }
      const checked = dir ? dir.right : await inLine(source, async () => verify(password, real ? u.pw_hash : (dummy ||= await hashPassword(crypto.randomBytes(18).toString('base64')))));
      if (checked === undefined) return reply.code(429).header('retry-after', '2').send({ error: 'busy', hint: 'too many sign-ins at once; try again' });   // (the place in the limiter is given back below)
      const right = checked && real;
      let set = null;
      if (right) {
        // the session is made for the account as it is now, under its row lock: a password reset or a switch-off that
        // came in while the password was being checked leaves no session behind
        const tx = new sql.Transaction(pool);
        await tx.begin();
        try {
          const txReq = () => new sql.Request(tx);
          const now = (await txReq().input('id', sql.Int, u.id).query('SELECT login, auth, pw_hash, disabled, role, wall_board_uid, dir_tried_utc FROM app_user WITH (UPDLOCK, HOLDLOCK) WHERE id = @id')).recordset[0];
          // (the directory answered for the name that was asked: under another name it is another person's account; and
          // an account an administrator touched since — off and on too — no longer has the time this attempt put there)
          if (now && !now.disabled && now.auth === u.auth && now.pw_hash === u.pw_hash && (!dir || (now.login === u.login && +now.dir_tried_utc === +dir.at))) {
            if (dir) await txReq().input('id', sql.Int, u.id).query('UPDATE app_user SET dir_tries = 0 WHERE id = @id');
            u.role = now.role; u.login = now.login; u.wall_board_uid = now.wall_board_uid;
            set = await openSession(txReq, u);
            await audit(u.login, 'login', 'app_user', u.id, null, { source }, txReq);
          }
          await tx.commit();
        } catch (e) { await tx.rollback().catch(() => {}); throw e; }
      }
      if (!set) {
        settled = true;
        await failed(b.token, login, u ? u.id : null, source, 'login_failed', dir && !dir.right ? dir.reason : null);
        // why is in the audit trail; the screen says it only when the password was right but too old — the person can do something about it
        if (dir && PASSWORD_OLD.has(dir.reason)) return reply.code(401).send({ error: 'directory_password_expired' });
        return reply.code(401).send({ error: 'wrong login or password' });
      }
      settled = true; limiter.ok(b.token);
      // the session this browser came with (the same or another account) ends: one cookie, one session. By itself, after
      // the commit: inside the transaction two browsers swapping accounts would wait on each other's rows
      const had = cookieOf(req);
      if (had) await pool.request().input('h', sql.VarBinary(32), sha(had)).query('DELETE FROM app_session WHERE sid_hash = @h').catch(() => {});
      reply.header('set-cookie', set);
      return { login: u.login, role: u.role, auth: u.auth, ...(u.role === 'wall' ? { wall_board_uid: wallHome({ role: u.role, wallBoard: u.wall_board_uid }) } : {}) };
    } finally { if (turn) turn(); if (!settled) limiter.release(b.token); }
  });
  app.post('/api/v1/logout', async (req, reply) => {
    const sid = cookieOf(req);
    if (sid) await pool.request().input('h', sql.VarBinary(32), sha(sid)).query('DELETE FROM app_session WHERE sid_hash = @h');
    reply.header('set-cookie', cookie('', 0));
    return { ok: true };
  });
  // The signed-in person's own password. Checked and hashed outside any transaction; then, in the administration
  // saves' turn and under the account's row lock, written only if the account still has the password that was checked.
  // Every session of the account ends and this browser gets a new one in the same transaction (a copy of the old
  // cookie is worth nothing afterwards).
  app.post('/api/v1/me/password', { preHandler: person }, async (req, reply) => {
    if (req.user.auth !== 'local') return reply.code(409).send({ error: 'directory_account', hint: 'this account signs in with its directory password: change it there' });
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return reply.code(415).send({ error: 'json_body_required' });
    const cur = b.current_password; const nw = b.new_password; const fields = {};
    if (typeof cur !== 'string' || !cur || cur.length > 1024) fields.current_password = ['current_password is required'];
    if (typeof nw !== 'string' || nw.length < 12 || nw.length > 1024) fields.new_password = ['new_password must be 12..1024 characters'];
    else if (nw === cur) fields.new_password = ['new_password must differ from the current one'];
    if (Object.keys(fields).length) throw new Invalid(Object.values(fields).flat(), fields);
    const source = sourceOf(req); const who = req.user.login.normalize('NFKC').trimEnd().toLowerCase();
    const lb = limiter.begin({ name: who, source });
    if (lb.refused) return refuse(reply, lb, req.user.login, source);
    let settled = false; let checked; let pwHash;
    try {
      checked = (await pool.request().input('id', sql.Int, req.user.userId).query('SELECT pw_hash FROM app_user WHERE id = @id')).recordset[0].pw_hash;
      if (!checked) return reply.code(409).send({ error: 'directory_account', hint: 'the account changed meanwhile; sign in again' });
      // the check and the new hash in one place of the line
      const right = await inLine(source, async () => { const ok = await verify(cur, checked); if (ok) pwHash = await hashPassword(nw); return ok; });
      if (right === undefined) return reply.code(429).header('retry-after', '2').send({ error: 'busy', hint: 'try again' });
      if (!right) {
        settled = true;
        await failed(lb.token, req.user.login, req.user.userId, source, 'password_change_failed');
        const m = 'current_password is wrong';
        return reply.code(400).send({ error: 'wrong_password', errors: [m], fields: { current_password: [m] } });   // not 403: that is "this role may not"
      }
      settled = true; limiter.ok(lb.token);
    } finally { if (!settled) limiter.release(lb.token); }
    return adminGate(reply, async () => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const txReq = () => new sql.Request(tx);
        { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
        const u = (await txReq().input('id', sql.Int, req.user.userId).query('SELECT id, login, role, auth, disabled, pw_hash FROM app_user WITH (UPDLOCK, HOLDLOCK) WHERE id = @id')).recordset[0];
        // the session asking is used up here (deleted while it is alive): a logout that got in first leaves nothing to renew
        const live = u && (await txReq().input('h', sql.VarBinary(32), req.user.sidHash).input('u', sql.Int, req.user.userId).query('DELETE FROM app_session WHERE sid_hash = @h AND user_id = @u AND expires_utc > SYSUTCDATETIME()')).rowsAffected[0] === 1;
        if (!u || u.disabled || u.role === 'wall' || u.pw_hash !== checked || !live) { await tx.rollback(); return reply.code(409).send({ error: 'conflict', hint: 'the account changed meanwhile; sign in again' }); }
        await txReq().input('id', sql.Int, u.id).input('h', sql.NVarChar(256), pwHash).query(`UPDATE app_user SET pw_hash = @h, updated_utc = ${NEXT_UPDATED} WHERE id = @id`);
        await txReq().input('u', sql.Int, u.id).query('DELETE FROM app_session WHERE user_id = @u');
        const set = await openSession(txReq, { ...u, pw_hash: pwHash });
        await audit(u.login, 'password_change', 'app_user', u.id, null, null, txReq);
        await tx.commit();
        reply.header('set-cookie', set);
        return { ok: true };
      } catch (e) { await tx.rollback().catch(() => {}); throw e; }
    });
  });
  app.get('/api/v1/me', { preHandler: anyRole }, async req => ({ login: req.user.login, role: req.user.role, auth: req.user.auth, ...(req.user.role === 'wall' ? { wall_board_uid: wallHome(req.user) } : {}) }));

  // --- read side
  // alerts: also each signal's alert that is not closed (the newest), read in the same batch — one connection
  async function signalRows(alerts = false) {
    // the signals the engine works on (engine.js active()): signal, target and its source switched on
    const rs = await pool.request().query(`SELECT s.id, s.name, c.code AS category, c.name AS category_name, s.target_id, t.name AS target, s.metric, s.source_id, s.hold_reason, s.enabled,
        s.unit, s.instance, s.service_group_id, g.name AS service_group, s.config_version, st.eval_key,
        st.state, st.gray_kind, st.since_utc, st.last_quality, st.last_reason_code, st.last_value, st.last_sample_utc, st.pending_state, st.pending_count,
        st.hold_kind, CASE WHEN st.hold_kind IS NOT NULL THEN st.raw_state END AS raw_state, st.hold_window_id AS maintenance_window_id, mw.name AS maintenance_window,
        -- whether last_value was read by the last collection. A signal keeps its last good value while its collection fails or its samples
        -- stopped, or has not been collected since it was switched on again (under a hold the reason of that is in raw_reason_code): history then, and beside the word Red it would read as the cause
        CASE WHEN st.last_value IS NOT NULL AND st.last_quality = 'ok' AND COALESCE(st.raw_reason_code, st.last_reason_code, '') NOT IN ('stale', 'no_data', 'not_collectable', 'source_unsupported', 'switched_on', 'key_changed') THEN 1 ELSE 0 END AS value_current
      FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target t ON t.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id
        LEFT JOIN source src ON src.id = s.source_id LEFT JOIN service_group g ON g.id = s.service_group_id LEFT JOIN maintenance_window mw ON mw.id = st.hold_window_id
      WHERE s.enabled = 1 AND t.enabled = 1 AND (s.source_id IS NULL OR src.enabled = 1)
        AND NOT (c.code = 'platform' AND t.name = 'platform' AND s.metric = 'capacity_pct')   -- an alarm shown in the platform block, not a site signal
      ORDER BY c.sort, t.name, s.name;
      ${maintView.LINKS}; SELECT id, name FROM service_group;
      ${alerts ? "SELECT id, signal_id, status, severity, ack_by, ack_expires_utc FROM alert WHERE status <> 'resolved'" : ''}`);
    // (the newest of a signal's open alerts wins: ordered here, the set is small)
    const by = alerts ? new Map([...rs.recordsets[3]].sort((x, y) => Number(x.id) - Number(y.id)).map(a => [a.signal_id, { id: a.id, status: a.status, severity: a.severity, ack_by: a.ack_by, ack_expires_utc: a.ack_expires_utc }])) : null;
    // the services a signal counts for: its own, or every one its system is part of (services.js)
    const names = new Map(rs.recordsets[2].map(g => [g.id, g.name])); withServices(rs.recordsets[0], rs.recordsets[1]);
    return rs.recordsets[0].map(({ maintenance_window_id: mwId, maintenance_window: mwName, eval_key: builtOn, config_version: version, ...row }) => {
      // A state of what the signal was before its system, metric, instance, unit or source was changed says nothing about what
      // it is now: unknown, without the old value and alert, as the engine will write it at its next cycle. (A hold goes on.)
      const other = row.state && ofBefore({ ...row, config_version: version }, builtOn);
      const r = !other ? row : { ...row, last_value: null, value_current: 0, last_quality: null, last_sample_utc: null, pending_state: null, pending_count: 0,
        ...(row.hold_kind ? { raw_state: 'gray' } : { state: 'gray', gray_kind: 'unknown', last_reason_code: 'key_changed', since_utc: null }) };
      return { ...r, services: r.services.map(id => ({ id, name: names.get(id) || `#${id}` })), value_current: !!r.value_current, maintenance_window: mwId != null ? { id: mwId, name: mwName } : null, state: r.state || 'gray', gray_kind: r.state ? r.gray_kind : 'unknown', last_reason_code: r.state ? r.last_reason_code : 'no_data', ...(by ? { alert: (!other && by.get(r.id)) || null } : {}) };
    });
  }

  const bothSettled = async ps => { const r = await Promise.allSettled(ps); const bad = r.find(x => x.status === 'rejected'); if (bad) throw bad.reason; return r.map(x => x.value); };
  async function summary() {
    // two connections: the signal rows, and the six small reads as one batch
    // (both are waited for even when one fails: the next summary does not start beside a read still running)
    const [sigs, small] = await bothSettled([signalRows(true), pool.request().query(`
      SELECT id, code, name, sort FROM signal_category WHERE code <> 'platform' ORDER BY sort;
      SELECT TOP (1) at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count FROM heartbeat ORDER BY id DESC;
      SELECT [key], value FROM setting WHERE [key] IN ('self_stale_s', 'display_tz', 'ack_expire_h');
      SELECT COUNT(*) AS n FROM state_transition WHERE kind = 'shown' AND at_utc < DATEADD(minute, 5, SYSUTCDATETIME()) AND at_utc >= CAST(CAST(CAST((SYSUTCDATETIME() AT TIME ZONE 'UTC') AT TIME ZONE 'Korea Standard Time' AS date) AS datetime2) AT TIME ZONE 'Korea Standard Time' AT TIME ZONE 'UTC' AS datetime2);
      SELECT COUNT(*) AS n FROM alert WHERE status <> 'resolved';
      -- the engine's own signals by their fixed key (enabled or not; a site signal in the platform category is not them)
      SELECT s.metric, st.state, st.last_reason_code, st.last_value, st.last_sample_utc FROM signal s JOIN signal_category c ON c.id = s.category_id
        JOIN target tg ON tg.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id WHERE ${SYSTEM_SIGNAL};`)]);
    const [cats, hb, st, tr, al, sys] = small.recordsets.map(recordset => ({ recordset }));
    const set = Object.fromEntries(st.recordset.map(r => [r.key, r.value]));
    const nowMs = Date.now();
    const tiles = cats.recordset.map(c => {
      const mine = sigs.filter(s => s.category === c.code);
      const counts = { green: 0, amber: 0, red: 0, gray_unknown: 0, gray_hold: 0 };
      for (const s of mine) counts[s.state === 'gray' ? `gray_${s.gray_kind || 'unknown'}` : s.state]++;
      const agg = rag.aggregate(mine) || { state: 'gray', gray_kind: 'unknown' };
      return { code: c.code, name: c.name, state: agg.state, gray_kind: agg.gray_kind, counts, total: mine.length, empty: mine.length === 0 };
    });
    const live = sigs.filter(s => !(s.category === 'platform' && s.target === 'platform' && ['self', 'capacity_pct'].includes(s.metric)));
    // a row of a problem list: the signal, since when, and its open alert (whether somebody acknowledged it, and who — the
    // name is for people: a wall's answer leaves it out, forWall)
    const nowValue = s => (s.value_current ? s.last_value : null);
    const item = s => ({ id: s.id, name: s.name, target: s.target, metric: s.metric, unit: s.unit, since_utc: s.since_utc, duration_s: s.since_utc ? Math.round((nowMs - new Date(s.since_utc)) / 1000) : null, reason_code: s.last_reason_code,
      alert: s.alert ? { id: s.alert.id, severity: s.alert.severity, acked: s.alert.status === 'ack', ack_by: s.alert.status === 'ack' ? s.alert.ack_by : null } : null });
    const self = sys.recordset.find(s => s.metric === 'self'); const cap = sys.recordset.find(s => s.metric === 'capacity_pct');
    const h = hb.recordset[0];
    return {
      generated_utc: new Date(nowMs).toISOString(),
      tiles,
      red: live.filter(s => s.state === 'red').map(s => ({ ...item(s), value: nowValue(s) })),
      amber: live.filter(s => s.state === 'amber').map(s => ({ ...item(s), value: nowValue(s) })),
      unknown_gray: live.filter(s => s.state === 'gray' && s.gray_kind !== 'hold').map(item),
      // the one line: how many of what, and how long the oldest Red has been so (signals the site watches, not the platform's own)
      verdict: { total: live.length, red: live.filter(s => s.state === 'red').length, amber: live.filter(s => s.state === 'amber').length,
        unknown: live.filter(s => s.state === 'gray' && s.gray_kind !== 'hold').length, hold: live.filter(s => s.state === 'gray' && s.gray_kind === 'hold').length,
        oldest_red_since_utc: live.filter(s => s.state === 'red').map(s => s.since_utc).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0] || null },
      hold_gray_count: live.filter(s => s.state === 'gray' && s.gray_kind === 'hold').length,
      transitions_today: tr.recordset[0].n,
      open_alerts: al.recordset[0].n,
      platform: {
        state: self && self.state ? self.state : 'gray', reason_code: self ? self.last_reason_code : null,
        // A7: data used against the Express limit (Amber at 70 %); not part of the platform's state or health
        capacity: cap && cap.state ? { state: cap.state, pct: cap.last_value == null ? null : Math.round(cap.last_value * 10) / 10, reason_code: cap.last_reason_code, at_utc: cap.last_sample_utc } : null,
        last_heartbeat_utc: h ? h.at_utc : null, cycle_ms: h ? h.cycle_ms : null, process_start_utc: h ? h.process_start_utc : null, restart_count: h ? h.restart_count : null,
        self_stale_s: settings.whole('self_stale_s', set.self_stale_s), display_tz: settings.zoneOr(set.display_tz), ack_expire_h: settings.ackHours(set.ack_expire_h),
        health: healthOf(), last_full_save_utc: engine.health.lastFullSaveMs ? new Date(engine.health.lastFullSaveMs).toISOString() : null, save_failures: engine.health.lastSaveFailures,
      },
    };
  }
  // One summary is computed at a time, whatever the number of screens asking. A request that arrives while one is being
  // computed gets the next one (started after it arrived, so never older than the request), shared with the others waiting.
  let sumNow = null; let sumNext = null;
  const startSummary = () => (sumNow = summary().finally(() => { sumNow = null; }));
  const sharedSummary = () => (!sumNow ? startSummary() : (sumNext ||= sumNow.then(() => {}, () => {}).then(() => { sumNext = null; return startSummary(); })));
  // a wall account gets what the widgets of its boards show, and the few fields the "data stopped" band needs
  const WALL_BAND = ['state', 'last_heartbeat_utc', 'self_stale_s', 'display_tz', 'health'];
  const WALL_SIGNAL = ['id', 'name', 'category', 'category_name', 'target', 'state', 'gray_kind', 'value_current', 'last_value', 'unit', 'last_reason_code', 'last_sample_utc'];
  // a list row as a wall shows it: whether it is acknowledged, not by whom, and no alert number (a wall cannot open one)
  const wallRow = r => ({ id: r.id, name: r.name, target: r.target, metric: r.metric, since_utc: r.since_utc, duration_s: r.duration_s, reason_code: r.reason_code,
    ...('value' in r ? { value: r.value } : {}), ...(r.value != null ? { unit: r.unit } : {}), alert: r.alert ? { acked: r.alert.acked } : null });
  // which counts of the problem line a wall may have: those its boards already show in some form
  const COUNT_KINDS = { red: ['category_tiles', 'red_list', 'problem_list', 'signal_table'], unknown: ['category_tiles', 'unknown_gray_list', 'problem_list', 'signal_table'], amber: ['category_tiles', 'problem_list', 'signal_table'] };
  const VERDICT_KINDS = ['category_tiles', 'red_list', 'unknown_gray_list', 'problem_list', 'signal_table'];
  const forWall = (s, kinds) => ({
    generated_utc: s.generated_utc,
    ...(kinds.has('category_tiles') ? { tiles: s.tiles } : {}),
    ...(kinds.has('red_list') || kinds.has('problem_list') ? { red: s.red.map(wallRow) } : {}),
    ...(kinds.has('problem_list') ? { amber: s.amber.map(wallRow) } : {}),
    ...(kinds.has('unknown_gray_list') || kinds.has('problem_list') ? { unknown_gray: s.unknown_gray.map(wallRow) } : {}),
    ...(kinds.has('unknown_gray_list') ? { hold_gray_count: s.hold_gray_count } : {}),
    // the wall's problem strip: counts its boards already show in some form; the oldest Red only with a list that shows Red
    ...(VERDICT_KINDS.some(k => kinds.has(k)) ? { verdict: { ...Object.fromEntries(Object.entries(COUNT_KINDS).filter(([, ks]) => ks.some(k => kinds.has(k))).map(([c]) => [c, s.verdict[c]])),
      ...(kinds.has('red_list') || kinds.has('problem_list') || kinds.has('signal_table') ? { oldest_red_since_utc: s.verdict.oldest_red_since_utc } : {}) } } : {}),
    ...(kinds.has('platform_status') ? { transitions_today: s.transitions_today, open_alerts: s.open_alerts } : {}),
    platform: { ...Object.fromEntries((kinds.has('platform_status') ? [...WALL_BAND, 'reason_code', 'cycle_ms', 'restart_count'] : WALL_BAND).map(k => [k, s.platform[k]])),
      ...(kinds.has('platform_status') ? { capacity: s.platform.capacity && Object.fromEntries(['state', 'pct', 'reason_code'].map(k => [k, s.platform.capacity[k]])) } : {}) },
  });
  // (a wall's rights are read again after the summary it waited for: a board switched off meanwhile is not shown with the new numbers)
  app.get('/api/v1/summary', { preHandler: anyRole }, async req => { if (req.user.role !== 'wall') return sharedSummary(); const s = await sharedSummary(); const caps = await wallCaps(req.user); return forWall(s, caps.kinds); });
  app.get('/api/v1/signals', { preHandler: anyRole }, async (req, reply) => {
    const caps = await wallCaps(req.user);
    if (!caps) return signalRows(true);
    if (!caps.kinds.has('signal_table')) return reply.code(403).send({ error: 'not allowed', hint: 'no board of this wall account has a signal table' });
    return (await signalRows()).map(r => ({ ...Object.fromEntries(WALL_SIGNAL.map(k => [k, r[k]])), last_value: r.value_current ? r.last_value : null }));   // (what the table shows, no more)
  });
  // query contract v0.1 (reads.js): paged lists keep their array body, paging is in headers (X-Has-More, X-Next-Before-Id)
  const readsRoute = fn => async (req, reply) => { try { return await fn(req, reply); } catch (e) { if (e instanceof reads.Bad) return reply.code(e.status).send(e.body); throw e; } };
  const reader = person;   // history, series, reports and alerts: not the wall account (it shows its board)
  app.get('/api/v1/signals/:id/transitions', { preValidation: reader, schema: idParam('id') }, readsRoute((req, reply) => reads.transitions(pool, reply, req.params.id, req.query)));
  app.get('/api/v1/signals/:id/series', { preValidation: reader, schema: idParam('id') }, readsRoute(req => reads.series(pool, req.params.id, req.query)));
  app.get('/api/v1/signals/:id/states', { preValidation: reader, schema: idParam('id') }, readsRoute(req => reads.states(pool, req.params.id, req.query)));
  app.get('/api/v1/reports/monthly', { preHandler: reader }, readsRoute(req => reads.monthly(pool, req.query.month)));   // (month omitted: the last whole month)
  app.get('/api/v1/signals/:id/changes', { preValidation: reader, schema: idParam('id') }, readsRoute(req => reads.signalChanges(pool, req.params.id, req.query, req.user.role === 'admin')));
  app.get('/api/v1/signals/:id/daily', { preValidation: reader, schema: idParam('id') }, async req => daily(pool, req.params.id));
  app.get('/api/v1/alerts', { preHandler: reader }, readsRoute((req, reply) => reads.alertList(pool, reply, req.query, works(req))));
  // --- what a shift does with an alert (B5c): acknowledge (with an end), take back the acknowledgement, take, give
  // back, note. Operator and administrator. Each is one transaction: the change (a statement whose WHERE is the rule,
  // alerts.js) and its row in the trail. 404: no such alert; 409: the rule did not hold (the answer says how it is now).
  const shift = need(['admin', 'operator']);
  const ALERT_ID = idParam('id', Number.MAX_SAFE_INTEGER);
  // (plain text: a text that is itself a JSON object or list is never shown as a note — reads.js — so it is not taken as one)
  const noteOf = v => (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= reads.NOTE_MAX && !reads.jsonText(v.trim()) ? v.trim() : null);
  const works = req => req.user.role === 'admin' || req.user.role === 'operator';   // reads notes whole, and the last note in a list
  const alertAction = (name, run) => app.post(`/api/v1/alerts/:id/${name}`, { preValidation: shift, schema: ALERT_ID }, async (req, reply) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const txReq = () => new sql.Request(tx);
      // who is asking, as the account is now — read here and held to the end of the transaction: an account switched
      // off or made a viewer while this request waited does nothing, and the role decides what follows (a takeover)
      const role = await actorRole(txReq, req.user, true);
      if (role !== 'admin' && role !== 'operator') { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
      // then the row, locked: 404 when it is not there; a refusal says how the alert is (nothing changes it meanwhile)
      const now = await engine.alerts.facts(req.params.id, txReq);
      if (!now) { await tx.rollback(); return reply.code(404).send({ error: 'not found' }); }
      const out = await run({ id: req.params.id, user: { ...req.user, role }, body: b, txReq });
      if (out.invalid) { await tx.rollback(); throw new Invalid(Object.values(out.invalid).flat(), out.invalid); }
      if (!out.row) { await tx.rollback(); return reply.code(409).send({ error: out.refused, status: now.status, assignee: now.assignee, ack_by: now.ack_by, ack_utc: now.ack_utc, ack_expires_utc: now.ack_expires_utc, resolved_reason: now.resolved_reason }); }
      await audit(req.user.login, out.action || name, 'alert', req.params.id, out.before || null, out.after || null, txReq);
      await tx.commit();
      return { ok: true, ...(out.answer || {}) };
    } catch (e) { await tx.rollback().catch(() => {}); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
  });
  alertAction('ack', async ({ id, user, body, txReq }) => {
    const invalid = {};
    if (body.note != null && !noteOf(body.note)) invalid.note = [`note must be 1..${reads.NOTE_MAX} characters of plain text`];
    if (body.expires_in_h != null && !isInt(body.expires_in_h, 0, 168)) invalid.expires_in_h = ['expires_in_h must be 0..168 (0: the acknowledgement does not end)'];
    if (Object.keys(invalid).length) return { invalid };
    const rule = settings.ackHours(((await txReq().query("SELECT value FROM setting WHERE [key] = 'ack_expire_h'")).recordset[0] || {}).value);
    let hours = body.expires_in_h;
    if (hours == null) hours = rule;
    else if (user.role !== 'admin') {
      // an operator may end an acknowledgement sooner than the site's rule, not later and not never
      if (rule > 0 && (hours === 0 || hours > rule)) return { invalid: { expires_in_h: [`expires_in_h must be 1..${rule} (the site's rule; an administrator may set more)`] } };
    }
    const note = noteOf(body.note);
    const row = await engine.alerts.ack(id, user.login, { hours, notes: note ? 1 : 0 }, txReq);
    return { row, refused: 'alert is not open', after: row && { status: 'ack', expires_utc: row.ack_expires_utc, ...(note ? { note } : {}) }, answer: row && { expires_utc: row.ack_expires_utc } };
  });
  // a click on what the screen showed a while ago does not land on what is there now: taking an acknowledgement back
  // names it (ack_utc), and an administrator acting on somebody else's alert names that person (from)
  const UTC_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
  const holder = (body, user) => (body.from == null ? { from: null } : typeof body.from !== 'string' || !body.from || body.from.length > 64 ? { invalid: { from: ['from must be a login'] } } : { from: user.role === 'admin' ? body.from : null });
  alertAction('unack', async ({ id, body, txReq }) => {
    const at = typeof body.ack_utc === 'string' && UTC_MS.test(body.ack_utc) ? new Date(body.ack_utc) : null;
    if (!at || Number.isNaN(at.getTime())) return { invalid: { ack_utc: ['ack_utc must be the time of the acknowledgement, as the list gives it'] } };
    const row = await engine.alerts.unack(id, at, txReq);
    return { row, refused: 'alert is not acknowledged, or acknowledged again since', before: row && { status: 'ack', ack_by: row.ack_by, expires_utc: row.ack_expires_utc }, after: { status: 'open' } };
  });
  alertAction('take', async ({ id, user, body, txReq }) => {
    const h = holder(body, user); if (h.invalid) return h;
    const row = await engine.alerts.take(id, user.login, h.from, txReq);
    return { row, refused: 'taken by someone else, or closed', before: row && { assignee: row.was }, after: { assignee: user.login } };
  });
  alertAction('release', async ({ id, user, body, txReq }) => {
    const h = holder(body, user); if (h.invalid) return h;
    const row = await engine.alerts.release(id, user.login, h.from, txReq);
    return { row, refused: 'not yours to give back, nobody has it, or closed', before: row && { assignee: row.was }, after: { assignee: null } };
  });
  alertAction('note', async ({ id, body, txReq }) => {
    const text = noteOf(body.text);
    if (!text) return { invalid: { text: [`text must be 1..${reads.NOTE_MAX} characters of plain text`] } };
    return { row: await engine.alerts.note(id, txReq), after: { text } };
  });
  app.get('/api/v1/alerts/:id/events', { preValidation: reader, schema: ALERT_ID }, readsRoute((req, reply) => reads.alertEvents(pool, reply, req.params.id, req.query, works(req))));
  app.get('/api/v1/alerts/:id', { preValidation: reader, schema: ALERT_ID }, readsRoute(req => reads.alertOne(pool, req.params.id, works(req))));
  // a wall account reads only its own board (and, for a rotation, the boards it shows); board data (summary, signals)
  // is the same for every role. No board assigned: the default wall rotation
  const wallHome = user => (user.role === 'wall' ? user.wallBoard || 'wall-rotate' : null);
  // what a wall account may read: its board and, for a rotation, the boards it shows (uids), and the widget kinds on
  // those of them that are switched on (kinds). Kept 10 s per home; a board save empties it.
  const capsKept = new Map(); let capsGen = 0;   // (a read that began before a board save does not put back what it saw)
  async function wallCaps(user) {
    if (user.role !== 'wall') return null;
    const home = wallHome(user).toLowerCase();   // board uids compare without case, as the database does
    const kept = capsKept.get(home);
    if (kept && Date.now() - kept.at < 10000) return kept;
    const gen = capsGen;
    const rows = (await pool.request().query('SELECT uid, kind, definition_json, enabled FROM board')).recordset;
    const by = new Map(rows.map(r => { let d = {}; try { d = JSON.parse(r.definition_json) || {}; } catch { /* none */ } return [r.uid.toLowerCase(), { ...r, d }]; }));
    const uids = new Set([home]); const b = by.get(home);
    if (b && b.enabled && b.kind === 'rotation') for (const u of b.d.boards || []) uids.add(String(u).toLowerCase());   // a switched-off rotation shows nothing
    const kinds = new Set();
    if (b && b.enabled) for (const u of uids) { const x = by.get(u); if (x && x.enabled && x.kind === 'board') for (const w of x.d.widgets || []) kinds.add(w && w.kind); }
    const caps = { at: Date.now(), uids, kinds };
    if (gen === capsGen) capsKept.set(home, caps);
    return caps;
  }
  const wallBoards = async user => { const c = await wallCaps(user); return c && c.uids; };
  app.get('/api/v1/boards', { preHandler: anyRole }, async req => {
    const rows = (await pool.request().query('SELECT uid, kind, title, version, origin, enabled FROM board ORDER BY kind, uid')).recordset;
    const only = await wallBoards(req.user);
    return only ? rows.filter(r => only.has(r.uid.toLowerCase())) : rows;
  });
  // showing: the boards of a rotation that can be shown now (the wall passes over the others). A save between the two
  // reads shows in the rotation's version, and both are read again: never the boards of before with the state of after.
  const boardRow = async uid => (await pool.request().input('u', sql.NVarChar(64), uid).query('SELECT uid, kind, title, definition_json, version, enabled FROM board WHERE uid = @u')).recordset[0];
  async function readBoard(uid) {
    let b = await boardRow(uid);
    for (let i = 0; ; i++) {
      if (!b || !b.enabled) return null;
      const definition = JSON.parse(b.definition_json); const out = { uid: b.uid, kind: b.kind, title: b.title, version: b.version, definition };
      if (b.kind !== 'rotation') return out;
      const list = (definition.boards || []).map(String); const ask = [...new Set(list)]; const q = pool.request(); ask.forEach((u, n) => q.input(`b${n}`, sql.NVarChar(64), u));
      const on = new Set(ask.length ? (await q.query(`SELECT uid FROM board WHERE uid IN (${ask.map((_, n) => `@b${n}`).join(', ')}) AND kind = 'board' AND enabled = 1`)).recordset.map(r => r.uid.toLowerCase()) : []);
      const now = await boardRow(uid);
      if (now && now.enabled && (now.version === b.version || i === 2)) return { ...out, showing: list.filter(u => on.has(u.toLowerCase())) };
      b = now;
    }
  }
  app.get('/api/v1/boards/:uid', { preHandler: anyRole }, async (req, reply) => {
    const b = await readBoard(req.params.uid);
    // (asked after the read: what a save in between took away from a wall account does not go out)
    const only = await wallBoards(req.user);
    if (only && !only.has(String(req.params.uid).toLowerCase())) return reply.code(403).send({ error: 'not allowed', hint: 'a wall account shows its own board' });
    return b || reply.code(404).send({ error: 'no such board' });
  });

  // --- admin CRUD
  const NEXT_UPDATED = 'CASE WHEN CAST(SYSUTCDATETIME() AS datetime2(3)) > updated_utc THEN CAST(SYSUTCDATETIME() AS datetime2(3)) ELSE DATEADD(millisecond, 1, updated_utc) END';
  // the person saving, read again inside the save's transaction (after its turn came): a save that waited while its
  // sender was demoted, switched off or signed out is not made
  // the role of the account behind this request as it is now, in the caller's transaction (null: switched off, or the
  // session has ended). hold: the account's row stays as read until the transaction ends
  const actorRole = async (txReq, user, hold = false) => ((await txReq().input('u', sql.Int, user.userId).input('h', sql.VarBinary(32), user.sidHash)
    .query(`SELECT u.role FROM app_user u ${hold ? 'WITH (HOLDLOCK, ROWLOCK)' : ''} JOIN app_session s ON s.user_id = u.id WHERE u.id = @u AND u.disabled = 0 AND s.sid_hash = @h AND s.expires_utc > SYSUTCDATETIME()`)).recordset[0] || {}).role || null;
  const actorOk = async (txReq, user, roles = ['admin']) => roles.includes(await actorRole(txReq, user));
  const isBusy = e => e && (e.number === 1205 || e.number === 1222 || e.code === 'ETIMEOUT' || e.code === 'EWRITER_BUSY');
  // administration saves wait for their turn here, holding no database connection (a queue of saves must not take the
  // pool the engine needs); the database lock above stays as the guard across processes
  let gateTail = Promise.resolve();
  // The administration lock, and the database still ours under it: a platform that started meanwhile took the same lock to
  // put its own rows right, and a save of this one that was held up until now would undo that. -> the 503 to send, or null
  async function notMyTurn(txReq) {
    if (!(await adminLock(txReq))) return { error: 'busy', hint: 'another change is being saved; try again' };
    const g = ((await txReq().query("SELECT value FROM setting WHERE [key] = 'engine_generation'")).recordset[0] || {}).value;
    return engine.generation && g != null && Number(g) !== engine.generation ? { error: 'storage_unavailable' } : null;
  }
  async function adminGate(reply, fn) {
    const prev = gateTail; let release; const mine = new Promise(r => { release = r; });
    gateTail = prev.then(() => mine);
    let timer; const turn = await Promise.race([prev.then(() => true), new Promise(r => { timer = setTimeout(() => r(false), 10000); })]);
    clearTimeout(timer);
    if (!turn) { prev.then(release); return reply.code(503).send({ error: 'busy', hint: 'another change is being saved; try again' }); }
    try { return await fn(); } catch (e) { if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; } finally { release(); }
  }
  // checks read through the save's own transaction (req), so what they see is what the save writes against
  const poolReq = () => pool.request();
  async function fcmRows(req = poolReq) { return (await req().query('SELECT source_type, reason_code, overridable FROM failure_class_map')).recordset; }
  async function exists(table, id, req = poolReq) { return (typeof id === 'number' || /^\d+$/.test(String(id))) && isInt(Number(id), 1, 2147483647) && (await req().input('id', sql.Int, Number(id)).query(`SELECT 1 AS x FROM ${table} WHERE id = @id`)).recordset.length === 1; }
  const siteTz = async (req = poolReq) => { const v = ((await req().query("SELECT value FROM setting WHERE [key] = 'display_tz'")).recordset[0] || {}).value; return settings.zoneOr(v); };

  // a name: required, and no longer than its column (said here, not by a truncation error from the database)
  const nameErr = (o, errs, max = 128) => { if (!o.name || typeof o.name !== 'string') errs.push('name is required'); else if (o.name.length > max) errs.push(`name must be at most ${max} characters`); };
  // whom to call: one line of text, or nothing
  const contactErr = (o, errs) => {
    if (o.contact === '' || o.contact === undefined) o.contact = null;
    if (o.contact != null && (typeof o.contact !== 'string' || o.contact.length > 128 || /[\u0000-\u001f\u007f]/.test(o.contact))) errs.push('contact must be one line of at most 128 characters');   // eslint-disable-line no-control-regex
  };
  // The platform's own rows: the target `platform` and the engine's two signals on it (engine.js SELF, CAP). The engine
  // finds them by these fixed names and judges them by rules of its own; every report and count leaves them out by the
  // same names. So nobody renames them, switches them off, or makes a row that would pass for one of them. Asked of the
  // database, which decides what the same name is (letter case, trailing blanks), and whether or not the row exists.
  // What refers to them already — a site signal somebody put on that target or in that category — can still be changed
  // and moved away; only choosing them anew is refused. -> errors as spec.check writes them ("<field> ...")
  async function reservedErrors(table, before, o, req) {
    const errs = [];
    if (table === 'target') {
      const r = (await req().input('n', sql.NVarChar(sql.MAX), o.name).input('b', sql.NVarChar(sql.MAX), before ? before.name : null)
        .query("SELECT CASE WHEN @n = N'platform' THEN 1 ELSE 0 END AS now, CASE WHEN @b = N'platform' THEN 1 ELSE 0 END AS was")).recordset[0];
      if (!r.was) { if (r.now) errs.push('name is reserved: the target of that name is the platform\'s own'); return errs; }
      if (o.name !== before.name && o.name !== 'platform') errs.push('name cannot change: this target is the platform\'s own');
      if (!o.enabled) errs.push('enabled cannot be switched off: this target is the platform\'s own');
    } else if (table === 'signal') {
      const at = async s => (await req().input('c', sql.Int, Number(s.category_id)).input('t', sql.Int, Number(s.target_id)).input('m', sql.NVarChar(64), s.metric)
        .query(`SELECT c.code_own AS category, tg.name_own AS target, CASE WHEN c.code_own = 1 AND tg.name_own = 1 AND @m IN ('self', 'capacity_pct') THEN 1 ELSE 0 END AS own
          FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM signal_category WHERE id = @c AND code = 'platform') THEN 1 ELSE 0 END AS code_own) c
          CROSS JOIN (SELECT CASE WHEN EXISTS (SELECT 1 FROM target WHERE id = @t AND name = N'platform') THEN 1 ELSE 0 END AS name_own) tg`)).recordset[0];
      const was = before ? await at(before) : { category: 0, target: 0, own: 0 };
      if (was.own) return ['this signal is the platform\'s own: it cannot be changed'];
      const now = await at(o);
      if (now.target && !was.target) errs.push('target_id is reserved: that target is the platform\'s own');
      if (now.category && !was.category) errs.push('category_id is reserved: that category is for the platform\'s own signals');
      if (now.own && !errs.length) errs.push('metric is reserved: the platform has its own signal of that name there');
    } else if (table === 'service_target') {
      // (the platform's own trouble is the platform's: it is no part of a business service)
      const r = (await req().input('t', sql.Int, Number(o.target_id)).query("SELECT 1 AS x FROM target WHERE id = @t AND name = N'platform'")).recordset[0];
      if (r) errs.push('target_id is reserved: that target is the platform\'s own');
    } else if (table === 'rag_policy') {
      const r = (await req().input('s', sql.Int, Number(o.signal_id)).query(`SELECT 1 AS x FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target tg ON tg.id = s.target_id WHERE s.id = @s AND ${SYSTEM_SIGNAL}`)).recordset[0];
      if (r) errs.push('signal_id is reserved: the thresholds of the platform\'s own signals are fixed');
    }
    return errs;
  }

  const ENTITIES = {
    targets: { table: 'target', cols: { name: 'str', kind: 'str', contact: 'str', enabled: 'bit' },
      async check(o, errs, before) { nameErr(o, errs); contactErr(o, errs); if (!o.kind || typeof o.kind !== 'string') o.kind = before ? before.kind : 'system'; else if (o.kind.length > 32) errs.push('kind must be at most 32 characters'); } },
    sources: { table: 'source', cols: { source_type: 'str', path: 'str', name: 'str', config_json: 'json', failure_overrides_json: 'json', secret_env_names: 'str', interval_s: 'int', timeout_ms: 'int', max_rows: 'int', max_bytes: 'int', enabled: 'bit' },
      defaults: { path: 'agentless', interval_s: 60, timeout_ms: 5000, max_rows: 100, max_bytes: 1048576, enabled: true, config_json: {} },
      async check(o, errs, before, actor, { req }) {
        nameErr(o, errs);
        const a = adapters.get(o.source_type);
        if (!a) errs.push(`source_type must be one of ${[...adapters.keys()].join(', ')}`);
        if (!['agentless', 'installed'].includes(o.path)) errs.push('path must be agentless or installed');
        const cfg = o.config_json || {};
        noSecretValues(cfg, 'config', errs);
        // switched off as it was: a configuration that was allowed when it was saved must not keep the source running
        const kept = before && !o.enabled && o.source_type === before.source_type && asks(o.source_type, cfg) === asks(before.source_type, storedConfig(before));
        if (a && !kept) errs.push(...a.validate(cfg));
        if (!isInt(o.interval_s, 1, 86400)) errs.push('interval_s must be 1..86400');
        if (!isInt(o.timeout_ms, 100, 120000)) errs.push('timeout_ms must be 100..120000');
        if (!isInt(o.max_rows, 1, 100000)) errs.push('max_rows must be 1..100000');
        if (!isInt(o.max_bytes, 1024, 16 * 1048576)) errs.push('max_bytes must be 1024..16777216');
        if (o.failure_overrides_json) {
          const rows = await fcmRows(req);
          for (const [reason, cls] of Object.entries(o.failure_overrides_json)) {
            const row = rows.find(r => (r.source_type === o.source_type || r.source_type === '*') && r.reason_code === reason);
            if (!row) errs.push(`failure_overrides: unknown reason ${reason}`);
            else if (!row.overridable) errs.push(`failure_overrides: ${reason} cannot be overridden`);
            if (cls !== 'target' && cls !== 'collector') errs.push(`failure_overrides: ${reason} must be target or collector`);
          }
        }
        o.secret_env_names = envNamesOf(cfg) || null;
      } },
    signals: { table: 'signal', cols: { name: 'str', category_id: 'int', target_id: 'int', metric: 'str', instance: 'str', source_id: 'int', stale_after_s: 'int', hold_reason: 'str', enabled: 'bit', required: 'bit', unit: 'str', service_group_id: 'int', config_version: 'int' },
      defaults: { stale_after_s: 300, enabled: true, source_id: null, hold_reason: null, unit: null, service_group_id: null, instance: '', required: true },
      async check(o, errs, before, actor, { req, notes }) {
        nameErr(o, errs);
        if (!/^[A-Za-z0-9_.]{1,64}$/.test(o.metric || '')) errs.push('metric must be letters, digits, _ or .');
        if (o.instance == null) o.instance = '';
        if (typeof o.instance === 'string') o.instance = o.instance.normalize('NFC');   // (as it is compared: what a Mac or a Korean IME sends in parts is one name)
        { const no = instanceError(o.instance); if (no) errs.push(no); }
        if (!(await exists('signal_category', o.category_id, req))) errs.push('category_id does not exist');
        if (!(await exists('target', o.target_id, req))) errs.push('target_id does not exist');
        if (o.source_id != null) {
          const src = await exists('source', o.source_id, req) ? (await req().input('i', sql.Int, Number(o.source_id)).query('SELECT source_type, config_json FROM source WHERE id = @i')).recordset[0] : null;
          if (!src) errs.push('source_id does not exist');
          // An instance on a source that gives one value for each metric, or none on one that gives a value for each row,
          // would be Gray for good. (A signal that is that way already can still be saved: its source was changed later.)
          else if (!errs.length && (!before || before.source_id !== Number(o.source_id) || before.metric !== o.metric || instanceKey(before.instance) !== instanceKey(o.instance))) {
            const many = src.source_type === 'sql_scan' && (storedConfig(src) || {}).instance_column != null && o.metric !== 'row_count';
            if (o.instance && !many) (notes || errs).push('instance must be empty: the source gives one value for each metric');
            else if (!o.instance && many) (notes || errs).push('instance is required: the source gives a value for each row, told apart by its instance column');
          }
        }
        if (o.service_group_id != null && !(await exists('service_group', o.service_group_id, req))) errs.push('service_group_id does not exist');
        if (o.unit != null && (typeof o.unit !== 'string' || o.unit.length > 16)) errs.push('unit must be text of at most 16 characters');
        if (!isInt(o.stale_after_s, 0, 7 * 86400)) errs.push('stale_after_s must be 0..604800');
      } },
    policies: { table: 'rag_policy', cols: { signal_id: 'int', direction: 'str', amber_on: 'float', red_on: 'float', inclusive: 'bit', enter_n: 'int', exit_n: 'int', target_fail_state: 'str', gray_escalate_s: 'int', version: 'int' },
      defaults: { direction: 'high', inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900, amber_on: null, red_on: null, version: 1 },
      async check(o, errs, before, actor, { req }) {
        if (before && (!['number', 'string'].includes(typeof o.signal_id) || Number(o.signal_id) !== before.signal_id)) errs.push('signal_id cannot change: a policy stays with its signal');
        else if (before) o.signal_id = before.signal_id;
        else if (!(await exists('signal', o.signal_id, req))) errs.push('signal_id does not exist');
        if (!['high', 'low'].includes(o.direction)) errs.push('direction must be high or low');
        if (!['red', 'amber'].includes(o.target_fail_state)) errs.push('target_fail_state must be red or amber');
        if (!isInt(o.enter_n, 1, 100)) errs.push('enter_n must be 1..100');
        if (!isInt(o.exit_n, 1, 100)) errs.push('exit_n must be 1..100');
        if (!isInt(o.gray_escalate_s, 0, 7 * 86400)) errs.push('gray_escalate_s must be 0..604800');
        for (const k of ['amber_on', 'red_on']) if (o[k] != null && !Number.isFinite(o[k])) errs.push(`${k} must be a number or null`);
        if (o.amber_on != null && o.red_on != null && (o.direction === 'high' ? o.amber_on > o.red_on : o.amber_on < o.red_on)) errs.push('amber_on must come before red_on in the bad direction');
        if (before) o.version = before.version + 1;
      } },
    channels: { table: 'channel', cols: { name: 'str', kind: 'str', config_json: 'json', enabled: 'bit', group_wait_s: 'int', group_interval_s: 'int', repeat_interval_s: 'int' },
      defaults: { config_json: {}, enabled: false, group_wait_s: 30, group_interval_s: 300, repeat_interval_s: 14400 },
      async check(o, errs) {
        nameErr(o, errs, 64);
        if (!o.kind || typeof o.kind !== 'string' || o.kind.length > 16) errs.push('kind is required (at most 16 characters)');
        noSecretValues(o.config_json || {}, 'config', errs);
        for (const [k, hi] of [['group_wait_s', 86400], ['group_interval_s', 86400], ['repeat_interval_s', 604800]]) if (!isInt(o[k], 0, hi)) errs.push(`${k} must be 0..${hi}`);
        if (o.enabled && o.kind !== 'log') errs.push('stage 1a: only the log channel may be enabled');
        if (o.kind === 'log') {   // the alert file: a name inside the log folder, rotated by size
          const c = o.config_json || {};
          if (typeof c !== 'object' || Array.isArray(c)) errs.push('config must be an object');
          if (c.file != null && !fileNameOk(c.file)) errs.push('config.file must be a file name (letters, digits, . _ -): not a path, not mmp.log, not a device name');
          if (c.max_bytes != null && !isInt(c.max_bytes, 1048576, 1073741824)) errs.push('config.max_bytes must be 1048576..1073741824');
          if (c.keep != null && !isInt(c.keep, 1, 50)) errs.push('config.keep must be 1..50');
        }
      } },
    boards: { table: 'board', key: 'uid', cols: { uid: 'str', kind: 'str', title: 'str', definition_json: 'json', enabled: 'bit', version: 'int', origin: 'str', updated_by: 'str' },
      defaults: { kind: 'board', enabled: true, version: 1, origin: 'user' },
      async check(o, errs, before, actor, { req }) {
        const own = typeof o.uid === 'string' ? o.uid : '';   // (JSON can hold an object there, which is no text)
        if (!/^[a-z0-9-]{1,64}$/.test(own)) errs.push('uid must be lowercase letters, digits or -');
        if (!o.title || typeof o.title !== 'string') errs.push('title is required'); else if (o.title.length > 128) errs.push('title must be at most 128 characters');
        const d = o.definition_json && typeof o.definition_json === 'object' && !Array.isArray(o.definition_json) ? o.definition_json : {};
        // every signed-in account reads a board: nothing secret-looking belongs in one
        // (and nothing more is said about it: the answers below repeat what they refuse)
        if (hasSecret(d) || hasSecret(o.title)) { errs.push('definition: a board holds no passwords, tokens or keys'); return; }
        if (o.kind === 'board') {
          if (!Array.isArray(d.widgets) || !d.widgets.length) errs.push('definition.widgets must be a non-empty list');
          for (const [i, w] of (Array.isArray(d.widgets) ? d.widgets : []).entries()) {
            const at = `definition.widgets.${i}`;
            if (!w || typeof w !== 'object' || Array.isArray(w)) { errs.push(`${at}: every widget is an object`); continue; }
            if (!WIDGETS.includes(w.kind)) errs.push(`${at}.kind ${typeof w.kind === 'string' ? `${JSON.stringify(w.kind)} ` : ''}is not one of ${WIDGETS.join(', ')}`);
            if (w.kind === 'problem_list' && w.options != null && (typeof w.options !== 'object' || Array.isArray(w.options) || (w.options.max !== undefined && !isInt(w.options.max, 1, 50)))) errs.push(`${at}.options.max must be 1..50`);
            if (w.w != null && !isInt(w.w, 1, 12)) errs.push(`${at}.w must be 1..12`);
            for (const k of ['id', 'title']) if (w[k] != null && typeof w[k] !== 'string') errs.push(`${at}.${k} must be text`);   // (the screen prints them)
          }
        } else if (o.kind === 'rotation') {
          if (!Array.isArray(d.boards) || !d.boards.length) errs.push('definition.boards must list board uids');
          else if (d.boards.length > 200) { errs.push('definition.boards must list at most 200 boards'); return; }   // (the wall reads them in one statement)
          const members = [];
          for (const [i, u] of (Array.isArray(d.boards) ? d.boards : []).entries()) {
            if (typeof u !== 'string') { errs.push(`definition.boards.${i}: not the uid of a board`); continue; }
            if (own && u.toLowerCase() === own.toLowerCase()) { errs.push(`definition.boards.${i}: a rotation cannot show itself`); continue; }
            const b = (await req().input('u', sql.NVarChar(64), u).query("SELECT uid, kind FROM board WHERE uid = @u")).recordset[0];
            if (!b || b.kind !== 'board') errs.push(`definition.boards.${i}: ${u} is not a board`); else members.push(b.uid);   // stored as the board has it
          }
          if (Array.isArray(d.boards)) o.definition_json = { ...d, boards: members };
          // this board, shown by another rotation, would make that rotation show a rotation (saves are one at a time)
          for (const r of (await req().input('u', sql.NVarChar(64), own).query("SELECT uid, definition_json FROM board WHERE kind = 'rotation' AND uid <> @u")).recordset) {
            let list = []; try { list = JSON.parse(r.definition_json).boards; } catch { /* none */ }
            if (!Array.isArray(list)) list = [];
            if (list.some(x => typeof x === 'string' && x.toLowerCase() === own.toLowerCase())) errs.push(`rotation ${r.uid} shows this board: it must stay a board`);
          }
          if (!isInt(d.interval_s, 5, 3600)) errs.push('definition.interval_s must be 5..3600');
        } else errs.push('kind must be board or rotation');
        if (before) { o.version = before.version + 1; o.origin = 'user'; }
        o.updated_by = actor;
      } },
    users: { table: 'app_user', cols: { login: 'str', auth: 'str', pw_hash: 'str', role: 'str', disabled: 'bit', wall_board_uid: 'str' }, hidden: ['pw_hash', 'dir_tries', 'dir_tried_utc'],
      defaults: { auth: 'local', disabled: false, wall_board_uid: null },
      async check(o, errs, before, actor, { req, pwHash, samePw }) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(o.login || '')) errs.push('login must be 1..64 letters, digits, _ . -');
        if (!['admin', 'operator', 'viewer', 'wall'].includes(o.role)) errs.push('role must be admin, operator, viewer or wall');
        if (!['local', 'ldap'].includes(o.auth)) errs.push('auth must be local or ldap');
        const dir = o.auth === 'ldap';
        if (dir && String(o.login || '').length > 20) errs.push('login must be at most 20 characters for a directory account (its sAMAccountName)');
        if (dir && o.role === 'wall') errs.push('auth must be local for a wall account');
        if (o.role !== 'wall') o.wall_board_uid = null;   // only a wall account has a wall board; leaving the role clears it
        else if (o.wall_board_uid != null) {
          const wb = (await req().input('u', sql.NVarChar(64), String(o.wall_board_uid)).query('SELECT uid FROM board WHERE uid = @u')).recordset[0];
          if (!wb) errs.push('wall_board_uid: no such board'); else o.wall_board_uid = wb.uid;   // stored as the board has it
        }
        // a wall account's password is on a screen in the hall: an account that stops being one gets a new password (and
        // its sessions end, below)
        if (dir) {
          if (o.password != null) errs.push('password is not kept for a directory account');
          o.pw_hash = null;
        } else if (before && before.auth === 'ldap' && o.password == null) errs.push('password is required when an account stops using the directory');
        else if (before && before.role === 'wall' && o.role !== 'wall' && o.password == null) errs.push('password is required when a wall account gets another role');
        else if (before && before.role === 'wall' && o.role !== 'wall' && samePw) errs.push('password must not be the one the wall account had');
        if (dir) { /* nothing to hash */ } else if (o.password != null) {
          if (typeof o.password !== 'string' || o.password.length < 12 || o.password.length > 1024) errs.push('password must be 12..1024 characters');   // what login accepts
          else o.pw_hash = pwHash;   // hashed before the transaction: scrypt is slow and must not hold the user lock
        } else if (!before) errs.push('password is required');
        delete o.password;
      } },
    service_groups: { table: 'service_group', cols: { name: 'str', contact: 'str', enabled: 'bit' }, defaults: { enabled: true },
      async check(o, errs) { contactErr(o, errs); if (!o.name || String(o.name).length > 128) errs.push('name is required (at most 128 characters)'); } },
    // the systems a service runs on (services.js): what the service's screen lists, and whose signals count for it
    service_targets: { table: 'service_target', cols: { service_group_id: 'int', target_id: 'int', role: 'str', enabled: 'bit' }, defaults: { role: 'other', enabled: true },
      async check(o, errs, before, actor, { req }) {
        if (!(await exists('service_group', o.service_group_id, req))) errs.push('service_group_id does not exist');
        if (!(await exists('target', o.target_id, req))) errs.push('target_id does not exist');
        if (!ROLES.includes(o.role)) errs.push(`role must be one of ${ROLES.join(', ')}`);
      } },
    // maintenance windows (S-31): what they do to state and alerts is the engine's (S-30, maintenance.js)
    maintenance: { table: 'maintenance_window',
      cols: { name: 'str', reason: 'str', scope: 'str', scope_id: 'int', kind: 'str', start_utc: 'date', end_utc: 'date', weekdays: 'int', local_start: 'str', duration_min: 'int', tz: 'str', enabled: 'bit', created_by: 'str' },
      defaults: { scope: 'all', scope_id: null, reason: null, start_utc: null, end_utc: null, weekdays: null, local_start: null, duration_min: null, tz: null, enabled: true },
      async check(o, errs, before, actor, { req }) {
        if (!o.name || String(o.name).length > 128) errs.push('name is required (at most 128 characters)');
        // why: asked of every window made or changed (the first thing anybody asks about a silence afterwards)
        if (typeof o.reason !== 'string' || !o.reason.trim() || o.reason.length > 400) errs.push('reason is required (at most 400 characters)');
        const tables = { service_group: 'service_group', target: 'target', signal: 'signal' };
        if (o.scope === 'all') o.scope_id = null;
        else if (!tables[o.scope]) errs.push('scope must be all, service_group, target or signal');
        else if (!(await exists(tables[o.scope], o.scope_id, req))) errs.push(`scope_id: no such ${o.scope}`);   // existence only: a window over something switched off may still be edited
        if (o.tz == null || o.tz === '') o.tz = await siteTz(req);   // a new window without one: the site's display zone
        if (!settings.usable(o.tz)) errs.push('tz must be a time zone name such as Asia/Seoul');
        if (o.kind === 'once') {
          // whole seconds, as stored (datetime2(0)): checked on what the database will keep
          const utc = v => (typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]/.test(v.trim()) && !/(Z|[+-]\d\d:?\d\d)$/i.test(v.trim()) ? `${v.trim().replace(' ', 'T').replace(/T(\d):/, 'T0$1:')}Z` : v);   // no offset: UTC, not the server's zone
          const sec = v => (v == null ? NaN : Math.floor(new Date(utc(v)).getTime() / 1000) * 1000);
          const a = sec(o.start_utc); const b = sec(o.end_utc);
          if (Number.isFinite(a) && Number.isFinite(b)) { o.start_utc = new Date(a); o.end_utc = new Date(b); }
          if (!Number.isFinite(a) || !Number.isFinite(b)) errs.push('a one-time window needs start_utc and end_utc');
          else if (b <= a) errs.push('end_utc must be after start_utc');
          else if (b - a > 7 * 86400000) errs.push('a one-time window is at most 7 days');
          o.weekdays = null; o.local_start = null; o.duration_min = null;
        } else if (o.kind === 'weekly') {
          if (!isInt(o.weekdays, 1, 127)) errs.push('weekdays must be 1..127 (Mon 1, Tue 2, Wed 4, Thu 8, Fri 16, Sat 32, Sun 64)');
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(o.local_start || '')) errs.push('local_start must be HH:MM (00:00..23:59)');
          if (!isInt(o.duration_min, 1, 1440)) errs.push('duration_min must be 1..1440');
          o.start_utc = null; o.end_utc = null;
        } else errs.push('kind must be once or weekly');
        o.created_by = before ? before.created_by : actor;
      } },
  };

  const TYPES = { str: sql.NVarChar(sql.MAX), json: sql.NVarChar(sql.MAX), int: sql.Int, float: sql.Float, bit: sql.Bit, date: sql.DateTime2(0) };
  // one text for one content: object keys in order (the order of a list is part of its content)
  const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
  // what a source asks. (A body left from when POST was allowed was sent with nothing else: without it it asks the same.)
  const asks = (type, cfg) => canon(type === 'http_check' ? withoutBody(cfg) : cfg);
  // a source's configuration as it is stored (text that is not JSON, written by hand: equal to nothing)
  const storedConfig = r => { try { return typeof r.config_json === 'string' ? JSON.parse(r.config_json) : r.config_json ?? null; } catch { return undefined; } };
  const fromRow = (spec, r) => {
    const o = { ...r };
    for (const [k, t] of Object.entries(spec.cols)) if (t === 'json' && o[k] != null) { try { o[k] = JSON.parse(o[k]); } catch { /* leave text */ } }
    for (const h of spec.hidden || []) delete o[h];
    return o;
  };

  // --- maintenance as people use it (U2b): the snapshot the banner and the screen read, a quick start, ending and
  // extending a running one-time window. The windows themselves are rows of ENTITIES.maintenance (the form's); the
  // engine applies them at its next cycle. Each write: its turn (adminGate), one transaction, the administration lock
  // before any row is read, the actor's role and the window read again under it, a narrow statement, the audit row.
  const MW = ENTITIES.maintenance;
  app.get('/api/v1/maintenance', { preHandler: person }, async req => maintView.list(pool, req.user));
  const mwWrite = (path, run) => app.post(path, { preValidation: need(['admin', 'operator']), ...(path.includes(':id') ? { schema: idParam('id') } : {}) }, (req, reply) => adminGate(reply, async () => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const tx = new sql.Transaction(pool);
    await tx.begin();
    const txReq = () => new sql.Request(tx);
    try {
      { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
      const role = await actorRole(txReq, req.user, true);
      if (role !== 'admin' && role !== 'operator') { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
      await writerLock(txReq, 5000);   // a window decides what an alert may do: before or after the engine's writing for a signal, not in it
      // the database's now in whole seconds, as a window stores its times — cut, not rounded: a window that starts "now" has started
      const now = new Date((await txReq().query("SELECT DATEADD(second, DATEDIFF(second, '2020-01-01', SYSUTCDATETIME()), CAST('2020-01-01' AS datetime2(0))) AS n")).recordset[0].n);
      // (the name the account has now: a rename may have been saved while this request waited for its turn)
      const login = (await txReq().input('u', sql.Int, req.user.userId).query('SELECT login FROM app_user WHERE id = @u')).recordset[0].login;
      const out = await run({ req, body, role, admin: role === 'admin', login, now, txReq });
      if (out.status) { await tx.rollback(); return reply.code(out.status).send(out.body); }
      await audit(login, out.before ? 'update' : 'create', MW.table, out.after.id, out.before ? fromRow(MW, out.before) : null, fromRow(MW, out.after), txReq);
      await tx.commit();
      return reply.code(out.before ? 200 : 201).send(fromRow(MW, out.after));
    } catch (e) { await tx.rollback().catch(() => {}); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
  }));
  const bad = (errs, fields) => ({ status: 400, body: { error: 'invalid', errors: errs, fields } });
  mwWrite('/api/v1/maintenance/quick', async ({ body, admin: isAdmin, login, now, txReq }) => {
    const cycle = settings.whole('cycle_s', ((await txReq().query("SELECT value FROM setting WHERE [key] = 'cycle_s'")).recordset[0] || {}).value);
    const least = Math.max(5, Math.ceil((2 * cycle) / 60) + 1);   // longer than two cycles: the engine has to see it, and then hold for a while
    const most = isAdmin ? maintView.ADMIN_MAX_MIN : maintView.OP_MAX_MIN;
    const fields = {};
    if (body.scope !== 'signal' && !(isAdmin && body.scope === 'target')) fields.scope = [isAdmin ? 'scope must be signal or target' : 'scope must be signal'];
    if (!isInt(body.scope_id, 1, 2147483647)) fields.scope_id = ['scope_id must be a number'];
    if (!isInt(body.minutes, least, most)) fields.minutes = [`minutes must be ${least}..${most}`];
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 400) fields.reason = ['reason is required (at most 400 characters)'];
    if (Object.keys(fields).length) return bad(Object.values(fields).flat(), fields);
    // what it would hold must be there and working; and not held already (a second window would only hide when the first ends)
    // (a signal the engine works on and can hold — not its own, not one whose source is switched off: the list's rule)
    const sig = body.scope === 'signal' ? (await txReq().input('id', sql.Int, body.scope_id).query(`${maintView.WORKING} AND s.id = @id`)).recordset[0]
      : (await txReq().input('id', sql.Int, body.scope_id).query(`SELECT t.id FROM target t WHERE t.id = @id AND t.enabled = 1
          AND (t.name <> N'platform' OR EXISTS (${maintView.WORKING.replace(/^SELECT[\s\S]*?FROM signal s/, 'SELECT 1 FROM signal s')} AND s.target_id = @id))`)).recordset[0];   // (the platform's own target: only when a site signal sits there — its own are never held)
    if (!sig) return bad([`scope_id: no such ${body.scope} that is switched on`], { scope_id: [`no such ${body.scope} that is switched on`] });
    // (no row locks: every write to these rows holds the administration lock this transaction has)
    const live = (await txReq().input('n', sql.DateTime2(0), now).query("SELECT * FROM maintenance_window WHERE enabled = 1 AND (kind = 'weekly' OR (start_utc <= @n AND end_utc > @n))")).recordset.filter(w => inWindow(w, now.getTime()));
    if (body.scope === 'signal') withServices([sig], (await txReq().query(maintView.LINKS)).recordset);   // (a service's window may hold it through its system)
    const held = body.scope === 'signal' ? live.find(w => mwApplies(w, sig)) : live.find(w => w.kind === 'once' && w.scope === 'target' && w.scope_id === body.scope_id);
    if (held) { const cur = maintView.cover(held, now.getTime()).current; return { status: 409, body: { error: 'already_held', window: { id: held.id, name: held.name, scope: held.scope, kind: held.kind, end_utc: cur.endless ? null : new Date(cur.end).toISOString() } } }; }
    const tz = await siteTz(txReq);
    const after = (await txReq().input('r', sql.NVarChar(400), reason).input('sc', sql.NVarChar(16), body.scope).input('sid', sql.Int, body.scope_id).input('n', sql.DateTime2(0), now).input('m', sql.Int, body.minutes)
      .input('tz', sql.NVarChar(64), tz).input('by', sql.NVarChar(64), login)
      .query(`INSERT maintenance_window (name, reason, scope, scope_id, kind, start_utc, end_utc, tz, enabled, created_by) OUTPUT inserted.*
        VALUES ('quick', @r, @sc, @sid, 'once', @n, DATEADD(minute, @m, @n), @tz, 1, @by)`)).recordset[0];
    return { after };
  });
  // a running one-time window, as the caller saw it (updated_utc): theirs to change when they are an administrator, or
  // an operator who made it and could have made it as it is now
  const mwRunning = async ({ req, body, admin: isAdmin, login, now, txReq }) => {
    const w = (await txReq().input('id', sql.Int, Number(req.params.id)).query('SELECT * FROM maintenance_window WITH (UPDLOCK, HOLDLOCK) WHERE id = @id')).recordset[0];
    if (!w) return { status: 404, body: { error: 'not found' } };
    if (!isAdmin && !(w.created_by === login && maintView.operatorRow(w))) return { status: 403, body: { error: 'not allowed', hint: 'an operator changes only the quick maintenance they started' } };
    const seen = typeof body.updated_utc === 'string' ? new Date(body.updated_utc).getTime() : NaN;
    if (!Number.isFinite(seen)) return bad(['updated_utc is required (the window as the list gave it)'], { updated_utc: ['required'] });
    const refuse = error => ({ status: 409, body: { error, current: fromRow(MW, w) } });
    if (w.kind !== 'once') return refuse('weekly');
    if (!w.enabled || !(new Date(w.start_utc) <= now && now < new Date(w.end_utc))) return refuse('not_running');
    if (seen !== new Date(w.updated_utc).getTime()) return refuse('conflict');
    return { w };
  };
  const mwUpdate = (txReq, id, set, bind = r => r) => bind(txReq().input('id', sql.Int, id)).query(`UPDATE maintenance_window SET ${set}, updated_utc = ${NEXT_UPDATED} OUTPUT inserted.* WHERE id = @id`).then(r => r.recordset[0]);
  mwWrite('/api/v1/maintenance/:id/end', async ctx => {
    const r = await mwRunning(ctx); if (!r.w) return r;
    // it ends now; a window that started this very second cannot end after its start (the table's rule): switched off instead
    const after = ctx.now > new Date(r.w.start_utc) ? await mwUpdate(ctx.txReq, r.w.id, 'end_utc = @n', q => q.input('n', sql.DateTime2(0), ctx.now)) : await mwUpdate(ctx.txReq, r.w.id, 'enabled = 0');
    return { before: r.w, after };
  });
  mwWrite('/api/v1/maintenance/:id/extend', async ctx => {
    if (ctx.body.minutes !== 30 && ctx.body.minutes !== 60) return bad(['minutes must be 30 or 60'], { minutes: ['30 or 60'] });
    const r = await mwRunning(ctx); if (!r.w) return r;
    if (!r.w.reason) return { status: 409, body: { error: 'reason_required', hint: 'this window has no reason: give it one in the form first', current: fromRow(MW, r.w) } };
    const end = new Date(new Date(r.w.end_utc).getTime() + ctx.body.minutes * 60000);
    const most = ctx.admin ? maintView.ADMIN_MAX_MIN : maintView.OP_MAX_MIN;
    if (end - new Date(r.w.start_utc) > most * 60000) return { status: 400, body: { error: 'too_long', hint: `at most ${most} minutes from its start` } };
    return { before: r.w, after: await mwUpdate(ctx.txReq, r.w.id, 'end_utc = @e', q => q.input('e', sql.DateTime2(0), end)) };
  });

  for (const [name, spec] of Object.entries(ENTITIES)) {
    const key = spec.key || 'id';
    const keyType = key === 'id' ? sql.Int : sql.NVarChar(64);
    const getOne = async (id, req = poolReq, lock = false) => (await req().input('k', keyType, key === 'id' ? Number(id) : id)
      .query(`SELECT * FROM ${spec.table}${lock ? ' WITH (UPDLOCK, HOLDLOCK)' : ''} WHERE ${key === 'uid' ? 'uid' : 'id'} = @k`)).recordset[0];
    app.get(`/api/v1/admin/${name}`, { preHandler: admin }, async () => (await pool.request().query(`SELECT * FROM ${spec.table}`)).recordset.map(r => (spec.table === 'board' ? { ...fromRow(spec, r), has_preset: PRESET_UIDS.has(String(r.uid).toLowerCase()) } : fromRow(spec, r))));

    // The write itself, inside the caller's transaction (the admin lock is held, the actor checked, the storage lock
    // taken when the table needs it): merge the body into the row as it is, check, write, apply the rules that follow
    // from the change (signal versions, sessions, the last administrator), audit. Used by the forms' save below and by
    // the configuration import (bundle.js), so both go through the same checks. Throws Invalid, or Answer for a reply
    // the caller should send as it is. notes: a list the import gives — what a form would refuse but a running site may
    // already have (and an import has to be able to bring back) is said there instead.
    async function writeRow(txReq, { before = null, body, actor, back = null, pwHash = null, samePw = false, notes = null }) {
      let id;
      const o = before ? { ...fromRow({ ...spec, hidden: [] }, before) } : { ...(spec.defaults || {}) };
      // (a hidden column — the password hash — is never taken from a request: only `password` sets it; nor are the
      // version counters, which the checks keep)
      for (const [c, v] of Object.entries(body)) if ((c in spec.cols && c !== 'config_version' && c !== 'version' && !(spec.hidden || []).includes(c)) || c === 'password') o[c] = v;
      // the signal's meaning: a new version when what it measures changes (thresholds do not count)
      // (its category too: the class of a failure can depend on it. An instance written in another letter case is the same one)
      if (spec.table === 'signal' && before && (['target_id', 'metric', 'source_id', 'unit', 'category_id'].some(c => String(o[c] ?? '') !== String(before[c] ?? '')) || instanceKey(o.instance) !== instanceKey(before.instance))) o.config_version = before.config_version + 1;   // "7" and 7 are the same target
      if (before && key === 'uid') o.uid = before.uid;
      const errs = [];
      await spec.check(o, errs, before, actor, { req: txReq, pwHash, samePw, notes });
      if (errs.length) throw new Invalid(errs, fieldsOf(spec.cols, errs, 'config_json' in spec.cols ? 'config_json' : null));
      const own = await reservedErrors(spec.table, before, o, txReq);
      if (own.length) throw new Invalid(own, fieldsOf(spec.cols, own), 'reserved');
      if (back) {
        o.origin = back.origin;
        // what the board has already (as the checks leave it): nothing to write, no new version
        if (['title', 'kind', 'origin'].every(c => o[c] === before[c]) && canon(o.definition_json) === canon(fromRow(spec, before).definition_json)) throw new Answer(400, { error: 'nothing_to_revert', hint: 'the board already has this content' });
      }
      const cols = Object.keys(spec.cols).filter(c => c in o && !(key === 'id' && c === 'id'));
      const r = txReq();
      for (const c of cols) {
        let v = o[c];
        if (spec.cols[c] === 'json') v = v == null ? null : JSON.stringify(v);
        if (spec.cols[c] === 'bit') v = v == null ? null : !!v;
        if (spec.cols[c] === 'date') v = v == null ? null : new Date(v);
        r.input(c, TYPES[spec.cols[c]], v);
      }
      if (before) {
        r.input('k', keyType, before[key]);
        await r.query(`UPDATE ${spec.table} SET ${cols.filter(c => c !== key).map(c => `[${c}] = @${c}`).join(', ')}, updated_utc = ${NEXT_UPDATED} WHERE ${key} = @k`).catch(e => {
          if (e.number === 2627 || e.number === 2601) throw duplicate(spec.table);
          throw e;
        });
        id = before[key];
      } else {
        const ins = await r.query(`INSERT ${spec.table} (${cols.map(c => `[${c}]`).join(', ')}) OUTPUT inserted.${key} AS k VALUES (${cols.map(c => `@${c}`).join(', ')})`).catch(e => {
          if (e.number === 2627 || e.number === 2601) throw duplicate(spec.table);
          throw e;
        });
        id = ins.recordset[0].k;
      }
      // the last active administrator with a password kept here cannot be disabled, demoted or handed to the directory: the
      // platform refuses to start without one (S-26), and with the directory away nobody else could get in.
      // Checked after every user change, inside the transaction, with locks held to the end.
      if (spec.table === 'app_user' && before) {
        const n = (await txReq().query("SELECT COUNT(*) AS n FROM app_user WITH (UPDLOCK, HOLDLOCK) WHERE role = 'admin' AND disabled = 0 AND auth = 'local'")).recordset[0].n;
        if (!n) throw new Invalid(['this is the last active administrator with a local password']);
        // another name, another way in, or switched off and on: the directory attempts counted so far were another account's, or the administrator lets them start over
        if (['login', 'auth', 'disabled'].some(c => o[c] !== before[c])) await txReq().input('id', sql.Int, id).query('UPDATE app_user SET dir_tries = 0, dir_tried_utc = NULL WHERE id = @id');
      }
      // a source collecting differently (type or configuration): every signal it feeds means something new
      if (spec.table === 'source' && before && (o.source_type !== before.source_type || asks(o.source_type, o.config_json ?? null) !== asks(before.source_type, storedConfig(before)))) {
        await txReq().input('id', sql.Int, id).query('UPDATE signal SET config_version = config_version + 1 WHERE source_id = @id');
      }
      const after = await getOne(id, txReq);
      // switched off, a new password, or no longer a wall account: that account's sessions end with this save
      // (session() also checks the first two on every request; the role is read live)
      if (spec.table === 'app_user' && before && (after.disabled || after.pw_hash !== before.pw_hash || after.auth !== before.auth || (after.auth === 'ldap' && after.login !== before.login) || (before.role === 'wall' && after.role !== 'wall'))) await txReq().input('u', sql.Int, before.id).query('DELETE FROM app_session WHERE user_id = @u');
      // a renamed account keeps the alerts it has taken (they are held by login): the old name holds nothing, so
      // an account given that name later is not their owner
      if (spec.table === 'app_user' && before && after.login !== before.login) await txReq().input('o', sql.NVarChar(64), before.login).input('n', sql.NVarChar(64), after.login).query("UPDATE alert SET assignee = @n WHERE assignee = @o AND status <> 'resolved'; UPDATE maintenance_window SET created_by = @n, updated_utc = " + NEXT_UPDATED + " WHERE created_by = @o");   // (and the maintenance windows they made: theirs to end)
      await audit(actor, back ? 'revert' : before ? 'update' : 'create', spec.table, id, before ? fromRow(spec, before) : null, back ? { ...fromRow(spec, after), reverted_to: back.to } : fromRow(spec, after), txReq);
      return { id, after };
    }
    spec.writeRow = writeRow; spec.getOne = getOne; spec.keyName = key;

    // One transaction: the row is read again under an update lock (S-32: never merged into a copy read before), the
    // editor's copy is compared with it when the editor sends what it read (expected_updated_utc, or expected_version for
    // boards and policies) — a save over someone else's change is refused with 409 and the current row — then checked
    // (the checks read through the same transaction), written, and audited.
    // revert (boards): after the row is locked and the version compared, `revert(before, txReq)` gives what to write —
    // { cols, origin, to } — or { status, body } to answer with. Everything else is the save it always was.
    async function save(req, reply, k, { revert = null } = {}) {
      let body = req.body && typeof req.body === 'object' ? req.body : {};
      const pwHash = spec.table === 'app_user' && typeof body.password === 'string' && body.password.length >= 12 && body.password.length <= 1024 ? await hashPassword(body.password) : null;
      // whether the password sent is the one the account has now (checked here, outside the transaction; `had` is the
      // hash it was checked against — the save goes on only if the row still carries it)
      // (null: a directory account has none)
      let had; let samePw = false;
      if (pwHash && k != null) { const row = await getOne(k); if (row) { had = row.pw_hash; samePw = had != null && await verifyPassword(body.password, had); } }
      const tx = new sql.Transaction(pool);
      await tx.begin();
      const txReq = () => new sql.Request(tx);
      let after, id, before = null;
      try {
        // administration saves one at a time, taken before any row is read: checks that read other rows (the last
        // administrator, boards a rotation shows) see no save in between, two saves never wait on each other's rows, and
        // a save stuck behind a lock holds one connection while the others give up after 10 s instead of filling the pool
        { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
        if (!(await actorOk(txReq, req.user))) { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
        // a change to what a signal means (S-29) is made under the storage writer lock (admin lock, then storage lock; the
        // engine never takes the admin lock): no ingest transaction runs between its version check and its commit
        // Which service a system belongs to, when maintenance is and what is switched off decide whether an alert may open: the
        // engine asks again under the same lock (holdNow, active), so once such a save is answered nothing opens against it.
        if (['signal', 'source', 'target', 'service_target', 'maintenance_window'].includes(spec.table)) await writerLock(txReq, 5000);   // within the save's 10 s turn; busy is 503
        if (k != null) {
          before = await getOne(k, txReq, true);
          if (!before) { await tx.rollback(); return reply.code(404).send({ error: 'not found' }); }
          const stale = (body.expected_updated_utc != null && new Date(body.expected_updated_utc).getTime() !== new Date(before.updated_utc).getTime())
            || (body.expected_version != null && before.version != null && Number(body.expected_version) !== before.version);
          if (stale) { await tx.rollback(); return reply.code(409).send({ error: 'conflict', current: fromRow(spec, before) }); }
        }
        let back = null;
        if (revert) {
          back = await revert(before, txReq);
          if (back.status) { await tx.rollback(); return reply.code(back.status).send(back.body); }
          body = back.cols;
        }
        if (had !== undefined && before && before.pw_hash !== had) { await tx.rollback(); return reply.code(409).send({ error: 'conflict', current: fromRow(spec, before) }); }
        ({ id, after } = await writeRow(txReq, { before, body, actor: req.user.login, back, pwHash, samePw }));
        await tx.commit();
      } catch (e) { await tx.rollback().catch(() => {}); if (e instanceof Answer) return reply.code(e.status).send(e.body); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
      // a collection waiting in line is not started on what was read before this save (engine.js)
      if (['source', 'signal', 'target', 'service_target'].includes(spec.table) && engine.configChanged) engine.configChanged();
      if (spec.table === 'board') { capsGen++; capsKept.clear(); }
      return reply.code(before ? 200 : 201).send(fromRow(spec, after));
    }
    app.post(`/api/v1/admin/${name}`, { preHandler: admin }, (req, reply) => adminGate(reply, () => save(req, reply, null)));
    app.put(`/api/v1/admin/${name}/:k`, { preValidation: admin, schema: key === 'id' ? idParam('k') : undefined }, (req, reply) => adminGate(reply, () => save(req, reply, req.params.k)));
    // A board as it was (U3b): an earlier version out of the trail, or its preset — written as a new version, so
    // nothing is lost by it. Whether the board is shown (enabled) is not part of a version: it stays as it is.
    if (spec.table === 'board') app.post('/api/v1/admin/boards/:k/revert', { preValidation: admin }, (req, reply) => {
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const to = b.to && typeof b.to === 'object' && !Array.isArray(b.to) ? b.to : {};
      const errs = [];
      if (!(Number.isInteger(b.expected_version) && b.expected_version >= 1)) errs.push('expected_version is required: the version of the board this was decided on');
      const byAudit = typeof to.audit_id === 'string' && /^[1-9]\d{0,18}$/.test(to.audit_id) && BigInt(to.audit_id) <= 9223372036854775807n;
      if ((to.preset === true) === byAudit || Object.keys(to).length !== 1) errs.push('to is { "audit_id": "<id>" } or { "preset": true }');
      if (errs.length) throw new Invalid(errs);
      return adminGate(reply, () => save(req, reply, req.params.k, { revert: async (before, txReq) => {
        if (to.preset) {
          const p = PRESETS.find(x => x.uid.toLowerCase() === String(before.uid).toLowerCase());
          return p ? { cols: { title: p.title, kind: p.kind, definition_json: JSON.parse(JSON.stringify(p.definition)) }, origin: 'preset', to: 'preset' } : { status: 404, body: { error: 'no_preset', hint: 'this board did not come with the product' } };
        }
        // the row of this board's own history (the stored uid; the database compares uids its way), whole and typed
        const row = (await txReq().input('id', sql.BigInt, to.audit_id).input('u', sql.NVarChar(64), before.uid).query("SELECT after_json FROM audit_log WHERE id = @id AND entity = 'board' AND entity_id = @u AND action IN ('create', 'update', 'revert')")).recordset[0];
        let v = null; try { v = row && row.after_json ? JSON.parse(row.after_json) : null; } catch { /* not a version */ }
        const d = v && v.definition_json;
        // (a row filed under this board that says it is another board's is not this board's version)
        const whole = v && typeof v === 'object' && (v.uid == null || String(v.uid).toLowerCase() === String(before.uid).toLowerCase()) && typeof v.title === 'string' && ['board', 'rotation'].includes(v.kind) && d && typeof d === 'object' && !Array.isArray(d);
        // (a definition with something secret-looking in it never was one this product saved: not brought back to where every account reads it)
        if (!whole || hasSecret(d) || hasSecret(v.title)) return { status: 404, body: { error: 'no_such_version', hint: 'not a version of this board' } };
        return { cols: { title: v.title, kind: v.kind, definition_json: d }, origin: 'user', to: String(to.audit_id) };
      } }));
    });
  }
  // --- diagnostics (D1): the full view for the site's screen; the share text (safe fields only) for a support conversation;
  // one source collected now with its saved settings, nothing saved (one at a time)
  // the host: the files-and-process facts once per process (the executable's hash), the PowerShell check only when asked
  let hostPassive = null; let hostChecked = null; let hostChecking = false;
  const hostFacts = async () => hostChecked || await (hostPassive ||= probeHost({ active: false, env: diag.env || process.env, sea: inSea }).catch(() => null));
  const diagnose = async () => collectDiagnostics({ pool, engine, log, env: diag.env || process.env, logDir: diag.logDir, runDir: diag.runDir, lock: diag.lock, startedMs: diag.startedMs,
    host: await hostFacts(), maintenance: diag.maintenance, tls: diag.tlsMode ? { mode: diag.tlsMode, cert: tlsFacts } : null, secrets: diag.secrets || null, envFile: diag.envFile || null, directory: directory ? stateOf(directory) : null });
  app.get('/api/v1/admin/diagnostics', { preHandler: admin }, async (req, reply) => { reply.header('cache-control', 'no-store'); return diagnose(); });
  app.get('/api/v1/admin/diagnostics/share', { preHandler: admin }, async (req, reply) => reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(shareText(await diagnose())));
  // D2: the site environment check (one Windows PowerShell: DPAPI, language mode, elevation, executable ACL). It starts a
  // process a security product may watch, so only on an explicit request — a JSON body (as the source test), audited first
  app.post('/api/v1/admin/diagnostics/host-check', { preValidation: admin }, async (req, reply) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return reply.code(415).send({ error: 'json_body_required' });
    if (hostChecking) return reply.code(429).send({ error: 'busy', hint: 'one check at a time' });
    hostChecking = true;
    try {
      await audit(req.user.login, 'host_check', 'diagnostics', null, null, null);
      const h = await (diag.probeHost || probeHost)({ active: true, env: diag.env || process.env, sea: inSea });
      hostChecked = h;
      log({ event: 'host_check_done', ms: h.ps ? h.ps.ms : 0, code: h.ps ? h.ps.run : h.platform });
      reply.header('cache-control', 'no-store');
      return await diagnose();   // await: one at a time until the answer is built
    } finally { hostChecking = false; }
  });
  // aborted when the browser leaves. The request's own "close" has already fired once its body was read; the response's
  // "close" before it finished is the client going away — and that may have been while the route was still checking
  const goneOf = reply => {
    const gone = new AbortController(); const raw = reply.raw;
    if (raw.destroyed) gone.abort(); else raw.on('close', () => { if (!raw.writableFinished) gone.abort(); });
    return gone;
  };
  let probing = false;   // this route between its checks and the engine's test; the engine holds a source until its call ends
  app.post('/api/v1/admin/diagnostics/sources/:id/probe', { preValidation: admin, schema: idParam('id') }, async (req, reply) => {
    // a JSON body is required: a page of another origin cannot send one without a preflight this server never answers,
    // and a form or a bodiless request has none (SameSite does not cover a different port of the same host)
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return reply.code(415).send({ error: 'json_body_required' });
    if (probing || engine.probingCount > 0) return reply.code(429).send({ error: 'busy', hint: 'one source test at a time' });
    probing = true;
    try {
      const src = (await pool.request().input('id', sql.Int, req.params.id).query('SELECT * FROM source WHERE id = @id')).recordset[0];
      if (!src) return reply.code(404).send({ error: 'not found' });
      if (engine.running.has(src.id)) return reply.code(429).send({ error: 'busy', hint: 'the engine is collecting this source now; try again in a moment' });
      let cfg = {}; try { cfg = JSON.parse(src.config_json || '{}'); } catch { /* the adapter reports it */ }
      if (!engine.gateFree) return reply.code(429).send({ error: 'busy', hint: 'every collection place is taken; try again in a moment' });   // before the audit row: a test that cannot start leaves none
      // audited (by the engine's `before`, once the test has its place) before the target is touched: a test that ran always has its row, a failed write stops it, and one that found no place leaves none
      const gone = goneOf(reply);
      const r = await engine.probe(src, { signal: gone.signal, before: () => audit(req.user.login, 'probe', 'source', src.id, null, { method: cfg.method || null }) });
      if (r.busy) return reply.code(429).send({ error: 'busy', hint: 'this source is still being tested or collected' });
      const out = { source_id: src.id, ms: r.ms, timed_out: !!r.timed_out, ...listed(await withWould(src.id, src.source_type, r.samples.map(x => ({ metric: x.metric, instance: x.instance === undefined ? '' : x.instance, quality: x.quality, reason_code: x.reason_code || null, value: x.value ?? null })))) };
      log({ event: 'probe_done', ms: out.ms, count: r.samples.length, reason: (out.samples.find(x => x.quality !== 'ok') || {}).reason_code || null });
      return out;
    } finally { probing = false; }
  });

  // What one collected value would be by itself under each signal's thresholds (U3a): for the signals of a saved
  // source that the engine evaluates (signal and target switched on) and whose metric and instance the sample carries. One sample's
  // threshold class only — the consecutive-N rule, holds and staleness are the engine's. default: no policy saved (the
  // engine's default applies); held: the signal is shown as held now.
  // missing: the signals this answer has no value for (no such column, no such instance, or what is there is not a number).
  // read: the samples a signal reads.
  async function withWould(sourceId, sourceType, samples) {
    const sigs = (await pool.request().input('s', sql.Int, sourceId).query(`SELECT s.id, s.name, s.metric, s.instance, st.hold_kind, p.direction, p.amber_on, p.red_on, p.inclusive, p.signal_id AS has_policy
      FROM signal s JOIN target t ON t.id = s.target_id LEFT JOIN rag_policy p ON p.signal_id = s.id LEFT JOIN signal_state st ON st.signal_id = s.id
      WHERE s.source_id = @s AND s.enabled = 1 AND t.enabled = 1 ORDER BY s.id`)).recordset;
    // the engine reads one sample per signal (services.js pickSample): only that one is judged here
    if (samples.some(x => x.metric === '*')) return { samples };   // (nothing came at all: that is about every signal)
    const own = new Set(samples); const reads = new Map(); const missing = [];
    for (const g of sigs) {
      const x = pickSample(samples, g, sourceType);
      if (!own.has(x) || x.quality !== 'ok') missing.push({ signal_id: g.id, name: g.name, metric: g.metric, instance: g.instance, reason_code: x.reason_code });
      if (!own.has(x)) continue;
      if (!reads.has(x)) reads.set(x, []);
      reads.get(x).push(g);
    }
    return { missing, read: samples.map(x => reads.has(x)), samples: samples.map(x => (x.quality !== 'ok' || typeof x.value !== 'number' ? x : { ...x, would: (reads.get(x) || []).map(g => ({ signal_id: g.id, name: g.name,
      state: rag.classifyValue(g.has_policy ? g : POLICY_DEFAULT, x.value), default: !g.has_policy, held: !!g.hold_kind })) })) };
  }
  // A query of one row per drive or job can bring thousands of values: the answer carries the first ones and those that a
  // signal reads, and says how many it left out.
  const LISTED = 200;
  const listed = ({ samples, read = [], missing = [] }) => {
    const kept = samples.filter((x, i) => i < LISTED || read[i]);
    return { samples: kept, more: samples.length - kept.length, ...(missing.length ? { missing: missing.slice(0, LISTED), missing_more: Math.max(0, missing.length - LISTED) } : {}) };
  };

  // "Collect once now" for a draft that is not saved (the form of U3a): the same checks as a save, read-only requests
  // only (refused before anything is sent), the engine's deadline and cancel, nothing stored. One test at a time, shared
  // with the saved-source test above. The statement guard is a guard against mistakes; what keeps a SQL test from
  // writing is the collecting login's read-only permissions.
  app.post('/api/v1/admin/sources/test', { preValidation: admin }, async (req, reply) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return reply.code(415).send({ error: 'json_body_required' });
    if (probing || engine.probingCount > 0) return reply.code(429).send({ error: 'busy', hint: 'one source test at a time' });
    probing = true;   // taken before the first await: two requests cannot both pass the check above
    try {
      if (engine.stopped && engine.stopping) return reply.code(503).send({ error: 'stopping' });
      const errs = [];
      const a = adapters.get(b.source_type);
      if (!a) errs.push(`source_type must be one of ${[...adapters.keys()].join(', ')}`);
      const cfg = b.config_json;
      if (cfg == null || typeof cfg !== 'object' || Array.isArray(cfg)) errs.push('config_json must be an object');
      else {
        // read-only first: a request that could change something is named as that (422), whatever else is wrong with it
        const ro = a ? a.readOnly(cfg) : null;
        if (ro) return reply.code(422).send({ error: 'read_only_required', hint: ro });
        noSecretValues(cfg, 'config', errs); if (a) errs.push(...a.validate(cfg));
      }
      // the saved source this draft is an edit of: the test runs under its id (the cycle does not collect it meanwhile)
      let sid = -1;
      if (b.source_id != null) {
        if (!(await exists('source', b.source_id))) errs.push('source_id does not exist'); else sid = Number(b.source_id);
        if (sid > 0 && engine.running.has(sid)) return reply.code(429).send({ error: 'busy', hint: 'the engine is collecting this source now; try again in a moment' });
      }
      const lim = { timeout_ms: b.timeout_ms ?? 5000, max_rows: b.max_rows ?? 100, max_bytes: b.max_bytes ?? 1048576 };
      if (!isInt(lim.timeout_ms, 100, 30000)) errs.push('timeout_ms must be 100..30000');
      if (!isInt(lim.max_rows, 1, 100000)) errs.push('max_rows must be 1..100000');
      if (!isInt(lim.max_bytes, 1024, 16 * 1048576)) errs.push('max_bytes must be 1024..16777216');
      const fcm = (await pool.request().query('SELECT * FROM failure_class_map')).recordset;
      let category = null;
      if (b.category != null) {
        category = typeof b.category === 'string' ? (await pool.request().input('c', sql.NVarChar(32), b.category).query('SELECT code FROM signal_category WHERE code = @c')).recordset[0] : null;
        if (!category) errs.push('category must be a signal category code');
      }
      const overrides = b.failure_overrides_json ?? null;
      if (overrides != null) {
        if (typeof overrides !== 'object' || Array.isArray(overrides)) errs.push('failure_overrides_json must be an object');
        else for (const [reason, cls] of Object.entries(overrides)) {
          const row = fcm.find(r => (r.source_type === b.source_type || r.source_type === '*') && r.reason_code === reason);
          if (!row) errs.push(`failure_overrides: unknown reason ${reason}`);
          else if (!row.overridable) errs.push(`failure_overrides: ${reason} cannot be overridden`);
          if (cls !== 'target' && cls !== 'collector') errs.push(`failure_overrides: ${reason} must be target or collector`);
        }
      }
      if (errs.length) return reply.code(400).send({ error: 'validation', details: errs, errors: errs, fields: fieldsOf(ENTITIES.sources.cols, errs, 'config_json') });
      if (!engine.gateFree) return reply.code(429).send({ error: 'busy', hint: 'every collection place is taken; try again in a moment' });
      // audited the same way; the configuration itself is not copied into the trail
      const gone = goneOf(reply);
      const r = await engine.probe({ id: sid, source_type: b.source_type, config_json: JSON.stringify(cfg), ...lim }, { signal: gone.signal, before: () => audit(req.user.login, 'test', 'source_draft', null, null, { source_type: b.source_type, method: b.source_type === 'http_check' && typeof cfg.method === 'string' ? cfg.method : null }) });
      if (r.busy) return reply.code(429).send({ error: 'busy', hint: 'one source test at a time' });
      const classify = makeClassifier(fcm);
      const samples = r.samples.map(x => {
        const c = x.quality === 'ok' ? { quality: 'ok', reason_code: null } : classify(b.source_type, x.reason_code, category ? category.code : null, overrides);
        return { metric: x.metric, instance: x.instance === undefined ? '' : x.instance, quality: c.quality, reason_code: c.reason_code, value: x.quality === 'ok' ? x.value ?? null : null };
      });
      log({ event: 'draft_test_done', ms: r.ms, count: samples.length, reason: (samples.find(x => x.quality !== 'ok') || {}).reason_code || null });
      reply.header('cache-control', 'no-store');
      return { ms: r.ms, timed_out: !!r.timed_out, classified_for: category ? category.code : null, ...listed(sid > 0 ? await withWould(sid, b.source_type, samples) : { samples }) };
    } finally { probing = false; }
  });

  // Policy preview (U3a): the signal's collected values of the last 24 hours, judged again from "unknown" with the
  // draft thresholds and with the saved ones (or the engine's default) — how often each would have turned amber and
  // red. Samples only: holds, staleness and switched-off periods are not replayed. Reads only, nothing is written.
  // One at a time for the whole platform (a replay is a large read on the pool the engine writes with); the query is
  // cancelled when the browser goes away and the place is kept until it has really ended.
  const PREVIEW_ROWS = 20000; const PREVIEW_POINTS = 2000; const PREVIEW_KEYS = ['direction', 'amber_on', 'red_on', 'inclusive', 'enter_n', 'exit_n', 'target_fail_state', 'gray_escalate_s'];
  let previewing = false;
  app.post('/api/v1/admin/policies/preview', { preValidation: admin }, async (req, reply) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return reply.code(415).send({ error: 'json_body_required' });
    if (previewing) return reply.code(429).send({ error: 'busy', hint: 'one preview at a time' });
    previewing = true;
    // listened to from the start: a browser that leaves during the first lookups starts no large read
    let gone = false; let q = null;
    reply.raw.on('close', () => { if (!reply.raw.writableFinished) { gone = true; try { if (q) q.cancel(); } catch { /* not started or already done */ } } });
    try {
      const sig = (await exists('signal', b.signal_id)) ? (await pool.request().input('id', sql.Int, Number(b.signal_id)).query('SELECT id, config_version FROM signal WHERE id = @id')).recordset[0] : null;
      if (!sig) throw new Invalid(['signal_id does not exist'], { signal_id: ['signal_id does not exist'] });
      const savedRow = (await pool.request().input('id', sql.Int, sig.id).query('SELECT * FROM rag_policy WHERE signal_id = @id')).recordset[0] || null;
      const draft = { ...(savedRow || ENTITIES.policies.defaults), signal_id: sig.id };
      for (const k of PREVIEW_KEYS) if (k in b) draft[k] = b[k];
      const errs = [];
      await ENTITIES.policies.check(draft, errs, null, req.user.login, { req: poolReq });
      if (errs.length) throw new Invalid(errs, fieldsOf(ENTITIES.policies.cols, errs));
      const to = new Date(); const from = new Date(to.getTime() - 86400e3);
      if (gone) return reply;
      q = pool.request();
      let rows;
      try {
        rows = (await q.input('id', sql.Int, sig.id).input('v', sql.Int, sig.config_version).input('from', sql.DateTime2(3), from).input('n', sql.Int, PREVIEW_ROWS + 1)
          .query('SELECT TOP (@n) observed_utc, value, quality FROM sample_raw WHERE signal_id = @id AND config_version = @v AND observed_utc >= @from ORDER BY observed_utc DESC, ingest_seq DESC')).recordset;
      } catch (e) { if (gone) return reply; throw e; }
      const truncated = rows.length > PREVIEW_ROWS;
      rows = rows.slice(0, PREVIEW_ROWS).reverse();   // oldest first, as they were evaluated
      const Q = ['ok', 'target_fail', 'collector_fail'];
      const count = policy => {
        let st = null; const n = { amber: 0, red: 0 };
        for (const r of rows) {
          const out = rag.evaluate(policy, st, { ts_utc: r.observed_utc, value: r.quality === 0 ? r.value : null, quality: Q[r.quality], reason_code: null }, r.observed_utc);
          if (out.transition && out.transition.to_state in n) n[out.transition.to_state]++;
          st = out.next;
        }
        return n;
      };
      const step = Math.max(1, Math.ceil(rows.length / PREVIEW_POINTS));
      reply.header('cache-control', 'no-store');
      return { signal_id: sig.id, config_version: sig.config_version, from_utc: rows.length && truncated ? rows[0].observed_utc : from, to_utc: to, samples: rows.length, truncated,
        baseline: savedRow ? 'saved' : 'default', draft: count(draft), current: count(savedRow || POLICY_DEFAULT),
        points: rows.filter((r, i) => i % step === 0).map(r => [new Date(r.observed_utc).getTime(), r.quality === 0 ? r.value : null]) };
    } finally { previewing = false; }
  });

  app.get('/api/v1/admin/categories', { preHandler: admin }, async () => (await pool.request().query('SELECT * FROM signal_category ORDER BY sort')).recordset);
  app.get('/api/v1/admin/failure-classes', { preHandler: admin }, async () => (await pool.request().query('SELECT * FROM failure_class_map ORDER BY source_type, reason_code')).recordset);
  // --- I1: configuration bundles (bundle.js). preview and apply run the same import in one transaction through the
  // forms' own row write; preview always rolls it back, apply commits only when the plan it computes has the
  // fingerprint the caller saw in a preview (the bundle, the mode, this database, the rows read and what would be done).
  // The rolled-back preview takes the save locks for its moment, like a save; identity numbers it used are skipped.
  async function configRun(req, reply, commit) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const mode = body.mode == null ? 'create_only' : body.mode;
    if (!['create_only', 'update'].includes(mode)) return reply.code(400).send({ error: 'invalid', errors: ['mode must be create_only or update'] });
    if (commit && (typeof body.plan !== 'string' || !/^[0-9a-f]{64}$/.test(body.plan))) return reply.code(400).send({ error: 'invalid', errors: ['plan: the fingerprint of a preview is required'] });
    const schemaVersion = (await pool.request().query('SELECT MAX(version) AS v FROM schema_version')).recordset[0].v;
    const pre = bundle.prepare(body.bundle, body.values, { schemaVersion });
    if (!pre.ok) return reply.code(422).send({ error: 'bundle_refused', errors: pre.errors.slice(0, 200), errors_total: pre.errors.length });
    const tx = new sql.Transaction(pool);
    await tx.begin();
    const txReq = () => new sql.Request(tx);
    let out, print;
    try {
      { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
      if (!(await actorOk(txReq, req.user))) { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
      // the storage lock, as a form save of a source, a signal or a system's service takes it — but only when existing ones
      // can change (update): rows that are only created change no signal's meaning, and a long create-only import or preview
      // must not hold the engine's writes (a link that is created takes the lock at the end: below)
      if (mode === 'update' && ['targets', 'sources', 'signals', 'service_targets'].some(k => pre.resolved[k].length)) await writerLock(txReq, 5000);
      const idRow = (await txReq().query('SELECT DB_NAME() AS d, @@SERVERNAME AS s, (SELECT CONVERT(varchar(33), create_date, 126) FROM sys.databases WHERE database_id = DB_ID()) AS c')).recordset[0];
      out = await bundle.run({ ENTITIES, txReq, fromRow, actor: req.user.login, Invalid, values: body.values || {}, labels: pre.labels }, pre.resolved, { mode });
      print = bundle.fingerprint(pre.digest, mode, `${idRow.s}/${idRow.d}/${idRow.c}`, out);
      const answer = { name: pre.resolved.name, mode, fingerprint: print, counts: out.counts, impact: out.impact, plan: out.plan.map(({ base, ...p }) => p) };
      if (!commit) { await tx.rollback(); return reply.send({ ...answer, applied: false, ok: out.errors === 0 }); }
      if (out.errors) { await tx.rollback(); return reply.code(422).send({ error: 'bundle_refused', ...answer, applied: false }); }
      if (print !== body.plan) { await tx.rollback(); return reply.code(409).send({ error: 'plan_changed', hint: 'the configuration or the bundle changed since the preview: preview again', ...answer, applied: false }); }
      // one row for the import itself: which bundle (its name and digest), how it went — never the values
      await audit(req.user.login, 'import', 'config', pre.resolved.name || '-', null, { bundle_sha256: pre.digest, mode, counts: out.counts, impact: out.impact }, txReq);
      const wrote = kinds => out.plan.some(p => kinds.includes(p.kind) && (p.action === 'create' || p.action === 'update'));
      // a system that is linked to a service comes under that service's maintenance: like the form's save, not between the
      // engine's decision for a signal and its commit. What counts is the commit, so the lock is taken just before it
      if (mode !== 'update' && wrote(['service_targets'])) await writerLock(txReq, 5000);
      await tx.commit();
      // (only when something was written: an import that found everything the same must not put collections off)
      if (wrote(['targets', 'sources', 'signals', 'service_targets']) && engine.configChanged) engine.configChanged();
      if (wrote(['boards'])) { capsGen++; capsKept.clear(); }
      return reply.send({ ...answer, applied: true, ok: true });
    } catch (e) { await tx.rollback().catch(() => {}); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
  }
  app.post('/api/v1/admin/config/preview', { preHandler: admin }, (req, reply) => adminGate(reply, () => configRun(req, reply, false)));
  app.post('/api/v1/admin/config/apply', { preHandler: admin }, (req, reply) => adminGate(reply, () => configRun(req, reply, true)));
  // what is configured, as a bundle: it names the site — a site-local file (said in it). Audited, so it is a POST.
  app.post('/api/v1/admin/config/export', { preHandler: admin }, (req, reply) => adminGate(reply, async () => {
    // read in one transaction under the admin lock: no save lands between the tables it reads
    const tx = new sql.Transaction(pool);
    await tx.begin();
    const txReq = () => new sql.Request(tx);
    try {
      { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
      if (!(await actorOk(txReq, req.user))) { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
      const out = await bundle.exportAll({ txReq, fromRow, ENTITIES, presetUids: PRESET_UIDS });
      await audit(req.user.login, 'export', 'config', '-', null, { counts: Object.fromEntries(bundle.KINDS.map(k => [k, (out[k] || []).length])) }, txReq);
      await tx.commit();
      return reply.send(out);
    } catch (e) { await tx.rollback().catch(() => {}); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
  }));

  app.get('/api/v1/admin/settings', { preHandler: admin }, async () => (await pool.request().query('SELECT * FROM setting')).recordset.map(r => {
    const lim = settings.LIMITS[r.key];
    return { ...r, system: settings.SYSTEM.includes(r.key), min: lim ? lim[0] : null, max: lim ? lim[1] : null, confirm_decrease: settings.CONFIRM_DECREASE.includes(r.key), used: settings.used(r.key, r.value) };
  }));
  app.put('/api/v1/admin/settings/:key', { preHandler: admin }, (req, reply) => adminGate(reply, () => putSetting(req, reply)));
  async function putSetting(req, reply) {
    const v = req.body && req.body.value;
    if (typeof v !== 'string' || v.length > 400) throw new Invalid(['value must be a string of at most 400 characters']);
    const known = (await pool.request().input('k', sql.NVarChar(64), req.params.key).query('SELECT [key], value FROM setting WHERE [key] = @k')).recordset[0];
    if (!known) return reply.code(404).send({ error: 'unknown setting' });
    // the database compares keys without case; every check below uses the key as stored, not as typed in the URL
    const key = known.key;
    if (settings.SYSTEM.includes(key)) throw new Invalid([`${key} is managed by the system`]);
    // what is there already, also when it could not be saved today (it is from an earlier version): nothing changes
    if (v === known.value && (req.body.expected_value == null || req.body.expected_value === v)) return { key, value: v };
    // http_allow may be empty (nothing is allowed); every other setting needs a value. Its entries are checked here.
    if (key === 'http_allow') { const bad = parsePolicy(v).errors; if (bad.length) throw new Invalid(bad.map(e => `http_allow: ${e}`)); }
    else { const errors = settings.checkValue(key, v); if (errors.length) return reply.code(400).send({ error: 'invalid', errors, ...(key === 'display_tz' && settings.zoneName(v) ? { suggest: settings.zoneName(v) } : {}) }); }
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const txReq = () => new sql.Request(tx);
      { const no = await notMyTurn(txReq); if (no) { await tx.rollback(); return reply.code(503).send(no); } }
      if (!(await actorOk(txReq, req.user))) { await tx.rollback(); return reply.code(403).send({ error: 'not allowed' }); }
      // how long things are kept: the closing and the deleting read it under the storage writer's lock, in every step. Behind
      // the same lock the save is before or after such a step, and what it says will go cannot change until it is saved
      if (settings.CONFIRM_DECREASE.includes(key) && key !== 'buffer_max') await writerLock(txReq, 5000);
      // the value before, read in the transaction: the audit row has the value this save replaced
      const before = (await txReq().input('k', sql.NVarChar(64), key).query('SELECT * FROM setting WITH (UPDLOCK) WHERE [key] = @k')).recordset[0];
      if (req.body.expected_value != null && req.body.expected_value !== before.value) { await tx.rollback(); return reply.code(409).send({ error: 'conflict', current: { key, value: before.value } }); }
      if (v === before.value) { await tx.rollback(); return { key, value: v }; }   // nothing changes: no row in the trail
      if (key === 'cycle_s' || key === 'self_stale_s') {
        const other = key === 'cycle_s' ? 'self_stale_s' : 'cycle_s';
        const is = ((await txReq().input('k', sql.NVarChar(64), other).query('SELECT value FROM setting WITH (UPDLOCK) WHERE [key] = @k')).recordset[0] || {}).value;
        const short = x => { const pair = { [key]: settings.whole(key, x), [other]: settings.whole(other, is) }; return settings.staleShort(pair.cycle_s, pair.self_stale_s); };
        // (values from before this rule may break it: a save that brings them nearer is let through)
        if (short(v) > 0 && short(v) >= short(before.value)) {
          await tx.rollback();
          return reply.code(400).send({ error: 'stale_too_short', needs: settings.staleNeeds(key === 'cycle_s' ? Number(v) : settings.whole('cycle_s', is)), errors: [`self_stale_s must be at least 2 x cycle_s + 10${key === 'cycle_s' ? ` (${settings.staleNeeds(Number(v))} for this cycle_s): raise self_stale_s first` : ` (${settings.staleNeeds(settings.whole('cycle_s', is))} now)`}`] });
        }
      }
      // lowering these takes away what is there: only when the caller says it knows — of the value it saw, and of no less
      // than what would go now (an hour may have been closed, or somebody else may have saved, since it was asked)
      if (settings.decreases(key, before.value, v)) {
        const held = engine.health.buffer.held;
        const effect = key === 'buffer_max' ? { kind: 'drop', at_utc: new Date().toISOString(), held, dropped: Math.max(0, held - Number(v)) } : await lowering(txReq, key, Number(v));
        if (req.body.expected_value == null || !settings.covers(effect, req.body.confirm)) {
          await tx.rollback();
          return reply.code(409).send({ error: 'confirm_needed', key, from: before.value, to: v, effect, hint: 'send confirm: the effect as answered here, with expected_value' });
        }
      }
      await new sql.Request(tx).input('k', sql.NVarChar(64), key).input('v', sql.NVarChar(400), v).input('by', sql.NVarChar(64), req.user.login)
        .query('UPDATE setting SET value = @v, updated_by = @by, updated_utc = SYSUTCDATETIME() WHERE [key] = @k');
      await audit(req.user.login, 'update', 'setting', key, { value: before.value }, { value: v }, () => new sql.Request(tx));
      await tx.commit();
    } catch (e) { await tx.rollback().catch(() => {}); if (isBusy(e)) return reply.code(503).send({ error: 'busy', hint: 'the database is busy; try again' }); throw e; }
    return { key, value: v };
  }
  // --- the audit trail (B5c): read with filters and paging; stored JSON comes back with secret-looking values masked
  app.get('/api/v1/admin/audit', { preHandler: admin }, readsRoute(async (req, reply) => (await reads.auditList(pool, reply, req.query)).map(r => ({ ...r, ...('entity_name' in r ? { entity_name: maskPlain(r.entity_name) } : {}), before_json: r.before_json == null ? null : JSON.stringify(maskText(r.before_json)), after_json: r.after_json == null ? null : JSON.stringify(maskText(r.after_json)) }))));
  // Export as CSV: the same filters, in the request body (a request that is recorded is not a GET), at most `exportMax`
  // rows and `exportBytes` of CSV, newest first. The row in the trail is committed before a byte is sent. redact: a copy that leaves the site —
  // no values (which fields changed, by the names this product gives them), people as user-<n>, no identifiers that
  // are names. One at a time.
  const KNOWN_KEYS = new Set([...Object.values(ENTITIES).flatMap(e => Object.keys(e.cols)), 'status', 'assignee', 'expires_utc', 'note', 'text', 'value', 'source', 'method', 'ack_by', 'ack_utc', 'by', 'filters', 'rows', 'redact', 'reverted_to', 'password', 'id', 'created_utc', 'updated_utc']);
  // identifiers the database gave (a number that says nothing); a board's is a name somebody chose, a user's is a person
  const NUMBERED = new Set([...Object.values(ENTITIES).filter(e => !e.key && e.table !== 'app_user').map(e => e.table), 'alert']);
  const EXPORT_BATCH = 25;   // rows read at a time: what is in memory is the CSV so far and one batch, not the trail twice
  let exporting = false;
  app.post('/api/v1/admin/audit/export', { preValidation: admin }, readsRoute(async (req, reply) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return reply.code(415).send({ error: 'json_body_required' });
    if (exporting) return reply.code(429).send({ error: 'busy', hint: 'one export at a time' });
    exporting = true;
    let sending = false;
    try {
      const { redact, ...filters } = b;
      if (redact != null && typeof redact !== 'boolean') throw new reads.Bad(400, { error: 'bad_redact', hint: 'redact is true or false' });
      if ('limit' in filters || 'before_id' in filters) throw new reads.Bad(400, { error: 'bad_parameter', hint: 'an export has filters only' });
      const q = reads.auditArgs({ ...filters, limit: exportMax }, exportMax);   // checked before anything is recorded
      // recorded first; the export is of what was in the trail before that row (it is not its own first line)
      const mine = (await pool.request().input('a', sql.NVarChar(64), req.user.login).input('af', sql.NVarChar(sql.MAX), JSON.stringify({ filters: q.shown, redact: !!redact }))
        .query("INSERT audit_log (actor, action, entity, after_json) OUTPUT inserted.id VALUES (@a, 'export', 'audit_log', @af)")).recordset[0].id;
      const people = new Map(); const person = a => (a === 'system' ? a : people.get(a) || (people.set(a, `user-${people.size + 1}`), people.get(a)));
      const chunks = [`﻿${['id', 'at_utc', 'actor', 'action', 'entity', 'entity_id', ...(redact ? ['changed'] : ['before', 'after'])].join(',')}\r\n`];
      let n = 0; let bytes = 0; let cut = false; let before = String(mine);
      for (let more = true; more && !cut;) {
        const rows = await reads.auditRows(pool, { ...q, before }, EXPORT_BATCH);
        more = rows.length === EXPORT_BATCH;
        for (const r of rows) {
          if (n >= exportMax) { cut = true; break; }
          const was = maskText(r.before_json); const is = maskText(r.after_json);
          const line = `${(redact
            ? [r.id, r.at_utc, person(r.actor), r.action, r.entity, NUMBERED.has(r.entity) && /^\d+$/.test(String(r.entity_id ?? '')) ? r.entity_id : '', changedKeys(was, is, KNOWN_KEYS).join(' ')]
            : [r.id, r.at_utc, r.actor, r.action, r.entity, r.entity_id, was, is]).map(csvCell).join(',')}\r\n`;
          const size = Buffer.byteLength(line);
          if (n && bytes + size > exportBytes) { cut = true; break; }   // (a first row is sent whatever its size)
          chunks.push(line); bytes += size; n++; before = String(r.id);
        }
      }
      reply.header('cache-control', 'no-store').header('x-truncated', String(cut)).header('x-rows', String(n)).header('content-disposition', 'attachment; filename="audit.csv"');
      // the next export waits until this one has left (or its reader has gone, or has not read for two minutes)
      sending = true;
      const raw = reply.raw;
      const idle = setTimeout(() => raw.destroy(), exportSendMs); idle.unref();
      raw.once('close', () => { clearTimeout(idle); exporting = false; });
      return reply.type('text/csv; charset=utf-8').send(Readable.from(chunks, { objectMode: false }));
    } finally { if (!sending) exporting = false; }
  }));

  // --- static web
  app.get('/*', async (req, reply) => {
    let name = req.params['*'] || 'index.html';
    if (name.startsWith('api/')) return reply.code(404).send({ error: 'not found' });
    let buf = readAsset(name);
    if (!buf) { name = 'index.html'; buf = readAsset(name); }
    if (!buf) return reply.code(404).send('not found');
    reply.header('cache-control', name === 'index.html' ? 'no-store' : 'no-cache');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    return reply.type(typeOf(name)).send(buf);
  });

  return { app, summary, routes, limiter, reloadTls, tlsFacts: () => tlsFacts };
}

module.exports = { createApi, WIDGETS };
