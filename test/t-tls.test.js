'use strict';
// B5b: HTTPS inside the executable. A PKCS#12 file made here with the openssl command (present on the CI image and on
// developer machines; without it these tests fail, they do not skip).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const tls = require('node:tls');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { skipNoDb, freshDb, startApp, runtimeLogin, spawnMmp, sleep, dbEnv, ADMIN_PW } = require('./helpers');
const { ensureBuilt } = require('./browser');
const { tlsMode, readPfx } = require('../src/server/tlsconf');
const { verdict } = require('../src/server/diag-rules');
const { shareText } = require('../src/server/diagnostics');
const { connect, dbConfig, migrate } = require('../src/server/db');

const PW = 'pfx-test-password';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-tls-'));
const ssl = (...a) => execFileSync('openssl', a, { stdio: ['ignore', 'pipe', 'pipe'] });
// a self-signed certificate for `names` (DNS) and 127.0.0.1, valid until `days` from now (negative: already over), as a PFX
// from: days from now the certificate starts being valid (default: it already is)
function makePfx(name, { names = ['mmp.plant.example'], days = 30, from = null, password = PW, legacy = false } = {}) {
  const key = path.join(dir, `${name}.key`); const crt = path.join(dir, `${name}.crt`); const pfx = path.join(dir, `${name}.pfx`);
  const san = [...names.map(n => `DNS:${n}`), 'IP:127.0.0.1'].join(',');
  if (days > 0 && !from) ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', String(days), '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${san}`);
  else {
    // explicit dates (already over, or not valid yet): a request signed with its own key through `openssl ca`, which
    // every openssl version lets say when a certificate starts and ends
    const w = path.join(dir, `${name}.ca`); fs.mkdirSync(path.join(w, 'new'), { recursive: true });
    fs.writeFileSync(path.join(w, 'index.txt'), ''); fs.writeFileSync(path.join(w, 'serial'), `${(Date.now() % 0xffffff).toString(16).padStart(6, '0')}\n`);
    fs.writeFileSync(path.join(w, 'ca.cnf'), `[ca]\ndefault_ca = c\n[c]\ndatabase = ${w}/index.txt\nnew_certs_dir = ${w}/new\nserial = ${w}/serial\ndefault_md = sha256\npolicy = p\nunique_subject = no\n[p]\ncommonName = supplied\n`);
    fs.writeFileSync(path.join(w, 'ext'), `subjectAltName=${san}\n`);
    const csr = path.join(w, 'r.csr');
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${names[0]}`);
    const d = t => new Date(t).toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
    ssl('ca', '-batch', '-selfsign', '-config', path.join(w, 'ca.cnf'), '-keyfile', key, '-in', csr, '-out', crt, '-startdate', d(Date.now() + (from ?? -10) * 86400e3), '-enddate', d(Date.now() + days * 86400e3), '-extfile', path.join(w, 'ext'), '-notext');
  }
  ssl('pkcs12', '-export', '-inkey', key, '-in', crt, '-out', pfx, '-passout', `pass:${password}`, ...(legacy ? ['-legacy'] : []));
  return { pfx, crt: fs.readFileSync(crt, 'utf8'), key };
}
// one HTTPS request that trusts exactly `ca`; -> { status, headers, body, serial (of the certificate the server showed) }
const get = (port, p, { ca, host = '127.0.0.1', method = 'GET', headers = {}, body } = {}) => new Promise((res, rej) => {
  const r = https.request({ host: '127.0.0.1', port, path: p, method, ca, servername: net.isIP(host) ? undefined : host, headers: { host: `${host}:${port}`, ...headers }, agent: false }, x => {
    let t = ''; x.on('data', d => { t += d; }); x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: t, serial: x.socket.getPeerCertificate().serialNumber }));
  });
  r.on('error', rej); r.end(body);
});

test('TLS settings: which mode, and what is refused', () => {
  assert.strictEqual(tlsMode({}), 'plain_loopback');
  for (const h of ['127.0.0.1', 'localhost', '::1', '127.0.0.5']) assert.strictEqual(tlsMode({ MMP_HOST: h }), 'plain_loopback', h);
  for (const h of ['0.0.0.0', '::', '10.1.2.3', 'mmp.plant.example', '127.0.0.1.example']) assert.throws(() => tlsMode({ MMP_HOST: h }), e => e.code === 'plain_http_refused', h);
  assert.strictEqual(tlsMode({ MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: '1', MMP_PROXY: '10.9.9.9' }), 'plain_network');
  for (const p of [undefined, '', 'proxy.example', '10.9.9.9/24']) assert.throws(() => tlsMode({ MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: '1', MMP_PROXY: p }), e => e.code === 'plain_http_needs_proxy', String(p));
  assert.strictEqual(tlsMode({ MMP_HOST: '0.0.0.0', MMP_TLS_PFX: 'x.pfx' }), 'https');
  assert.strictEqual(tlsMode({ MMP_TLS_PFX: 'x.pfx' }), 'https', 'also on this machine only');
  assert.throws(() => tlsMode({ MMP_TLS_PFX: 'x.pfx', MMP_PLAIN_HTTP: '1' }), e => e.code === 'tls_config_conflict');
  assert.strictEqual(tlsMode({ MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: 'yes', MMP_TLS_PFX: 'x.pfx' }), 'https', 'only "1" is the exception');

  const good = makePfx('unit', { names: ['mmp.plant.example', 'mmp2.plant.example', '*.wild.example'] });
  const r = readPfx(good.pfx, PW);
  assert.deepStrictEqual([r.facts.cn, r.facts.dns, r.facts.ips, r.facts.self_signed, r.facts.days_left >= 28 && r.facts.days_left <= 30], ['mmp.plant.example', ['mmp.plant.example', 'mmp2.plant.example', '*.wild.example'], ['127.0.0.1'], true, true]);
  const why = (file, pw) => { try { readPfx(file, pw); return null; } catch (e) { return [e.code, e.reason]; } };
  assert.deepStrictEqual(why(good.pfx, 'not-the-password'), ['tls_pfx_unreadable', 'password']);
  assert.deepStrictEqual(why(good.pfx, undefined), ['tls_pfx_unreadable', 'password'], 'no password given');
  assert.deepStrictEqual(why(path.join(dir, 'nope.pfx'), PW), ['tls_pfx_unreadable', 'file']);
  fs.writeFileSync(path.join(dir, 'junk.pfx'), 'not a pfx');
  assert.deepStrictEqual(why(path.join(dir, 'junk.pfx'), PW), ['tls_pfx_unreadable', 'format']);
  fs.writeFileSync(path.join(dir, 'pem.pfx'), good.crt);
  assert.deepStrictEqual(why(path.join(dir, 'pem.pfx'), PW), ['tls_pfx_unreadable', 'format'], 'a PEM file is not a PFX');
  const nokey = path.join(dir, 'nokey.pfx');
  ssl('pkcs12', '-export', '-nokeys', '-in', path.join(dir, 'unit.crt'), '-out', nokey, '-passout', `pass:${PW}`);
  assert.deepStrictEqual(why(nokey, PW), ['tls_pfx_unreadable', 'no_key']);
  // an old export (RC2): said as that, so the hint can say how to export it again
  let legacy = null; try { legacy = makePfx('legacy', { legacy: true }); } catch { /* this openssl cannot write one any more */ }
  assert.ok(legacy || !process.env.CI, 'the CI image\'s openssl writes the old format');
  if (legacy) assert.deepStrictEqual(why(legacy.pfx, PW), ['tls_pfx_unreadable', 'legacy_encryption']);
  for (const e of [why(good.pfx, 'x'), why(nokey, PW)]) assert.ok(!JSON.stringify(e).includes(PW));

  // what diagnostics say
  const v = tlsCfg => verdict({ db: {}, config: { tls: tlsCfg } }).map(x => `${x.level}:${x.code}`).filter(x => /tls|plain|web_port/.test(x));
  assert.deepStrictEqual(v({ mode: 'https', cert: { days_left: 200 } }), []);
  assert.deepStrictEqual(v({ mode: 'https', cert: { days_left: 29 } }), ['warn:tls_cert_expiring']);
  assert.deepStrictEqual(v({ mode: 'https', cert: { days_left: -1 } }), ['fail:tls_cert_expired']);
  assert.deepStrictEqual(v({ mode: 'https', cert: null }), ['info:tls_cert_unknown']);
  assert.deepStrictEqual(v({ mode: 'plain_network', cert: null }), ['warn:plain_http_network']);
  assert.deepStrictEqual(v({ mode: 'plain_loopback', cert: null }), []);
  assert.deepStrictEqual(v({ mode: 'plain_http_refused', cert: null }), ['fail:web_port_refused']);
  assert.deepStrictEqual(v({ mode: 'tls_pfx_unreadable', reason: 'password', cert: null }), ['fail:tls_pfx_unreadable']);
  assert.deepStrictEqual(v({ mode: 'https', cert: { days_left: 100, not_yet_valid: true } }), ['fail:tls_cert_not_yet_valid']);
  const text = shareText({ at_utc: new Date().toISOString(), app: {}, db: { error: 'no_connection' }, config: { env: {}, tls: { mode: 'https', cert: r.facts }, secrets: { source: 'dpapi', count: 3, ignored: 1, shadowed: ['MMP_SRC_SITE_TOKEN'] } } });
  assert.match(text, /^tls\.mode: https$/m); assert.match(text, /^tls\.cert: days_left=\d+ self_signed=true names=4$/m);
  assert.match(text, /^secrets\.source: dpapi$/m); assert.match(text, /^secrets\.count: 3$/m); assert.match(text, /^secrets\.shadowed: 1$/m);
  assert.ok(!/plant\.example|MMP_SRC_SITE_TOKEN|127\.0\.0\.1/.test(text), 'the certificate\'s names and the collectors\' variable names stay on the site');
});

test('HTTPS: only HTTPS on the port, TLS 1.2 or newer, Secure cookie, HSTS, certificate names, renewal without a restart, time limit', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('tls');
  const a = makePfx('a', { names: ['mmp.plant.example', '*.wild.example'] });
  const cfg = readPfx(a.pfx, PW);
  const app = await startApp(pool, { api: { tls: cfg, requestTimeoutMs: 1000 } });
  try {
    const port = app.app.server.address().port;
    const ok = await get(port, '/api/v1/health', { ca: a.crt });
    assert.ok([200, 503].includes(ok.status) && !('strict-transport-security' in ok.headers), 'no HSTS unless asked for (it would reach every port of this host name)');
    // plain HTTP to the same port gets no answer
    const plain = await new Promise(res => { const r = http.request({ host: '127.0.0.1', port, path: '/api/v1/health' }, x => res(x.statusCode)); r.on('error', e => res(e.code || 'error')); r.end(); });
    assert.ok(typeof plain === 'string', `plain HTTP: ${plain}`);
    // older protocol versions are not spoken
    // (the client is made willing to speak them, so the refusal is the server's)
    const oldTls = () => new Promise(res => { const s = tls.connect({ host: '127.0.0.1', port, ca: a.crt, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0', rejectUnauthorized: false }, () => { s.destroy(); res('connected'); }); s.on('error', e => res(e.code || 'error')); });
    assert.match(await oldTls(), /PROTOCOL|ALERT|VERSION|ECONNRESET/i);
    const modern = await new Promise(res => { const s = tls.connect({ host: '127.0.0.1', port, ca: a.crt, minVersion: 'TLSv1.2' }, () => { const v = s.getProtocol(); s.destroy(); res(v); }); s.on('error', e => res(e.code)); });
    assert.match(modern, /^TLSv1\.[23]$/);
    // the session cookie is Secure whatever MMP_COOKIE_SECURE says
    const login = await get(port, '/api/v1/login', { ca: a.crt, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) });
    assert.strictEqual(login.status, 200);
    assert.match(String(login.headers['set-cookie']), /; Secure/);
    // a certificate's names are not names of this server by themselves (a shared certificate names other things): MMP_HOSTS says
    assert.strictEqual((await get(port, '/api/v1/health', { ca: a.crt, host: 'mmp.plant.example' })).status, 421);
    // origin check with https
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const out = h => get(port, '/api/v1/logout', { ca: a.crt, method: 'POST', headers: { 'content-type': 'application/json', cookie: 'mmp_sid=none', ...h }, body: '{}' }).then(r => r.status);
    assert.deepStrictEqual([await out({ origin: `https://127.0.0.1:${port}` }), await out({ origin: `https://127.0.0.1:${port + 1}` }), await out({ origin: `http://127.0.0.1:${port}` })], [200, 403, 403], 'this origin; another port; the same address over plain HTTP');
    assert.strictEqual((await get(port, '/api/v1/me', { ca: a.crt, headers: { cookie } })).status, 200);

    // renewal: connections made after the new file is taken up show the new certificate and its names
    const b = makePfx('b', { names: ['mmp-new.plant.example'] });
    assert.notStrictEqual(readPfx(b.pfx, PW).facts.serial, cfg.facts.serial);
    app.reloadTls(readPfx(b.pfx, PW));
    await assert.rejects(get(port, '/api/v1/health', { ca: a.crt }), 'the old certificate is not shown any more');
    const now = await get(port, '/api/v1/health', { ca: b.crt });
    assert.ok([200, 503].includes(now.status) && now.serial === readPfx(b.pfx, PW).facts.serial);
    assert.strictEqual(app.tlsFacts().cn, 'mmp-new.plant.example');
    assert.match(await oldTls(), /PROTOCOL|ALERT|VERSION|ECONNRESET/i, 'after the renewal too');
    assert.strictEqual((await get(port, '/api/v1/me', { ca: b.crt, headers: { cookie } })).status, 200, 'sessions go on');

    // the request time limit holds on the HTTPS server too (headers that never finish)
    const t0 = Date.now();
    const closed = await new Promise(res => { const s = tls.connect({ host: '127.0.0.1', port, ca: b.crt }, () => s.write('GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ')); s.on('data', () => {}); s.on('error', () => {}); s.on('close', () => res(Date.now() - t0)); setTimeout(() => { s.destroy(); res(-1); }, 8000); });
    assert.ok(closed >= 0 && closed < 5000, `closed after ${closed} ms`);
  } finally { await app.close(); await pool.close(); }
});

test('Proxy exception: plain HTTP is answered for the proxy and this machine only; the proxy\'s X-Forwarded-For says where a sign-in comes from; HSTS only when asked', { skip: skipNoDb }, async () => {
  const pool = await freshDb('tls_proxy');
  let peer = '10.9.9.9';
  const app = await startApp(pool, { api: { proxy: '10.9.9.9', peerOf: () => peer } });
  const a = makePfx('hsts');
  const { createApi } = require('../src/server/api');
  const withHsts = createApi({ pool, engine: app.engine, tls: readPfx(a.pfx, PW), hsts: true });
  await withHsts.app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const post = (xff, login = 'admin') => fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json', ...(xff ? { 'x-forwarded-for': xff } : {}) }, body: JSON.stringify({ login, password: 'wrong-wrong-wrong' }) }).then(r => r.status);
    // from the proxy: five wrong from one forwarded address; another forwarded address is not refused. The last entry
    // counts (the one the proxy added); what a client put in front of it does not.
    for (let i = 0; i < 5; i++) assert.strictEqual(await post('10.1.1.1'), 401);
    assert.strictEqual(await post('10.1.1.1'), 429);
    assert.strictEqual(await post('10.2.2.2, 10.1.1.1'), 429, 'the last entry');
    assert.strictEqual(await post('10.1.1.1, 10.2.2.2'), 401, 'another machine behind the proxy');
    assert.strictEqual(await post('not-an-address'), 401, 'nothing usable: the proxy\'s own address');
    assert.strictEqual(await post('10.1.1.1:54321'), 429, 'a proxy that adds the client\'s port');
    // an address no route has, from somebody who is not the proxy: the same refusal as any other
    peer = '10.8.8.8';
    for (const [m, p] of [['POST', '/api/v1/unknown'], ['DELETE', '/'], ['OPTIONS', '/api/v1/login']]) assert.strictEqual((await fetch(app.base + p, { method: m })).status, 403, `${m} ${p}`);
    peer = '10.9.9.9';
    assert.strictEqual((await fetch(`${app.base}/api/v1/unknown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
    // the browser's side of the proxy is HTTPS: the cookie is Secure
    const ok = await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.5.5.5' }, body: JSON.stringify({ login: 'admin', password: ADMIN_PW }) });
    assert.match(ok.headers.get('set-cookie'), /; Secure/);
    // behind the proxy the browser's origin is HTTPS: a plain-HTTP origin of the same name is not this site
    peer = '10.9.9.9';
    const host = new URL(app.base).host;
    const outVia = o => fetch(`${app.base}/api/v1/logout`, { method: 'POST', headers: { 'content-type': 'application/json', origin: o }, body: '{}' }).then(r => r.status);
    assert.deepStrictEqual([await outVia(`https://${host}`), await outVia(`http://${host}`)], [200, 403]);
    peer = '127.0.0.1';
    assert.strictEqual(await outVia(`http://${host}`), 200, 'a browser on the server itself speaks plain HTTP to it');
    // this machine itself (health checks, an operator on the console): answered, and its header is not believed
    peer = '127.0.0.1';
    for (let i = 0; i < 5; i++) assert.strictEqual(await post(`10.3.3.${i}`, 'other'), 401);
    assert.strictEqual(await post('10.4.4.4', 'other'), 429, 'a header from anybody but the proxy changes nothing');
    // anybody else on the network: not answered at all, not even health
    for (peer of ['10.8.8.8', '::ffff:10.9.9.8', 'fe80::1']) {
      const r = await fetch(`${app.base}/api/v1/health`);
      assert.deepStrictEqual([r.status, (await r.json()).error], [403, 'proxy_only'], peer);
    }
    peer = '::ffff:10.9.9.9';
    assert.notStrictEqual((await fetch(`${app.base}/api/v1/health`)).status, 403, 'the proxy, as an IPv6 socket reports it');
    // "may I send the body?" (Expect: 100-continue) from somebody who is not the proxy: refused before any body is invited
    const expect = p => new Promise(res => { peer = p; const sock = net.connect(Number(new URL(app.base).port), '127.0.0.1', () => sock.write('POST /api/v1/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n')); let t = ''; sock.on('data', d => { t += d; if (/\r\n\r\n/.test(t)) { sock.destroy(); res(t.split('\r\n')[0]); } }); sock.on('error', () => res('error')); });
    assert.match(await expect('10.8.8.8'), / 403 /);
    assert.match(await expect('10.9.9.9'), / 100 /);
    // an IPv6 proxy is one address: its neighbour in the same /64 (one key for the sign-in limit) is not the proxy
    const six = createApi({ pool, engine: app.engine, proxy: 'fd00:1::10', peerOf: () => peer });
    await six.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const st = async p => { peer = p; return (await fetch(`http://127.0.0.1:${six.app.server.address().port}/api/v1/health`)).status; };
      assert.deepStrictEqual([await st('fd00:1::10') === 403, await st('fd00:1:0:0:0:0:0:10') === 403, await st('fd00:1::20'), await st('::1') === 403], [false, false, 403, false]);
    } finally { await six.app.close(); }
    // HSTS: only with MMP_HSTS=1
    const h = await get(withHsts.app.server.address().port, '/api/v1/health', { ca: a.crt });
    assert.strictEqual(h.headers['strict-transport-security'], 'max-age=31536000');
  } finally { await withHsts.app.close(); await app.close(); await pool.close(); }
});

test('Start: a network address needs HTTPS or the proxy exception; with a PFX the bundle answers over HTTPS and takes up a renewed file', { skip: skipNoDb, timeout: 180e3 }, async () => {
  ensureBuilt();
  const db = 'mmp_t_tls_boot';
  const pool = await freshDb('tls_boot');
  const rt = await runtimeLogin('tls_boot', db);
  // --migrate-only applies the grants (the schema is there already)
  const mig = spawnMmp({ ...dbEnv(), MMP_DB_NAME: db, MMP_MIGRATE_USER: 'sa', MMP_MIGRATE_PASSWORD: process.env.MMP_SA_PASSWORD }, ['--migrate-only']);
  assert.strictEqual(await mig.exited, 0);
  const refused = async (env, event) => { const p = spawnMmp({ ...rt.env, MMP_PORT: '0', ...env }); const code = await p.exited; const e = p.events.find(x => x.event === event); assert.ok(e, `${event}; saw ${p.events.map(x => x.event).join(',')}`); assert.strictEqual(code, 5); return e; };
  try {
    assert.match((await refused({ MMP_HOST: '0.0.0.0' }, 'plain_http_refused')).hint, /MMP_TLS_PFX/);
    await refused({ MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: '1', MMP_TLS_PFX: 'x.pfx' }, 'tls_config_conflict');
    assert.match((await refused({ MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: '1' }, 'plain_http_needs_proxy')).hint, /MMP_PROXY/);
    const a = makePfx('boot', { names: ['mmp.plant.example'] });
    const bad = await refused({ MMP_HOST: '0.0.0.0', MMP_TLS_PFX: a.pfx, MMP_TLS_PFX_PASSWORD: 'not-the-password' }, 'tls_pfx_unreadable');
    assert.strictEqual(bad.reason, 'password');
    assert.ok(!JSON.stringify(bad).includes('not-the-password'));

    // the approved exception: starts, and says so
    const plain = spawnMmp({ ...rt.env, MMP_PORT: '0', MMP_HOST: '0.0.0.0', MMP_PLAIN_HTTP: '1', MMP_PROXY: '10.9.9.9' });
    try {
      const ready = await plain.wait('ready');
      assert.strictEqual(ready.tls, 'plain_network');
      assert.ok(plain.events.some(e => e.event === 'plain_http_network'));
      assert.ok([200, 503].includes((await fetch(`http://127.0.0.1:${ready.port}/api/v1/health`)).status));
    } finally { await plain.kill(); }
    await sleep(200);
    await pool.request().query('DELETE FROM heartbeat');   // (the killed process's last heartbeat is not "another MMP")

    // HTTPS, an expired certificate does not stop the start (it is said); a renewed file is taken up
    const old = makePfx('expired', { names: ['mmp.plant.example'], days: -1 });
    const live = path.join(dir, 'live.pfx'); fs.copyFileSync(old.pfx, live);
    const p = spawnMmp({ ...rt.env, MMP_PORT: '0', MMP_HOST: '0.0.0.0', MMP_TLS_PFX: live, MMP_TLS_PFX_PASSWORD: PW, MMP_TLS_CHECK_MS: '300' });
    try {
      const ready = await p.wait('ready');
      assert.strictEqual(ready.tls, 'https');
      assert.ok(p.events.some(e => e.event === 'tls_cert_expired' && e.days >= 1));
      await assert.rejects(get(ready.port, '/api/v1/health', { ca: old.crt }), /expired/i, 'a client sees that it is over');
      fs.writeFileSync(live, 'half a file');
      assert.strictEqual((await p.wait('tls_reload_failed')).reason, 'format');
      await sleep(900);
      assert.strictEqual(p.events.filter(e => e.event === 'tls_reload_failed').length, 1, 'said once for that file');
      fs.copyFileSync(a.pfx, live);
      await p.wait('tls_reloaded');
      // now a valid certificate is in service: a file that is over, or not valid yet, does not replace it
      const future = makePfx('future', { names: ['mmp.plant.example'], from: 5, days: 30 });
      for (const [file, reason] of [[old.pfx, 'expired'], [future.pfx, 'not_yet_valid']]) {
        const n = p.events.length;
        fs.copyFileSync(file, live);
        for (let i = 0; i < 40 && !p.events.slice(n).some(e => e.event === 'tls_reload_failed' && e.reason === reason); i++) await sleep(100);
        assert.ok(p.events.slice(n).some(e => e.event === 'tls_reload_failed' && e.reason === reason), reason);
        assert.ok([200, 503].includes((await get(ready.port, '/api/v1/health', { ca: a.crt })).status), 'the valid certificate is still the one shown');
      }
      assert.strictEqual(p.events.filter(e => e.event === 'tls_reloaded').length, 1);
      const r = await get(ready.port, '/api/v1/health', { ca: a.crt });
      assert.ok([200, 503].includes(r.status));
    } finally { await p.kill(); }
  } finally { await pool.close(); }
});
