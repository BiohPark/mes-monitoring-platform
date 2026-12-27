'use strict';
// A1: sign-in with the directory's password. A synthetic directory (real TLS, its own small reader of requests, answers
// a test chooses) stands for Active Directory; whether a real directory server understands the messages was checked once
// against OpenLDAP (docs/adr/010). What is proven here: the password leaves only over a verified connection and at most
// once an attempt, MMP never sends more wrong ones than its limit, and nothing but the directory's yes opens a session.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { sql, skipNoDb, freshDb, startApp, client, dbEnv, freePort, runtimeLogin, spawnMmp, sleep, ADMIN_PW } = require('./helpers');
const { ensureBuilt, launch, loggedInPage, skipNoBrowser } = require('./browser');
const { createDirectory, channel, ldapConfig, sessionDomain, settingFaults, serversOf, answerIn, bindRequest, reasonOf } = require('../src/server/ldap');
const { dbConfig, connect, migrate, migrationFiles } = require('../src/server/db');
const { hashPassword } = require('../src/server/auth');
const { backup, restoreCheck } = require('../src/server/backup');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-ldap-'));
const ssl = (...a) => execFileSync('openssl', a, { stdio: ['ignore', 'ignore', 'pipe'] });
// a certificate of its own CA (so "trusted" is exactly this file)
function makeCert(name, san = 'IP:127.0.0.1') {
  const key = path.join(dir, `${name}.key`); const crt = path.join(dir, `${name}.crt`);
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '30', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${san}`);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt), file: crt };
}
let made = null;
const certs = () => (made ||= { good: makeCert('dc'), other: makeCert('other'), named: makeCert('named', 'DNS:dc9.plant.example') });

const len = n => (n < 128 ? Buffer.from([n]) : n < 65536 ? Buffer.from([0x82, n >> 8, n & 255]) : Buffer.from([0x84, 0, n >> 16, (n >> 8) & 255, n & 255]));
const tlv = (tag, ...p) => { const b = Buffer.concat(p); return Buffer.concat([Buffer.from([tag]), len(b.length), b]); };
const answer = (id, tag, code, text = '', { tail = [], after = [] } = {}) => tlv(0x30, tlv(2, Buffer.from([id])), tlv(tag, tlv(0x0a, Buffer.from([code])), tlv(4), tlv(4, Buffer.from(text)), ...tail), ...after);
const AD = code => `80090308: LdapErr: DSID-0C09044E, comment: AcceptSecurityContext error, data ${code}, v4563`;
// the elements in buf, as a server reads them
const read = buf => { const out = []; for (let at = 0; at < buf.length;) { if (buf.length < at + 2) return null; let n = buf[at + 1]; let from = at + 2; if (n > 127) { const k = n & 127; if (buf.length < from + k) return null; n = buf.readUIntBE(from, k); from += k; } if (buf.length < from + n) return null; out.push({ tag: buf[at], body: buf.subarray(from, from + n) }); at = from + n; } return out; };

// A directory server. opt.answer(bind, sock) -> bytes | null (say nothing) | 'hang up'; opt.startTls: 'yes' | 'no' | 'extra';
// .binds: every bind received ({ name, password }); .plain: every byte received before TLS
async function fakeDirectory(opt = {}) {
  const c = opt.cert || certs().good; const users = opt.users || {};
  const it = { binds: [], plain: Buffer.alloc(0), conns: 0, socks: new Set(), opt };
  const usual = b => { const u = users[b.name.toLowerCase()]; return u && u.password === b.password ? answer(b.id, 0x61, u.code ?? 0, u.text) : answer(b.id, 0x61, 49, AD('52e')); };
  const serve = sock => {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', async d => {
      buf = Buffer.concat([buf, d]);
      const ms = read(buf); if (!ms) return; buf = Buffer.alloc(0);
      for (const m of ms) {
        const [id, op] = read(m.body);
        if (op.tag === 0x42) return void sock.end();
        const [, name, password] = read(op.body); const b = { id: id.body[0], name: name.body.toString(), password: password.body.toString() };
        it.binds.push(b);
        const a = await (it.opt.answer || usual)(b, sock);
        if (a === 'hang up') sock.destroy(); else if (a) sock.write(a);
      }
    });
  };
  const server = net.createServer(raw => {
    it.conns++; it.socks.add(raw); raw.on('close', () => it.socks.delete(raw)); raw.on('error', () => {});
    if (it.opt.silent) return void raw.resume();
    const secure = () => { const s = new tls.TLSSocket(raw, { isServer: true, key: c.key, cert: c.cert }); serve(s); };
    if (!opt.startTls) return secure();
    const first = d => {
      it.plain = Buffer.concat([it.plain, d]);
      raw.off('data', first);
      if (opt.startTls === 'no') return void raw.write(answer(1, 0x78, 52));
      if (opt.startTls === 'mute') return; if (opt.startTls === 'gone') return void raw.end();
      if (opt.startTls === 'extra') return void raw.write(Buffer.concat([answer(1, 0x78, 0), answer(2, 0x61, 0)]));
      raw.write(answer(1, 0x78, 0)); secure();
    };
    raw.on('data', first);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  it.port = server.address().port; it.url = `${opt.startTls ? 'ldap' : 'ldaps'}://127.0.0.1:${it.port}`;
  it.close = () => { for (const s of it.socks) s.destroy(); return new Promise(r => server.close(r)); };
  return it;
}
const envFor = (servers, more) => ({ MMP_LDAP_URL: servers.map(s => s.url || s).join(','), MMP_LDAP_DOMAIN: 'PLANT', MMP_LDAP_CA_FILE: certs().good.file, ...more });
const closed = async () => { const p = await freePort(); return `ldaps://127.0.0.1:${p}`; };

test('LDAP settings: a session is tied to the domain only while the settings let somebody in; a CA file is not read over the network', () => {
  const on = { MMP_LDAP_URL: 'ldaps://dc1.plant.example', MMP_LDAP_DOMAIN: 'Plant' };
  assert.deepStrictEqual([sessionDomain(on), sessionDomain({ ...on, MMP_LDAP_CA_FILE: 'C:\\gone.pem' })], ['PLANT', 'PLANT'], 'a CA file away for a moment ends nobody');
  assert.deepStrictEqual([sessionDomain({}), sessionDomain({ MMP_LDAP_DOMAIN: 'PLANT' }), sessionDomain({ ...on, MMP_LDAP_URL: 'dc1' }), sessionDomain(on, { plainHttp: true }), sessionDomain({ ...on, MMP_LDAP_CA_FILE: '//files.plant.example/ca.pem' })], ['', '', '', '', '']);
  for (const f of ['\\\\files.plant.example\\ca.pem', '//files.plant.example/ca.pem']) assert.throws(() => ldapConfig({ ...on, MMP_LDAP_CA_FILE: f }), e => e.reason === 'path_not_full' && e.setting === 'MMP_LDAP_CA_FILE');
});

test('LDAP settings: off without any, every wrong one by its name, servers and their ports', () => {
  assert.strictEqual(ldapConfig({}), null);
  assert.deepStrictEqual(settingFaults({}), []);
  assert.deepStrictEqual(serversOf('ldaps://dc1.plant.example, LDAP://dc2.plant.example:1389/,ldaps://[2001:db8::1]'), [
    { host: 'dc1.plant.example', port: 636, tls: 'direct' }, { host: 'dc2.plant.example', port: 1389, tls: 'starttls' }, { host: '2001:db8::1', port: 636, tls: 'direct' }]);
  for (const bad of ['dc1.plant.example', 'http://dc1.plant.example', 'ldaps://', 'ldaps://dc1:0', 'ldaps://dc1:70000', 'ldaps://kim@dc1', 'ldaps://dc1/dc=plant', 'ldaps://dc1,', 'ldaps://a,ldaps://b,ldaps://c,ldaps://d,ldaps://e', 'ldaps://[zz]']) assert.strictEqual(serversOf(bad), null, bad);
  const p = (o, plain) => { try { ldapConfig(o, { plainHttp: plain }); return null; } catch (e) { assert.strictEqual(e.code, 'ldap_config_invalid'); return [e.reason, e.setting]; } };
  const ok = envFor(['ldaps://dc1.plant.example']);
  assert.strictEqual(p(ok), null);
  assert.deepStrictEqual(p({ MMP_LDAP_DOMAIN: 'PLANT' }), ['required_missing', 'MMP_LDAP_URL']);
  assert.deepStrictEqual(p({ ...ok, MMP_LDAP_DOMAIN: '' }), ['required_missing', 'MMP_LDAP_DOMAIN']);
  assert.deepStrictEqual(p({ ...ok, MMP_LDAP_DOMAIN: 'plant.example' }), ['ldap_domain_invalid', 'MMP_LDAP_DOMAIN'], 'the short name, not the DNS one');
  assert.deepStrictEqual(p({ ...ok, MMP_LDAP_MAX_FAILURES: '0' }), ['number_invalid', 'MMP_LDAP_MAX_FAILURES']);
  assert.deepStrictEqual(p({ ...ok, MMP_LDAP_FAILURE_MINUTES: '30m' }), ['number_invalid', 'MMP_LDAP_FAILURE_MINUTES']);
  assert.deepStrictEqual(p({ ...ok, MMP_LDAP_CA_FILE: path.join(dir, 'nope.pem') }), ['ldap_ca_file_unreadable', 'MMP_LDAP_CA_FILE']);
  assert.deepStrictEqual(p(ok, true), ['ldap_needs_https', 'MMP_LDAP_URL'], 'the password would cross the network to the proxy unencrypted');
  const { failures, minutes } = ldapConfig(ok); assert.deepStrictEqual([failures, minutes], [3, 30]);
});

test('LDAP messages: whole answers only, definite lengths, nothing damaged or oversized accepted', () => {
  const a = answer(2, 0x61, 49, AD('52e'));
  for (let i = 0; i < a.length; i++) assert.strictEqual(answerIn(a.subarray(0, i)), null, `${i} bytes of ${a.length}: wait for more`);
  const r = answerIn(a); assert.deepStrictEqual([r.id, r.tag, r.code, r.size, reasonOf(r.text)], [2, 0x61, 49, a.length, 'dir_wrong_password']);
  // what a server may add: a referral, SASL data, controls after the operation
  assert.strictEqual(answerIn(answer(2, 0x61, 0, '', { tail: [tlv(0xa3, tlv(4, Buffer.from('ldap://x'))), tlv(0x87, Buffer.from('zz'))], after: [tlv(0xa0, tlv(0x30, tlv(4, Buffer.from('1.2'))))] })).code, 0);
  assert.strictEqual(answerIn(answer(2, 0x61, 0, 'x'.repeat(20000))).code, 0, 'a long length');
  const bad = (b, why) => assert.throws(() => answerIn(b), e => e.code === 'ldap_answer_invalid', why);
  bad(Buffer.from('HTTP/1.1 400'), 'not LDAP');
  bad(Buffer.from([0x30, 0x80, 0x02, 0x01, 0x02]), 'indefinite length');
  bad(Buffer.from([0x30, 0x84, 0x7f, 0xff, 0xff, 0xff]), 'a length nobody sends here is refused before its bytes are waited for');
  bad(Buffer.from([0x30, 0x85, 0, 0, 0, 0, 1]), 'a length of five bytes');
  bad(tlv(0x30, tlv(2, Buffer.from([2])), Buffer.from([0x61, 0x20, 0x0a, 0x01, 0x00])), 'an inner length past the message');
  bad(tlv(0x30, tlv(2, Buffer.from([2])), tlv(0x61, tlv(2, Buffer.from([0])), tlv(4), tlv(4))), 'a result that is not an enumeration');
  bad(tlv(0x30, tlv(2, Buffer.from([2])), tlv(0x65, tlv(0x0a, Buffer.from([0])), tlv(4), tlv(4))), 'another operation');
  bad(tlv(0x30, tlv(2, Buffer.from([2])), tlv(0x61, tlv(0x0a, Buffer.from([0])))), 'cut short');
  assert.strictEqual(answerIn(answer(0, 0x78, 52)).id, 0, 'a notice of disconnection is read as one');
  // the request, byte by byte, once (RFC 4511: messageID 2, version 3, simple)
  assert.strictEqual(bindRequest(2, 'P\\k', 'pw').toString('hex'), '3011020102600c0201030403505c6b80027077');
  assert.strictEqual(bindRequest(2, 'n', '가'.repeat(100)).includes(Buffer.from('가'.repeat(100))), true, 'UTF-8, long form');
  for (const [d, w] of [['525', 'dir_unknown_user'], ['530', 'dir_logon_hours'], ['532', 'dir_password_expired'], ['533', 'dir_disabled'], ['773', 'dir_password_must_change'], ['775', 'dir_locked'], ['999', 'dir_refused']]) assert.strictEqual(reasonOf(AD(d)), w);
  assert.strictEqual(reasonOf(''), 'dir_refused');
});

test('LDAP connection: one that ended before the question went out has not been sent it', async () => {
  const sock = Object.assign(new (require('node:events'))(), { wrote: 0, write() { this.wrote++; if (this.breaks) throw new Error('x'); }, destroy() {} });
  const c = channel(sock); sock.emit('close');
  await assert.rejects(c.ask(Buffer.from('q'), 1, 0x61, 1000), e => e.code === 'ldap_closed' && e.sent === false); assert.strictEqual(sock.wrote, 0);
  const torn = Object.assign(new (require('node:events'))(), { write() { throw new Error('x'); }, destroy() {} });
  await assert.rejects(channel(torn).ask(Buffer.from('q'), 1, 0x61, 60e3), e => e.code === 'ldap_closed' && e.sent !== false, 'and no timer is left (this file would not end)');
});

test('LDAP bind: only over a verified connection, once, and never an empty password', { timeout: 120e3 }, async () => {
  const users = { 'plant\\kim': { password: '비밀 번호-1' } }; const open = [];
  const start = async o => { const s = await fakeDirectory({ users, ...o }); open.push(s); return s; };
  const dirOf = (servers, more, limits) => { const env = envFor(servers, more); const d = createDirectory({ config: () => ldapConfig(env), limits }); return { d, cfg: d.config() }; };
  const ask = async (servers, pw = '비밀 번호-1', more, limits) => { const { d, cfg } = dirOf(servers, more, limits); try { return await d.check(cfg, 'kim', pw); } catch (e) { return [e.code, e.reason ?? null, e.sent]; } finally { d.close(); await sleep(20); assert.strictEqual(d.open(), 0, 'no socket is left'); } };
  try {
    for (const startTls of [undefined, 'yes']) {
      const s = await start({ startTls });
      assert.deepStrictEqual(await ask([s]), { ok: true });
      assert.deepStrictEqual(s.binds.map(b => [b.name, b.password]), [['PLANT\\kim', '비밀 번호-1']], 'DOMAIN\\login, UTF-8');
      assert.deepStrictEqual(await ask([s], 'wrong'), { ok: false, reason: 'dir_wrong_password', spent: true });
      if (startTls) assert.ok(!s.plain.includes('kim') && s.plain.length === 2 * 31, 'only the StartTLS request went out unencrypted');
      for (const empty of ['', 'a\0b']) assert.deepStrictEqual(await ask([s], empty), { ok: false, reason: 'dir_refused', spent: false });
      assert.strictEqual(s.binds.length, 2, 'neither was sent');
    }
    // the password was right, only too old
    const old = await start({ answer: b => answer(b.id, 0x61, 49, AD('532')) });
    assert.deepStrictEqual(await ask([old]), { ok: false, reason: 'dir_password_expired', spent: false });
    // connections that are not good enough: nothing is sent
    const unknown = await start({ cert: certs().other }); const named = await start({ cert: certs().named });
    const no = await start({ startTls: 'no' }); const extra = await start({ startTls: 'extra' });
    assert.deepStrictEqual(await ask([unknown]), ['ldap_tls_failed', 'cert_untrusted', false]);
    assert.deepStrictEqual(await ask([named], undefined, { MMP_LDAP_CA_FILE: certs().named.file }), ['ldap_tls_failed', 'cert_name', false], 'trusted, but another server\'s certificate');
    assert.deepStrictEqual(await ask([no]), ['ldap_starttls_failed', 'refused', false]);
    assert.deepStrictEqual(await ask([extra]), ['ldap_starttls_failed', 'answer', false], 'bytes slipped in before TLS');
    assert.deepStrictEqual(await ask([await start({ startTls: 'gone' })]), ['ldap_starttls_failed', 'closed', false]);
    assert.deepStrictEqual(await ask([await start({ startTls: 'mute' })], undefined, {}, { connectMs: 200 }), ['ldap_starttls_failed', 'timeout', false]);
    assert.ok(no.plain.includes(Buffer.from('1.3.6.1.4.1.1466.20037')), 'the request is StartTLS\'s own');
    // the name in the setting is what the certificate has to carry
    const local = await start({ cert: makeCert('local', 'DNS:localhost') });
    assert.deepStrictEqual(await ask([`ldaps://localhost:${local.port}`], undefined, { MMP_LDAP_CA_FILE: path.join(dir, 'local.crt') }), { ok: true });
    assert.deepStrictEqual(await ask([local], undefined, { MMP_LDAP_CA_FILE: path.join(dir, 'local.crt') }), ['ldap_tls_failed', 'cert_name', false]);
    assert.deepStrictEqual(await ask([await closed()]), ['ldap_unreachable', 'connect', false]);
    for (const s of [unknown, named, no, extra]) { assert.strictEqual(s.binds.length, 0); assert.ok(!s.plain.includes('kim')); }
    // before the password is sent, the next server is asked; the one that worked is asked first the next time
    const good = await start({}); const gone = await closed();
    const two = dirOf([gone, unknown, good]);
    assert.deepStrictEqual(await two.d.check(two.cfg, 'kim', '비밀 번호-1'), { ok: true });
    const seen = unknown.conns; assert.deepStrictEqual(await two.d.check(two.cfg, 'kim', '비밀 번호-1'), { ok: true });
    assert.strictEqual(unknown.conns, seen); assert.strictEqual(good.binds.length, 2);
    assert.deepStrictEqual(await two.d.probe(two.cfg), ['ldap_unreachable connect', 'ldap_tls_failed cert_untrusted', 'ok']);
    assert.strictEqual(good.binds.length, 2, 'a probe sends no name and no password'); two.d.close();
    // one dead server and a good one: the same sign-in gets to the good one, whichever is asked first
    for (const order of [[gone, good], [good, gone]]) { const p = dirOf(order); for (let i = 0; i < 3; i++) assert.deepStrictEqual(await p.d.check(p.cfg, 'kim', '비밀 번호-1'), { ok: true }, `${i}`); p.d.close(); }
    // two servers that never answer in front of a good one: the attempts together get past them
    const deaf = [await start({ silent: true }), await start({ silent: true })];
    const three = dirOf([...deaf, good], {}, { connectMs: 150, totalMs: 500, bindMs: 200 });
    let r = null; for (let i = 0; i < 3 && !(r && r.ok); i++) r = await three.d.check(three.cfg, 'kim', '비밀 번호-1').catch(e => { assert.strictEqual(e.sent, false); return e; });
    assert.deepStrictEqual(r, { ok: true }); three.d.close();
    // after it is sent: never again, on no server
    const next = await start({}); const L = { connectMs: 1000, totalMs: 1200, bindMs: 200 };
    for (const [what, a, want] of [['no answer', () => null, ['ldap_timeout', null, true]], ['hung up', () => 'hang up', ['ldap_closed', null, true]],
      ['another id', b => answer(b.id + 1, 0x61, 0), ['ldap_answer_invalid', null, true]], ['another operation', b => answer(b.id, 0x78, 0), ['ldap_answer_invalid', null, true]],
      ['a notice', () => answer(0, 0x78, 52), ['ldap_closed', null, true]], ['too long', () => Buffer.from([0x30, 0x83, 0xff, 0xff, 0xff]), ['ldap_answer_invalid', null, true]],
      ['result 1', b => answer(b.id, 0x61, 1), ['ldap_result', 'result_1', true]], ['a referral', b => answer(b.id, 0x61, 10), ['ldap_result', 'result_10', true]], ['busy', b => answer(b.id, 0x61, 51), ['ldap_result', 'result_51', true]]]) {
      const s = await start({ answer: a });
      assert.deepStrictEqual(await ask([s, next], undefined, {}, L), want, what);
      assert.strictEqual(s.binds.length, 1, what);
    }
    assert.strictEqual(next.binds.length, 0, 'the second server never saw the password');
    // an answer in pieces is one answer
    const slow = await start({ answer: async (b, sock) => { for (const x of answer(b.id, 0x61, 0)) { sock.write(Buffer.from([x])); await sleep(2); } return null; } });
    assert.deepStrictEqual(await ask([slow]), { ok: true });
    // too many at once, and a stop: said at once, nothing sent / the socket ends
    const mute = await start({ answer: () => null }); const m = dirOf([mute], {}, { atOnce: 1 });
    const first = m.d.check(m.cfg, 'kim', 'x').catch(e => [e.code, e.sent]);
    await assert.rejects(m.d.check(m.cfg, 'kim', 'x'), e => e.code === 'ldap_busy' && e.sent === false);
    while (!mute.binds.length) await sleep(5);
    m.d.close(); assert.deepStrictEqual(await first, ['ldap_closed', true]);
    await assert.rejects(m.d.check(m.cfg, 'kim', 'x'), e => e.code === 'ldap_closed' && e.sent === false);
  } finally { for (const s of open) await s.close(); }
});

const signIn = async (base, login, password) => { const r = await fetch(`${base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login, password }) }); return { status: r.status, body: await r.json(), retry: r.headers.get('retry-after'), cookie: (r.headers.get('set-cookie') || '').split(';')[0], age: Number((/Max-Age=(\d+)/.exec(r.headers.get('set-cookie') || '') || [])[1]) }; };
const as = (base, cookie, p, method = 'GET', body) => fetch(base + p, { method, headers: { cookie, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

test('LDAP sign-in: the directory decides, MMP limits what it sends, the session is the account\'s as it is now', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const pool = await freshDb('ldap');
  const PW = 'correct horse 1';
  const ad = await fakeDirectory({ users: { 'plant\\kim': { password: PW }, 'plant\\lee': { password: PW }, 'plant\\admin': { password: PW } } });
  let from = 0;   // (every attempt from another machine: the memory limits and the one-row-a-minute rule stay out of the way)
  const env = envFor([ad]);
  const begin = () => startApp(pool, { api: { limiter: { limits: { pair: [1000, 60e3], source: [1000, 60e3] } }, auditPerMin: 1000, directoryTurnMs: 700, sourceOf: () => `10.0.0.${++from}`, directory: createDirectory({ config: () => ldapConfig(env), domain: () => env.MMP_LDAP_DOMAIN, limits: { totalMs: 1500, connectMs: 500, bindMs: 200 } }) } });
  let app = await begin();
  const row = async login => (await pool.request().input('l', sql.NVarChar(64), login).query('SELECT * FROM app_user WHERE login = @l')).recordset[0];
  const lastAudit = async () => { const r = (await pool.request().query("SELECT TOP (1) action, actor, after_json FROM audit_log WHERE entity = 'app_user' ORDER BY id DESC")).recordset[0]; return { ...r, after: JSON.parse(r.after_json || 'null') }; };
  const forget = () => pool.request().query('UPDATE app_user SET dir_tries = 0, dir_tried_utc = NULL');
  try {
    let c = await client(app.base);
    const users = async () => c.get('/api/v1/admin/users');
    // the account: no password here, no wall, a name the directory can have
    const refuse = async (o, m) => { const e = await c.post('/api/v1/admin/users', { login: 'x1', role: 'viewer', auth: 'ldap', ...o }).then(() => null, x => x); assert.strictEqual(e && e.status, 400, m); assert.match(e.body.errors.join(), m); };
    await refuse({ password: 'some-password-1' }, /password is not kept/); await refuse({ role: 'wall' }, /auth must be local/); await refuse({ login: 'x'.repeat(21) }, /at most 20/); await refuse({ auth: 'AD' }, /auth must be local or ldap/);
    const kim = await c.post('/api/v1/admin/users', { login: 'kim', role: 'operator', auth: 'ldap' });
    assert.ok(!('dir_tries' in (await users()).find(u => u.login === 'kim')) && !('pw_hash' in kim));
    const made = (await lastAudit()).after; assert.deepStrictEqual([made.login, made.auth, made.role], ['kim', 'ldap', 'operator']); assert.ok(!('dir_tries' in made) && !('pw_hash' in made));

    // in: the name as it is stored is what the directory is asked about
    const s = await signIn(app.base, 'KIM', PW);
    assert.deepStrictEqual([s.status, s.body, s.age], [200, { login: 'kim', role: 'operator', auth: 'ldap' }, 14 * 3600]);
    assert.strictEqual(ad.binds.at(-1).name, 'PLANT\\kim');
    assert.deepStrictEqual((await as(app.base, s.cookie, '/api/v1/me')).body.auth, 'ldap');
    assert.ok(!JSON.stringify((await pool.request().query('SELECT * FROM audit_log')).recordset).includes(PW) && !app.logLines.join().includes(PW));
    assert.deepStrictEqual((await as(app.base, s.cookie, '/api/v1/me/password', 'POST', { current_password: PW, new_password: 'another-password-1' })).body.error, 'directory_account');
    // 14 hours, not moved by use
    const end = () => pool.request().query("SELECT DATEDIFF(second, SYSUTCDATETIME(), s.expires_utc) AS left_s FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE u.login = 'kim'").then(r => r.recordset.map(x => x.left_s));
    assert.ok(Math.abs((await end())[0] - 14 * 3600) < 30);
    await pool.request().query("UPDATE s SET created_utc = DATEADD(hour, -10, s.created_utc), expires_utc = DATEADD(hour, -10, s.expires_utc) FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE u.login = 'kim'");
    assert.strictEqual((await as(app.base, s.cookie, '/api/v1/me')).status, 200);
    assert.ok(Math.abs((await end())[0] - 4 * 3600) < 30, 'used, and still ending when it did');

    // not in: names that are no account here, and local ones, never reach the directory
    let n = ad.binds.length;
    assert.deepStrictEqual([(await signIn(app.base, 'nobody', PW)).status, (await signIn(app.base, 'admin', PW)).status, (await signIn(app.base, 'kim', '')).status], [401, 401, 401]);
    assert.strictEqual(ad.binds.length, n);
    // why is in the audit trail, not in the answer; the one thing the person can mend is said
    const wrong = await signIn(app.base, 'kim', 'wrong');
    assert.deepStrictEqual([wrong.status, wrong.body], [401, { error: 'wrong login or password' }]);
    assert.strictEqual((await lastAudit()).after.reason, 'dir_wrong_password'); assert.strictEqual((await row('kim')).dir_tries, 1);
    ad.opt.answer = b => answer(b.id, 0x61, 49, AD('773'));
    assert.deepStrictEqual((await signIn(app.base, 'kim', PW)).body, { error: 'directory_password_expired' });
    assert.strictEqual((await row('kim')).dir_tries, 1, 'the password was right: not a wrong attempt');
    ad.opt.answer = null;
    assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 200); assert.strictEqual((await row('kim')).dir_tries, 0, 'the right one clears the count');

    // the limit: many at once, a restart, then the right password — three were sent, no more
    n = ad.binds.length;
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn(app.base, 'kim', `wrong ${i}`)));
    assert.strictEqual(ad.binds.length - n, 3, 'attempts together share the limit');
    assert.deepStrictEqual([many.filter(x => x.status === 401).length, many.filter(x => x.status === 429 && x.body.error === 'directory_paused' && Number(x.retry) === 1800).length], [3, 9]);
    assert.deepStrictEqual((await pool.request().query("SELECT actor, after_json FROM audit_log WHERE action = 'login_throttled'")).recordset.map(x => [x.actor, JSON.parse(x.after_json).reason]), [['kim', 'dir_paused']], 'that the limit is used up has a row of its own, once');
    await app.close(); app = await begin(); c = await client(app.base);
    assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 429); assert.strictEqual(ad.binds.length - n, 3, 'a restart gives no new attempts');
    assert.strictEqual((await lastAudit()).after.reason, 'dir_paused');
    await pool.request().query("UPDATE app_user SET dir_tried_utc = DATEADD(minute, -31, SYSUTCDATETIME()) WHERE login = 'kim'");
    assert.strictEqual((await signIn(app.base, 'kim', 'wrong')).status, 401); assert.strictEqual((await row('kim')).dir_tries, 1, 'the window is over: from one again');
    await pool.request().query("UPDATE app_user SET dir_tries = 3 WHERE login = 'kim'");
    let u = (await users()).find(x => x.login === 'kim');
    await c.put(`/api/v1/admin/users/${u.id}`, { disabled: true }); await c.put(`/api/v1/admin/users/${u.id}`, { disabled: false });
    assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 200, 'off and on: an administrator lets it start over');

    // one at a time: a wrong one still on its way when the right one comes is not forgotten by it, and one that never left
    // puts back what was there
    { let go; const held = new Promise(r => { go = r; }); n = ad.binds.length;
      ad.opt.answer = async b => { if (b.password === PW) return answer(b.id, 0x61, 0); await held; return answer(b.id, 0x61, 49, AD('52e')); };
      const slow = signIn(app.base, 'kim', 'wrong'); while (ad.binds.length === n) await sleep(5);
      const right = signIn(app.base, 'kim', PW); await sleep(150); assert.strictEqual(ad.binds.length - n, 1, 'the second waits for the first'); go();
      assert.deepStrictEqual([(await slow).status, (await right).status, (await row('kim')).dir_tries], [401, 200, 0]);
      ad.opt.answer = null; await signIn(app.base, 'kim', 'wrong');
      const before = await row('kim'); const url = env.MMP_LDAP_URL; env.MMP_LDAP_URL = await closed(); await sleep(20); await signIn(app.base, 'kim', PW); env.MMP_LDAP_URL = url;
      const after = await row('kim'); assert.deepStrictEqual([after.dir_tries, after.dir_tried_utc.toISOString()], [1, before.dir_tried_utc.toISOString()], 'the time too: the pause does not grow');
      // its turn does not come in time: told so, nothing sent
      n = ad.binds.length; ad.opt.answer = () => null; const mute = signIn(app.base, 'kim', PW); while (ad.binds.length === n) await sleep(5);
      const late = await signIn(app.base, 'kim', PW); assert.deepStrictEqual([late.status, late.body.error, ad.binds.length - n], [503, 'busy', 1]);
      // ... and the next one does not get past the one still asking either
      const third = await signIn(app.base, 'kim', PW); assert.deepStrictEqual([third.status, ad.binds.length - n], [503, 1]);
      await mute; ad.opt.answer = null; assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 200, 'the line goes on'); await forget();
      // "busy" and "unavailable" of the directory's own use up places too
      n = ad.binds.length; ad.opt.answer = b => answer(b.id, 0x61, 51); const got = []; for (let i = 0; i < 4; i++) got.push((await signIn(app.base, 'kim', PW)).status);
      assert.deepStrictEqual([got, ad.binds.length - n], [[503, 503, 503, 429], 3]); ad.opt.answer = null; await forget(); }
    // the window is a little longer than the setting: the directory's begins when the password arrives there
    await pool.request().query("UPDATE app_user SET dir_tries = 3, dir_tried_utc = DATEADD(second, -1804, SYSUTCDATETIME()) WHERE login = 'kim'");
    assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 429); await forget();
    // a password that can only be one MMP keeps (the config tool's variable) is not sent on
    n = ad.binds.length; const own = await fetch(`${app.base}/api/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'kim', password: PW, auth: 'local' }) });
    assert.deepStrictEqual([own.status, ad.binds.length - n], [401, 0]);
    // ... and the tool says so by itself: should `admin` have become the directory's, the variable's password stays here
    const kept = (await row('admin')).pw_hash; await pool.request().query("UPDATE app_user SET auth = 'ldap', pw_hash = NULL WHERE login = 'admin'");
    const bundle = path.join(__dirname, '../examples/demo.mmp.json');
    assert.strictEqual(await require('../src/server/configcli').run(['--config-preview', bundle, '--url', app.base], { MMP_ADMIN_PASSWORD: ADMIN_PW }, { out: () => {}, err: () => {}, password: async () => 'asked' }), 3); assert.strictEqual(ad.binds.length - n, 0);
    await pool.request().input('h', sql.NVarChar(256), kept).query("UPDATE app_user SET auth = 'local', pw_hash = @h WHERE login = 'admin'");

    // sent and no answer: counted, one connection; away before it was sent: not counted; local accounts get in all the while
    n = ad.binds.length; ad.opt.answer = () => null;
    assert.deepStrictEqual((await signIn(app.base, 'kim', PW)).body, { error: 'directory_unavailable' });
    assert.deepStrictEqual([ad.binds.length - n, (await row('kim')).dir_tries], [1, 1]);
    ad.opt.answer = null; const was = env.MMP_LDAP_URL; env.MMP_LDAP_URL = await closed();
    assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 503); assert.strictEqual((await row('kim')).dir_tries, 1);
    assert.strictEqual((await signIn(app.base, 'admin', ADMIN_PW)).status, 200);
    env.MMP_LDAP_URL = 'ldaps://'; assert.strictEqual((await signIn(app.base, 'kim', PW)).status, 503);
    assert.ok(app.logLines.some(l => l.includes('"ldap_url_invalid"')) && app.logLines.some(l => /directory_unavailable.*ldap_unreachable.*"sent":false/.test(l)));
    assert.ok(!app.logLines.join().includes('127.0.0.1:') , 'no address in the log');
    env.MMP_LDAP_URL = was; await forget();

    // the account changes while the directory is thinking: no session comes of the answer
    const during = async change => {
      let go; const held = new Promise(r => { go = r; }); let asked; const got = new Promise(r => { asked = r; });
      ad.opt.answer = async b => { asked(); await held; return answer(b.id, 0x61, 0); };
      const p = signIn(app.base, 'kim', PW); await got; await change(); go();
      const r = await p; ad.opt.answer = null; return r.status;
    };
    const put = o => c.put(`/api/v1/admin/users/${u.id}`, o); const count = async () => (await end()).length;
    assert.strictEqual(await during(() => put({ login: 'kim2' })), 401); assert.strictEqual(await count(), 0); await put({ login: 'kim' });
    assert.strictEqual(await during(() => put({ disabled: true })), 401); await put({ disabled: false });
    assert.strictEqual(await during(async () => { await put({ disabled: true }); await put({ disabled: false }); }), 401, 'off and on: the sessions of before are over, an answer of before too');
    assert.strictEqual(await count(), 0); assert.strictEqual((await row('kim')).dir_tried_utc, null);
    assert.strictEqual(await during(() => put({ auth: 'local', password: 'a-local-password-1' })), 401);
    // local now: its own password, a 7-day session; the way back needs none, the way here does
    const loc = await signIn(app.base, 'kim', 'a-local-password-1'); assert.deepStrictEqual([loc.status, loc.body.auth, loc.age], [200, 'local', 7 * 86400]);
    await put({ auth: 'ldap' }); assert.strictEqual((await as(app.base, loc.cookie, '/api/v1/me')).status, 401, 'the session of the other way in is over');
    assert.strictEqual((await row('kim')).pw_hash, null);
    await assert.rejects(put({ auth: 'local' }), e => e.status === 400 && /password is required/.test(e.body.errors.join()));
    // another name, another domain: the sessions end
    const s2 = await signIn(app.base, 'kim', PW); await put({ login: 'lee' }); assert.strictEqual((await as(app.base, s2.cookie, '/api/v1/me')).status, 401);
    const s3 = await signIn(app.base, 'lee', PW); assert.strictEqual(s3.status, 200); env.MMP_LDAP_DOMAIN = 'OTHER'; assert.strictEqual((await as(app.base, s3.cookie, '/api/v1/me')).status, 401); env.MMP_LDAP_DOMAIN = 'PLANT';

    // one administrator with a password kept here always stays
    await put({ role: 'admin' });
    u = (await users()).find(x => x.login === 'admin');
    for (const o of [{ auth: 'ldap' }, { disabled: true }, { role: 'viewer' }]) await assert.rejects(c.put(`/api/v1/admin/users/${u.id}`, o), e => e.status === 400 && e.body.errors.includes('this is the last active administrator with a local password'), JSON.stringify(o));

    // stopping with an answer outstanding does not wait for it
    ad.opt.answer = () => null; n = ad.binds.length; const left = signIn(app.base, 'lee', PW).catch(() => null);
    while (ad.binds.length === n) await sleep(5);
    const t0 = Date.now(); await app.close(); assert.ok(Date.now() - t0 < 1400, `closed in ${Date.now() - t0} ms`); await left;
  } finally { await app.close().catch(() => {}); await ad.close(); await pool.close(); }
});

test('LDAP on the screen: a directory account is made without a password, sent once, told what to do, and has no password page', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('ldap_ui'); const PW = 'correct horse 1';
  const ad = await fakeDirectory({ users: { 'plant\\kim': { password: PW } } });
  let env = envFor([ad]);
  const app = await startApp(pool, { api: { limiter: { limits: { pair: [1000, 60e3], source: [1000, 60e3] } }, auditPerMin: 1000, directory: createDirectory({ config: () => ldapConfig(env), domain: () => 'PLANT' }) } });
  const browser = await launch();
  try {
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    await page.goto(`${app.base}/#/admin/users`);
    await page.fill('#fld-login', 'kim');
    // a password typed before the account became the directory's is not sent (the server would refuse it)
    await page.fill('#fld-password', 'typed-too-early-1');
    await page.selectOption('#fld-auth', { label: '회사 계정(AD)' });
    await page.locator('#fld-password').waitFor({ state: 'detached', timeout: 5000 });
    await page.click('button:text-is("저장")');
    await page.locator('[data-testid=admin-users] td:text-is("회사 계정(AD)")').first().waitFor({ timeout: 10000 });

    const kim = await (await browser.newContext()).newPage();
    await kim.goto(app.base);
    const go = async pw => { await kim.fill('input[autocomplete=username]', 'kim'); await kim.fill('input[type=password]', pw); await kim.click('button[type=submit]'); };
    const told = text => kim.locator('[role=alert] .err', { hasText: text }).waitFor({ timeout: 10000 });
    await go('wrong'); await told('계정 또는 비밀번호가 맞지 않습니다');
    // pressed again while the directory is slow: one attempt
    let let_go; ad.opt.answer = b => new Promise(res => { let_go = () => res(answer(b.id, 0x61, 49, AD('532'))); });
    const n = ad.binds.length;
    await go(PW); await kim.locator('button[type=submit]:disabled').waitFor({ timeout: 5000 });
    await kim.press('input[type=password]', 'Enter'); await sleep(300);
    assert.strictEqual(ad.binds.length - n, 1);
    let_go(); await told('비밀번호를 바꿔야 합니다'); ad.opt.answer = null;
    env = envFor([await closed()]); await go(PW); await told('회사 계정을 확인할 수 없습니다'); env = envFor([ad]);
    await go('wrong'); await kim.waitForFunction(() => !document.querySelector('button[type=submit]').disabled); await go('wrong'); await kim.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
    await go(PW); await told('로그인을 잠시 멈췄습니다');
    await pool.request().query('UPDATE app_user SET dir_tries = 0, dir_tried_utc = NULL');
    await go(PW); await kim.locator('nav').first().waitFor({ timeout: 10000 });
    await kim.goto(`${app.base}/#/account`);
    await kim.getByText('비밀번호는 Windows에서 바꾸세요').waitFor({ timeout: 10000 });
    assert.strictEqual(await kim.locator('input[type=password]').count(), 0);

    await page.goto(`${app.base}/#/admin/audit?action=login_failed`);
    await page.click('[data-testid=audit-rows] > li:last-child summary');
    await page.getByText('회사 계정: 비밀번호가 틀림').first().waitFor({ timeout: 10000 });
  } finally { await browser.close(); await app.close(); await ad.close(); }
});

test('LDAP and the program: starts with wrong settings (that sign-in closed), checks the servers, wants a local administrator, upgrades 001', { skip: skipNoDb, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('ldap_boot'); const db = pool.config.database;
  const ad = await fakeDirectory({ users: { 'plant\\kim': { password: 'pw-of-kim' } } });
  const run = async (more, args) => { const p = spawnMmp({ PATH: process.env.PATH, ...dbEnv(), MMP_DB_NAME: db, ...more }, args); let out = ''; p.child.stdout.on('data', d => { out += d; }); const code = await p.exited; return { code, out, events: p.events }; };
  let app = null;
  try {
    // the command: our words, one line a server, no name
    const url = `${ad.url},${await closed()}`;
    assert.deepStrictEqual(await run({}, ['--check-directory']).then(r => [r.code, r.out.trim()]), [0, 'directory: off']);
    const good = await run(envFor([ad]), ['--check-directory']); assert.deepStrictEqual([good.code, good.out.trim().split('\n')], [0, ['directory: on', 'server_1: ok']]);
    const half = await run({ ...envFor([ad]), MMP_LDAP_URL: url }, ['--check-directory']); assert.deepStrictEqual([half.code, half.out.trim().split('\n')], [5, ['directory: on', 'server_1: ok', 'server_2: ldap_unreachable connect']]);
    const bad = await run({ ...envFor([ad]), MMP_LDAP_DOMAIN: 'plant.example' }, ['--check-directory']); assert.deepStrictEqual([bad.code, bad.out.trim().split('\n')], [5, ['directory: invalid', 'reason: ldap_domain_invalid']]);
    assert.strictEqual(ad.binds.length, 0);
    // the diagnostics' share text: the state and each server, no address, no domain
    const dg = await run({ ...envFor([ad]), MMP_LDAP_URL: `${url},ldaps://dc7.plant.example`, MMP_LDAP_DOMAIN: 'ZQPLANT' }, ['--diagnose']);
    assert.match(dg.out, /^directory: on servers=3$/m); assert.match(dg.out, /^directory\.server_1: ok$/m); assert.match(dg.out, /^directory\.server_2: ldap_unreachable connect$/m); assert.match(dg.out, /directory_server_down/);
    assert.ok(!/ZQPLANT|dc7/i.test(dg.out), 'the site\'s names stay here');

    const rt = await runtimeLogin('ldap_boot', db); const port = await freePort(); const env = { ...rt.env, MMP_PORT: String(port) };
    await pool.request().query("INSERT app_user (login, auth, role) VALUES ('kim', 'ldap', 'admin')");
    app = spawnMmp({ ...env, ...envFor([ad]), MMP_LDAP_URL: 'dc1.plant.example' }); await app.wait('ready');
    assert.deepStrictEqual(app.events.filter(e => e.event === 'ldap_config_invalid').map(e => e.reason), ['ldap_url_invalid']);
    const base = `http://127.0.0.1:${port}`;
    assert.deepStrictEqual([(await signIn(base, 'kim', 'pw-of-kim')).status, (await signIn(base, 'admin', ADMIN_PW)).status], [503, 200]);
    const stop = async () => { app.child.kill('SIGTERM'); assert.strictEqual(await app.exited, 0); };
    await stop();
    app = spawnMmp({ ...env, ...envFor([ad]) }); await app.wait('ready');
    assert.deepStrictEqual(app.events.filter(e => e.event === 'directory_sign_in').map(e => e.servers), [1]);
    const kim = await signIn(base, 'kim', 'pw-of-kim'); assert.deepStrictEqual([kim.status, (await as(base, kim.cookie, '/api/v1/me')).status], [200, 200]);
    await stop();
    // the settings are taken away, one line forgotten: that session is over
    app = spawnMmp({ ...env, MMP_LDAP_DOMAIN: 'PLANT' }); await app.wait('ready');
    assert.strictEqual((await as(base, kim.cookie, '/api/v1/me')).status, 401);
    await stop();

    // only administrators of the directory are left: refused, and --migrate-only makes a local one (or asks for it)
    await pool.request().query("UPDATE app_user SET disabled = 1 WHERE login = 'admin'");
    app = spawnMmp({ ...env, ...envFor([ad]) }); await assert.rejects(app.wait('ready')); assert.ok(app.events.some(e => e.event === 'admin_missing'));

    // a database of the release before (001 alone): accounts stay local, their sessions stay
    const old = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: db }), { retries: 1 });
    try {
      await old.request().batch("DECLARE @s nvarchar(max) = N''; SELECT @s += N'ALTER TABLE ' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.foreign_keys; EXEC (@s); SET @s = N''; SELECT @s += N'DROP TABLE ' + QUOTENAME(name) + N';' FROM sys.tables; EXEC (@s);");
      const files = migrationFiles();
      await migrate(old, { files: files.slice(0, 1), grants: false });   // (grants.sql names the tables of all migrations)
      await old.request().input('h', sql.NVarChar(256), await hashPassword(ADMIN_PW)).query("INSERT app_user (login, pw_hash, role) VALUES ('admin', @h, 'admin')");
      // a backup from before the upgrade, and one with an administrator of the directory: only who can sign in by MMP's own password is counted
      const checked = async () => { const own = dbConfig({ ...dbEnv(), MMP_DB_NAME: db }); return (await restoreCheck(own, { file: (await backup(own)).file, files })).admins; };
      assert.strictEqual(await checked(), 1);
      // the new program's diagnostics are asked before the upgrade too
      const before = await run({}, ['--diagnose']); assert.match(before.out, /^db\.admins_active: 1$/m);
      await old.request().input('h', sql.VarBinary(32), crypto.randomBytes(32)).query('INSERT app_session (sid_hash, user_id, pw_mark, expires_utc) SELECT @h, id, @h, DATEADD(hour, 1, SYSUTCDATETIME()) FROM app_user');
      await migrate(old, { files });
      assert.deepStrictEqual((await old.request().query('SELECT u.login, u.auth, u.dir_tries, (SELECT COUNT(*) FROM app_session) AS n FROM app_user u')).recordset, [{ login: 'admin', auth: 'local', dir_tries: 0, n: 1 }]);
      for (const q of ["UPDATE app_user SET pw_hash = NULL", "UPDATE app_user SET auth = 'ldap'", "INSERT app_user (login, auth, role) VALUES ('w', 'ldap', 'wall')", "INSERT app_user (login, auth, role) VALUES ('w', 'AD', 'viewer')"]) await assert.rejects(old.request().query(q), /CHECK/, q);
      await old.request().query("INSERT app_user (login, auth, role) VALUES ('kim', 'ldap', 'admin')"); assert.strictEqual(await checked(), 1);
    } finally { await old.close(); }
  } finally { if (app) await app.kill(); await ad.close(); await pool.close(); }
});
