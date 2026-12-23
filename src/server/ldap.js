'use strict';
// A1: is this the right password of a directory account? One simple bind over TLS, nothing else: MMP does not search,
// read or change the directory, and needs no service account in it (docs/adr/010).
//
// What decides the shape of this file is that a wrong password counts toward the account's lockout in the directory:
//   - whether the password has left this machine is known exactly (`sent`); after that nothing is ever tried again,
//     not on another server either
//   - every problem before that — name lookup, connection, certificate, StartTLS — goes on to the next server
//   - one deadline for the whole attempt, so the screen does not give up first and send the password again
// The password only ever goes over a verified TLS connection: ldaps://, or ldap:// with StartTLS before anything else.
// There is no setting that switches the check off, and a server that refuses StartTLS is not spoken to further.
const net = require('node:net');
const tls = require('node:tls');
const { readCaFile } = require('./tlsconf');

const LIMITS = { servers: 4, connectMs: 3000, totalMs: 8000, bindMs: 2000, atOnce: 16, answerBytes: 64 * 1024 };
const DEFAULTS = { failures: 3, minutes: 30 };
const NAMES = ['MMP_LDAP_URL', 'MMP_LDAP_DOMAIN', 'MMP_LDAP_CA_FILE', 'MMP_LDAP_MAX_FAILURES', 'MMP_LDAP_FAILURE_MINUTES'];
const err = (code, more) => Object.assign(new Error(code), { code, ...more });

// --- settings -------------------------------------------------------------------------------------------------------

// 'ldaps://dc1.plant.example, ldap://dc2.plant.example:389' -> [{ host, port, tls: 'direct' | 'starttls' }] | null
function serversOf(text) {
  const out = [];
  for (const part of String(text).split(',')) {
    const m = /^(ldaps?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?\/?$/i.exec(part.trim());
    if (!m) return null;
    const direct = m[1].toLowerCase() === 'ldaps';
    const host = m[2].replace(/^\[(.*)\]$/, '$1'); const port = m[3] ? Number(m[3]) : direct ? 636 : 389;
    if (port < 1 || port > 65535 || (m[2].startsWith('[') && net.isIP(host) !== 6)) return null;
    out.push({ host, port, tls: direct ? 'direct' : 'starttls' });
  }
  return out.length <= LIMITS.servers ? out : null;
}
const whole = (s, lo, hi) => /^\d{1,5}$/.test(s) && Number(s) >= lo && Number(s) <= hi;
// what the values alone say (nothing opened) -> [{ reason, name }]; empty when directory sign-in is off or in order
function settingFaults(v) {
  const on = NAMES.filter(n => v[n]);
  if (!on.length) return [];
  const out = [];
  if (!v.MMP_LDAP_URL) out.push({ reason: 'required_missing', name: 'MMP_LDAP_URL' });
  else if (!serversOf(v.MMP_LDAP_URL)) out.push({ reason: 'ldap_url_invalid', name: 'MMP_LDAP_URL' });
  if (!v.MMP_LDAP_DOMAIN) out.push({ reason: 'required_missing', name: 'MMP_LDAP_DOMAIN' });
  // the short (NetBIOS) name: DOMAIN\login names one account. name@dns.domain could be another person's explicit UPN
  else if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/.test(v.MMP_LDAP_DOMAIN)) out.push({ reason: 'ldap_domain_invalid', name: 'MMP_LDAP_DOMAIN' });
  if (v.MMP_LDAP_MAX_FAILURES && !whole(v.MMP_LDAP_MAX_FAILURES, 1, 10)) out.push({ reason: 'number_invalid', name: 'MMP_LDAP_MAX_FAILURES' });
  if (v.MMP_LDAP_FAILURE_MINUTES && !whole(v.MMP_LDAP_FAILURE_MINUTES, 1, 1440)) out.push({ reason: 'number_invalid', name: 'MMP_LDAP_FAILURE_MINUTES' });
  return out;
}
// Without a CA file: what this machine trusts (on Windows the certificate store, where a domain's own CA usually is).
let systemCa = null;
const machineCa = () => (systemCa ||= tls.getCACertificates('system'));
const remoteCa = env => /^[\\/]{2}/.test(env.MMP_LDAP_CA_FILE || '');
// -> null (off) | { servers, domain, ca, failures, minutes }; throws { code: 'ldap_config_invalid', reason }
// plainHttp: the web port speaks plain HTTP to a proxy on the network — a directory password would cross it unencrypted
function ldapConfig(env, { plainHttp = false } = {}) {
  if (!NAMES.some(n => env[n])) return null;
  const p = settingFaults(env)[0];
  if (p) throw err('ldap_config_invalid', { reason: p.reason, setting: p.name });
  if (plainHttp) throw err('ldap_config_invalid', { reason: 'ldap_needs_https', setting: 'MMP_LDAP_URL' });
  // (read at every sign-in, in the process that watches the plant: never over the network, where a read can hang)
  if (remoteCa(env)) throw err('ldap_config_invalid', { reason: 'path_not_full', setting: 'MMP_LDAP_CA_FILE' });
  let ca; try { ca = env.MMP_LDAP_CA_FILE ? readCaFile(env.MMP_LDAP_CA_FILE) : machineCa(); } catch { throw err('ldap_config_invalid', { reason: 'ldap_ca_file_unreadable', setting: 'MMP_LDAP_CA_FILE' }); }
  return { servers: serversOf(env.MMP_LDAP_URL), domain: env.MMP_LDAP_DOMAIN, ca, failures: Number(env.MMP_LDAP_MAX_FAILURES || DEFAULTS.failures), minutes: Number(env.MMP_LDAP_FAILURE_MINUTES || DEFAULTS.minutes) };
}

// the domain directory sessions are tied to: '' when the settings as they stand let nobody in through the directory
// (taken away, only partly there, plain HTTP on the network), and with it those sessions are over. A CA file that cannot
// be read or a directory that does not answer is not that: it may be back in a minute.
const sessionDomain = (env, { plainHttp = false } = {}) => (plainHttp || !env.MMP_LDAP_URL || remoteCa(env) || settingFaults(env).length ? '' : env.MMP_LDAP_DOMAIN.toUpperCase());

// --- the few messages (RFC 4511, BER) ---------------------------------------------------------------------------------

const sizeOf = n => { if (n < 0x80) return Buffer.from([n]); const b = []; for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x % 256); return Buffer.from([0x80 | b.length, ...b]); };
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), sizeOf(body.length), body]); };
const message = (id, op) => tlv(0x30, tlv(0x02, Buffer.from([id])), op);
const bindRequest = (id, name, password) => message(id, tlv(0x60, tlv(0x02, Buffer.from([3])), tlv(0x04, Buffer.from(name, 'utf8')), tlv(0x80, Buffer.from(password, 'utf8'))));
const startTlsRequest = id => message(id, tlv(0x77, tlv(0x80, Buffer.from('1.3.6.1.4.1.1466.20037'))));
const unbindRequest = id => message(id, tlv(0x42));
const BIND_ANSWER = 0x61; const EXTENDED_ANSWER = 0x78;

const invalid = () => err('ldap_answer_invalid');
// the element at `at` -> { tag, from, to } | null when its bytes have not all arrived. Lengths: definite only, no more
// than the answer limit (an indefinite or a huge one is not something a directory sends here)
function element(buf, at) {
  if (buf.length < at + 2) return null;
  const tag = buf[at]; let from = at + 2; let size = buf[at + 1];
  if (size >= 0x80) {
    const n = size & 0x7f;
    if (n < 1 || n > 4) throw invalid();
    if (buf.length < from + n) return null;
    size = buf.readUIntBE(from, n); from += n;
  }
  if (size > LIMITS.answerBytes) throw invalid();
  return buf.length < from + size ? null : { tag, from, to: from + size };
}
const inside = (buf, at, to, tag) => { const e = element(buf.subarray(0, to), at); if (!e || (tag !== undefined && e.tag !== tag)) throw invalid(); return e; };
const integer = (buf, e) => { const n = e.to - e.from; if (n < 1 || n > 4) throw invalid(); return buf.readIntBE(e.from, n); };
// the first whole message in buf -> { size, id, tag, code, text } | null when it has not all arrived
function answerIn(buf) {
  if (buf.length && buf[0] !== 0x30) throw invalid();
  const m = element(buf, 0); if (!m) return null;
  const id = inside(buf, m.from, m.to, 0x02); const op = inside(buf, id.to, m.to);
  const out = { size: m.to, id: integer(buf, id), tag: op.tag };
  if (op.tag !== BIND_ANSWER && op.tag !== EXTENDED_ANSWER) throw invalid();
  const code = inside(buf, op.from, op.to, 0x0a); const dn = inside(buf, code.to, op.to, 0x04); const text = inside(buf, dn.to, op.to, 0x04);
  // (what may follow — referrals, SASL data, the response's name and value, controls — is not needed: only that it is well formed)
  for (let at = text.to; at < op.to;) at = inside(buf, at, op.to).to;
  for (let at = op.to; at < m.to;) at = inside(buf, at, m.to).to;
  return { ...out, code: integer(buf, code), text: buf.toString('latin1', text.from, text.to) };
}

// --- one connection ---------------------------------------------------------------------------------------------------

// asks one thing at a time on a socket; any surprise (an answer nobody asked for, a damaged one, the server hanging up)
// ends the connection
function channel(sock) {
  let buf = Buffer.alloc(0); let want = null; let over = null;
  const settle = (ok, v) => { const w = want; want = null; if (!w) return; clearTimeout(w.timer); if (ok) w.res(v); else w.rej(v); };
  const fail = e => { over ||= e; sock.destroy(); settle(false, over); };
  const on = {
    data: d => {
      buf = Buffer.concat([buf, d]);
      try {
        if (!want) throw invalid();
        const a = answerIn(buf); if (!a) return;
        buf = buf.subarray(a.size);
        if (a.id === 0) throw err('ldap_closed');   // "notice of disconnection"
        if (a.id !== want.id || a.tag !== want.tag) throw invalid();
        settle(true, a);
      } catch (e) { fail(e); }
    },
    error: () => fail(err('ldap_closed')), end: () => fail(err('ldap_closed')), close: () => fail(err('ldap_closed')),
  };
  for (const [k, f] of Object.entries(on)) sock.on(k, f);
  return {
    ask: (bytes, id, tag, ms) => new Promise((res, rej) => {
      if (over) return rej(err(over.code, { sent: false }));   // the connection ended before the question went out
      want = { id, tag, res, rej, timer: setTimeout(() => fail(err('ldap_timeout')), ms) };
      try { sock.write(bytes); } catch { fail(err('ldap_closed')); }
    }),
    // the socket is handed on (StartTLS). Bytes that came after the answer were sent before TLS: somebody in between
    // could have put them there
    release: () => { if (buf.length || over) throw over || invalid(); for (const [k, f] of Object.entries(on)) sock.off(k, f); sock.pause(); },
  };
}
const CERT = { ERR_TLS_CERT_ALTNAME_INVALID: 'cert_name', CERT_HAS_EXPIRED: 'cert_expired', CERT_NOT_YET_VALID: 'cert_expired' };
const tlsReason = e => CERT[e && e.code] || (/^(UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|CERT_|INVALID_CA|INVALID_PURPOSE)/.test(String(e && e.code)) ? 'cert_untrusted' : 'handshake');

// A verified TLS connection to one server, within `ms` -> { sock, ask }. sockets: where every open socket is kept, so
// a stop can end them.
function openServer(server, ca, ms, sockets) {
  return new Promise((res, rej) => {
    let raw = null; let sec = null; let done = false; let stage = 'ldap_unreachable';
    const keep = s => { sockets.add(s); s.on('error', () => {}); s.once('close', () => sockets.delete(s)); return s; };
    const fail = (code, reason) => { if (done) return; done = true; clearTimeout(timer); const s = sec || raw; if (s) s.destroy(); rej(err(code, reason ? { reason } : {})); };
    const timer = setTimeout(() => fail(stage, 'timeout'), ms);
    const secure = () => {
      if (done) return;
      stage = 'ldap_tls_failed';
      if (raw.destroyed) return fail(stage, 'handshake');   // ended by a stop a moment ago: no TLS on top of it
      try {
        sec = keep(tls.connect({ socket: raw, host: server.host, ...(net.isIP(server.host) ? {} : { servername: server.host }), ca, minVersion: 'TLSv1.2', rejectUnauthorized: true }));
      } catch { return fail('ldap_tls_failed', 'handshake'); }
      // from here only the TLS socket is ever ended (it ends the one below it): ending the lower one first makes Node read
      // from a TLS state it has already freed, and the whole process goes (seen with Node 24.22, ending all sockets at a stop)
      sockets.delete(raw);
      sec.once('error', e => fail('ldap_tls_failed', tlsReason(e)));
      sec.once('close', () => fail('ldap_tls_failed', 'handshake'));
      sec.once('secureConnect', () => { if (done) return; if (!sec.authorized) return fail('ldap_tls_failed', 'cert_untrusted'); done = true; clearTimeout(timer); res({ sock: sec, ask: channel(sec).ask }); });
    };
    try { raw = keep(net.connect({ host: server.host, port: server.port, noDelay: true })); } catch { return fail('ldap_unreachable', 'connect'); }
    const ended = () => ({ ldap_unreachable: 'connect', ldap_starttls_failed: 'closed' })[stage] || 'handshake';
    raw.once('error', e => fail(stage, stage !== 'ldap_unreachable' ? ended() : /^(ENOTFOUND|EAI_)/.test(String(e && e.code)) ? 'name' : 'connect'));
    raw.once('close', () => fail(stage, ended()));
    raw.once('connect', () => {
      if (server.tls === 'direct') return secure();
      stage = 'ldap_starttls_failed';
      const ch = channel(raw);
      ch.ask(startTlsRequest(1), 1, EXTENDED_ANSWER, ms).then(a => { if (a.code !== 0) return fail('ldap_starttls_failed', 'refused'); ch.release(); return secure(); }).catch(e => fail('ldap_starttls_failed', ({ ldap_answer_invalid: 'answer', ldap_timeout: 'timeout' })[e.code] || 'closed'));
    });
  });
}
const leave = c => { try { c.sock.end(unbindRequest(9)); } catch { /* gone already */ } setTimeout(() => c.sock.destroy(), 500).unref(); };

// Active Directory says why in the text of result 49 ("... data 52e, v4563"); other directories say nothing
const AD_REASON = { '52e': 'dir_wrong_password', 525: 'dir_unknown_user', 530: 'dir_logon_hours', 531: 'dir_workstation', 532: 'dir_password_expired', 533: 'dir_disabled', 701: 'dir_account_expired', 773: 'dir_password_must_change', 775: 'dir_locked' };
const reasonOf = text => { const m = /\bdata\s+([0-9a-f]{1,4})\b/i.exec(text); return (m && AD_REASON[m[1].toLowerCase()]) || 'dir_refused'; };
// the password was right, only too old: not a wrong attempt
const PASSWORD_OLD = new Set(['dir_password_expired', 'dir_password_must_change']);

// --- what the platform uses --------------------------------------------------------------------------------------------

// config: () => ldapConfig(...) — asked for every attempt, so a corrected CA file needs no restart
// domain: () => the directory's short name as it is set, '' without one (what a session of a directory account is tied to)
function createDirectory({ config, domain = () => '', limits = {} }) {
  const lim = { ...LIMITS, ...limits };
  const sockets = new Set(); let active = 0; let first = 0; let closed = false;
  // -> { ok: true } | { ok: false, reason, spent } — the directory answered; spent: it counts as a wrong attempt.
  // Throws { code, reason?, sent }: no answer about the password. sent: it may have reached the directory.
  async function bind(cfg, name, password) {
    if (typeof password !== 'string' || !password || password.includes('\0') || !name || name.includes('\0')) return { ok: false, reason: 'dir_refused', spent: false };   // (a name with an empty password would be an anonymous bind, which "succeeds")
    if (closed) throw err('ldap_closed', { sent: false });
    if (active >= lim.atOnce) throw err('ldap_busy', { sent: false });
    active++;
    const until = Date.now() + lim.totalMs; const left = () => until - Date.now();
    try {
      let last = null;
      const n = cfg.servers.length; const from = first;   // (`first` moves below, also by other sign-ins: this one asks each server once)
      for (let i = 0; i < n && left() > lim.bindMs && !closed; i++) {
        const at = (from + i) % n; let c;
        try { c = await openServer(cfg.servers[at], cfg.ca, Math.min(lim.connectMs, left()), sockets); } catch (e) { last = e; if (first === at) first = (at + 1) % n; continue; }   // (a later sign-in does not begin with it: two dead servers at the front would use up every attempt's time)
        first = at;   // the next sign-in begins with the one that answered
        if (closed || left() < lim.bindMs) { leave(c); break; }   // too late to wait for an answer: not sent at all
        let a;
        try { a = await c.ask(bindRequest(2, name, password), 2, BIND_ANSWER, left()); } catch (e) { last = err(e.code || 'ldap_closed', { sent: e.sent !== false }); if (last.sent) throw last; continue; }
        leave(c);
        if (a.code === 0) return { ok: true };
        if (a.code === 49) { const reason = reasonOf(a.text); return { ok: false, reason, spent: !PASSWORD_OLD.has(reason) }; }
        // any other result, "busy" and "unavailable" too: the password was there, so it may have been counted
        throw err('ldap_result', { reason: `result_${a.code}`, sent: true });
      }
      throw last ? Object.assign(last, { sent: false }) : err('ldap_timeout', { sent: false });
    } finally { active--; }
  }
  return {
    config, domain,
    check: (cfg, login, password) => bind(cfg, `${cfg.domain}\\${login}`, password),
    bind,
    // every server: connection and certificate only, no name and no password -> ['ok' | 'ldap_unreachable connect' ...]
    probe: cfg => Promise.all(cfg.servers.map(s => openServer(s, cfg.ca, lim.connectMs, sockets).then(c => { leave(c); return 'ok'; }, e => [e.code, e.reason].filter(Boolean).join(' ')))),
    close: () => { closed = true; for (const s of sockets) s.destroy(); },
    open: () => sockets.size,
  };
}

// for diagnostics: { state: 'off' | 'on' | 'invalid', ... } — our words and a count, nothing of the site
function stateOf(directory) {
  try { const c = directory.config(); return c ? { state: 'on', servers: c.servers.length } : { state: 'off' }; } catch (e) { return { state: 'invalid', reason: e.reason || 'other' }; }
}

module.exports = { stateOf, channel, createDirectory, ldapConfig, sessionDomain, settingFaults, serversOf, answerIn, bindRequest, reasonOf, NAMES, PASSWORD_OLD, LIMITS };
