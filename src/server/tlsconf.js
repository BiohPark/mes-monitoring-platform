'use strict';
// HTTPS inside the executable (S-11): the server certificate comes from a PKCS#12 file (MMP_TLS_PFX, password
// MMP_TLS_PFX_PASSWORD). Plain HTTP is spoken on this machine only (loopback), or — the approved exception, a
// TLS-terminating proxy the site already runs — on the network with MMP_PLAIN_HTTP=1 and the proxy's address in
// MMP_PROXY: then only that address (and this machine) is answered.
// Everything here throws { code, reason? } for main to turn into a start refusal; nothing logs or returns the password.
const fs = require('node:fs');
const tls = require('node:tls');
const crypto = require('node:crypto');
const net = require('node:net');

const LOOPBACK = /^(127(\.\d{1,3}){3}|localhost|::1|\[::1\])$/i;
const DAY = 86400e3;
const refuse = (code, reason) => Object.assign(new Error(code), { code, ...(reason ? { reason } : {}) });

// 'https' | 'plain_loopback' | 'plain_network'; throws tls_config_conflict, plain_http_refused, plain_http_needs_proxy
function tlsMode(env = process.env) {
  const loop = !env.MMP_HOST || LOOPBACK.test(env.MMP_HOST);
  const plain = env.MMP_PLAIN_HTTP === '1';
  if (env.MMP_TLS_PFX) { if (plain) throw refuse('tls_config_conflict'); return 'https'; }
  if (loop) { if (env.MMP_PROXY && !net.isIP(env.MMP_PROXY)) throw refuse('plain_http_needs_proxy'); return 'plain_loopback'; }   // (a proxy on this machine: MMP_PROXY=127.0.0.1)
  if (!plain) throw refuse('plain_http_refused');
  if (!net.isIP(String(env.MMP_PROXY || ''))) throw refuse('plain_http_needs_proxy');
  return 'plain_network';
}

// the dates as of now (a certificate read once is judged again whenever it is looked at)
const validity = (f, now = Date.now()) => ({ days_left: Math.floor((new Date(f.not_after).getTime() - now) / DAY), not_yet_valid: new Date(f.not_before).getTime() > now });
const usable = (f, now = Date.now()) => { if (!f) return true; const v = validity(f, now); return v.days_left >= 0 && !v.not_yet_valid; };
// what the leaf certificate says (no key material): names it is for, until when
function certFacts(pfx, passphrase, now = Date.now()) {
  try {
    // the context's own certificate; an accessor Node does not document — without it there are simply no facts
    const der = tls.createSecureContext({ pfx, passphrase }).context.getCertificate();
    const x = new crypto.X509Certificate(der);
    const alt = String(x.subjectAltName || '').split(',').map(s => s.trim());
    const cn = (/(?:^|\n)CN=([^\n]+)/.exec(x.subject || '') || [])[1] || null;
    const dns = alt.filter(s => /^DNS:/.test(s)).map(s => s.slice(4).toLowerCase());
    const notAfter = new Date(x.validTo).getTime(); const notBefore = new Date(x.validFrom).getTime();
    return { cn, dns, ips: alt.filter(s => /^IP Address:/.test(s)).map(s => s.slice(11)), not_before: new Date(notBefore).toISOString(), not_after: new Date(notAfter).toISOString(),
      ...validity({ not_before: notBefore, not_after: notAfter }, now), self_signed: x.issuer === x.subject, serial: x.serialNumber };
  } catch { return null; }
}

// -> { pfx, passphrase, stamp, facts }. reason: file (cannot be read) | password | legacy_encryption (RC2/RC4 — what an
// old "TripleDES-SHA1" export may still contain; this runtime does not open it) | no_key | format
function readPfx(file, passphrase = '') {
  let pfx;
  try { pfx = fs.readFileSync(file); } catch { throw refuse('tls_pfx_unreadable', 'file'); }
  return openPfx(pfx, passphrase);
}
// the same for bytes already read (the reload reads the file once and judges exactly what it read)
function openPfx(pfx, passphrase = '') {
  try { tls.createSecureContext({ pfx, passphrase }); } catch (e) {
    const m = String(e && e.message);
    throw refuse('tls_pfx_unreadable', e && e.code === 'ERR_CRYPTO_UNSUPPORTED_OPERATION' ? 'legacy_encryption' : /mac verify failure|bad decrypt|password/i.test(m) ? 'password' : /key/i.test(m) ? 'no_key' : 'format');
  }
  return { pfx, passphrase, stamp: stampOfBytes(pfx), facts: certFacts(pfx, passphrase) };
}
// what a file holds, as one value to compare (its content, not its date: a copy can keep the date)
const stampOfBytes = b => crypto.createHash('sha256').update(b).digest('hex');

// a PEM file with the certificates of a CA -> its text; throws when it cannot be read, holds none, or one is damaged
function readCaFile(file) {
  const pem = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  if (!blocks.length) throw refuse('no_certificate');
  for (const b of blocks) new crypto.X509Certificate(b);
  return pem;
}

module.exports = { readCaFile, tlsMode, readPfx, openPfx, certFacts, validity, usable, stampOfBytes, LOOPBACK };
