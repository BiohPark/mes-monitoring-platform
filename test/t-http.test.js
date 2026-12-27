'use strict';
// B4c (S-17, S-34): the HTTP collector connects only where the destination policy allows, to the very address it
// checked; what the fetch-based collector did before still holds (status first, limits in bytes after decoding, one
// deadline, a real cancel); SQL collection is always encrypted; the storage certificate settings.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawn } = require('node:child_process');
const httpc = require('../src/server/collectors/http');
const sqlc = require('../src/server/collectors/sql');
const { dbConfig, dbCertState } = require('../src/server/db');
const { verdict } = require('../src/server/diag-rules');
const { skipNoDb, freshDb, startApp, client, catIds, spawnMmp, dbEnv, sleep } = require('./helpers');
const { ensureBuilt } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

const ctx = (extra = {}) => ({ env: {}, timeout_ms: 3000, max_rows: 100, max_bytes: 65536, ...extra });
const star = out => out.find(x => x.metric === '*');
const val = (out, m) => (out.find(x => x.metric === m) || {}).value;
const why = out => { const s = star(out); return s ? [s.quality, s.reason_code] : ['ok', null]; };

test('HTTP destination: only allowed addresses, judged after the name is resolved, and nothing is sent otherwise', async () => {
  const f = createFakeTarget(); const port = await f.listen();
  const url = `http://127.0.0.1:${port}/health`;
  try {
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx())), ['ok', null], 'loopback is in the default');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ http_allow: '' }))), ['collector_fail', 'http_dest_denied'], 'an empty list allows nothing (it is not the default)');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ http_allow: '10.0.0.0/8' }))), ['collector_fail', 'http_dest_denied']);
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ http_allow: '127.0.0.1' }))), ['ok', null]);
    assert.strictEqual(f.hits, 2, 'a refused destination is never contacted');
    // a name: every address it stands for must be allowed, and the lookup happens once
    let lookups = 0;
    const lookup = list => async () => { lookups++; return list.map(address => ({ address, family: address.includes(':') ? 6 : 4 })); };
    const named = `http://svc.test:${port}/health`;
    assert.deepStrictEqual(why(await httpc.collect({ url: named }, ctx({ lookup: lookup(['127.0.0.1', '8.8.8.8']) }))), ['collector_fail', 'http_dest_denied'], 'one address outside is enough');
    assert.deepStrictEqual(why(await httpc.collect({ url: named }, ctx({ lookup: lookup(['169.254.169.254']) }))), ['collector_fail', 'http_dest_denied']);
    assert.strictEqual(f.hits, 2);
    lookups = 0;
    assert.deepStrictEqual(why(await httpc.collect({ url: named }, ctx({ lookup: lookup(['127.0.0.1']) }))), ['ok', null]);
    assert.strictEqual(lookups, 1, 'resolved once: the address that was checked is the address that is dialled');
    assert.strictEqual(f.lastHeaders.host, `svc.test:${port}`, 'the request still names the host it was given');
    // unreachable first address, reachable second: both allowed, the second is used
    assert.deepStrictEqual(why(await httpc.collect({ url: `http://svc.test:${port}/health` }, ctx({ lookup: lookup(['127.0.0.2', '127.0.0.1']), http_allow: 'loopback' }))), ['ok', null]);
    // address forms: all judged as the address they are
    assert.deepStrictEqual(why(await httpc.collect({ url: `http://2130706433:${port}/health` }, ctx({ http_allow: '10.0.0.0/8' }))), ['collector_fail', 'http_dest_denied'], '127.0.0.1 written as a number');
    assert.deepStrictEqual(why(await httpc.collect({ url: `http://[::ffff:127.0.0.1]:${port}/health` }, ctx())), ['ok', null], 'IPv4 inside IPv6 is judged, and dialled, as IPv4');
    assert.deepStrictEqual(why(await httpc.collect({ url: `http://[::ffff:127.0.0.1]:${port}/health` }, ctx({ http_allow: 'fc00::/7' }))), ['collector_fail', 'http_dest_denied']);
    for (const u of ['http://169.254.169.254/latest/meta-data', 'http://[fe80::1]/', 'http://0.0.0.0/', 'http://[::ffff:169.254.169.254]/', 'http://224.0.0.1/']) {
      const t0 = Date.now();
      assert.deepStrictEqual(why(await httpc.collect({ url: u }, ctx({ http_allow: '0.0.0.0/0,::/0' }))), ['collector_fail', 'http_dest_denied'], u);
      assert.ok(Date.now() - t0 < 500, 'refused without trying');
      assert.ok(httpc.validate({ url: u }).some(e => /never collected/.test(e)), `${u} is refused when saved`);
    }
    assert.deepStrictEqual(httpc.validate({ url: 'http://8.8.8.8/' }), [], 'what http_allow allows is decided when collecting, not when saving');
    // a row written around the API: no credentials in the URL, no other protocol
    assert.deepStrictEqual(why(await httpc.collect({ url: `http://u:p@127.0.0.1:${port}/health` }, ctx())), ['collector_fail', 'http_request_error']);
    assert.deepStrictEqual(why(await httpc.collect({ url: `ftp://127.0.0.1:${port}/health` }, ctx())), ['collector_fail', 'http_request_error']);
    assert.deepStrictEqual(why(await httpc.collect({ url: 'http://127.0.0.1:0/health' }, ctx())), ['collector_fail', 'http_request_error'], 'port 0 is not quietly port 80');
    assert.ok(httpc.validate({ url: 'http://127.0.0.1:0/health' }).some(e => /port 0/.test(e)));
    // cancelled before it began: not even the name is looked up
    const gone = new AbortController(); gone.abort(); lookups = 0;
    assert.deepStrictEqual(why(await httpc.collect({ url: named }, ctx({ signal: gone.signal, lookup: lookup(['127.0.0.1']) }))), ['target_fail', 'http_timeout']);
    assert.strictEqual(lookups, 0);
    // every request on its own connection
    const c0 = f.connections;
    for (let i = 0; i < 3; i++) await httpc.collect({ url }, ctx());
    assert.strictEqual(f.connections - c0, 3, 'no connection is reused');
    await sleep(50);
    assert.strictEqual(await f.open(), 0, 'and none is left open');
  } finally { await f.close(); }
});

test('HTTP transport: what the collector did before still holds — encodings, limits after decoding, no-body answers, one deadline, cancel, nothing but GET and HEAD, redirects', async () => {
  const f = createFakeTarget(); const port = await f.listen();
  const url = `http://127.0.0.1:${port}/health`;
  const q = { values: { queue: 'body.queue' } };
  try {
    for (const mode of ['gzip', 'br', 'deflate', 'rawdeflate', 'oddenc']) {
      f.setMode(mode);
      assert.strictEqual(val(await httpc.collect({ url, ...q }, ctx()), 'queue'), 5, `${mode}: the body is read`);
    }
    assert.strictEqual(f.lastHeaders['accept-encoding'], 'gzip');
    assert.strictEqual(f.lastHeaders.accept, '*/*');
    assert.strictEqual(f.lastHeaders['user-agent'], 'mmp-monitor');
    // a few kB on the wire, megabytes after decoding: the limit is on what it decodes to
    f.setMode('gzipbig');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ max_bytes: 65536 }))), ['collector_fail', 'http_too_large']);
    f.setMode('big');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ max_bytes: 4096 }))), ['collector_fail', 'http_too_large']);
    // ... so a body that fits after decoding is read although its framing makes it larger on the wire
    f.setMode('gzipfit');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ max_bytes: 1024 }))), ['ok', null]);
    // a body that is not what its header says is not the target failing — and the answer does not depend on how the bytes were split
    f.setMode('badgzip');
    assert.deepStrictEqual(why(await httpc.collect({ url, ...q }, ctx())), ['collector_fail', 'http_request_error']);
    f.setMode('big500');
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ max_bytes: 4096 }))), ['target_fail', 'http_5xx'], 'the status decides first');
    // answers without a body
    f.setMode('echo');
    const head = await httpc.collect({ url, method: 'HEAD' }, ctx());
    assert.deepStrictEqual([why(head), val(head, 'status'), f.lastMethod], [['ok', null], 200, 'HEAD'], 'a HEAD answer that announces a length has no body to wait for');
    f.setMode('nocontent');
    assert.strictEqual(val(await httpc.collect({ url }, ctx()), 'status'), 204);
    assert.deepStrictEqual(why(await httpc.collect({ url, ...q }, ctx())), ['collector_fail', 'http_body_parse'], 'no body where a value was asked for: a parse failure, as before');
    // a body cut off half way is the target failing, as before
    f.setMode('truncated');
    assert.deepStrictEqual(why(await httpc.collect({ url, ...q }, ctx())), ['target_fail', 'http_conn_refused']);
    // one deadline over everything: a body that dribbles in is a timeout, not a dropped connection
    f.setMode('slowbody');
    let t0 = Date.now();
    assert.deepStrictEqual(why(await httpc.collect({ url, ...q }, ctx({ timeout_ms: 400 }))), ['target_fail', 'http_timeout']);
    assert.ok(Date.now() - t0 < 1200, `ended ${Date.now() - t0} ms after a 400 ms deadline`);
    f.setMode('hang');
    const ac = new AbortController(); t0 = Date.now();
    setTimeout(() => ac.abort(), 200);
    assert.deepStrictEqual(why(await httpc.collect({ url }, ctx({ timeout_ms: 20000, signal: ac.signal }))), ['target_fail', 'http_timeout']);
    assert.ok(Date.now() - t0 < 1000);
    await sleep(100);
    assert.strictEqual(await f.open(), 0, 'cancelled requests leave no socket behind');
    // a source saved when POST was accepted, or a row written around the API: nothing reaches the target
    f.setMode('ok');
    const before = f.hits;
    for (const method of ['POST', 'PUT', 'DELETE', 'get', 7, {}]) assert.deepStrictEqual(why(await httpc.collect({ url, method, body: '{}' }, ctx())), ['collector_fail', 'http_method_denied'], String(method));
    assert.strictEqual(f.hits, before, 'no request was sent');
    for (const method of [undefined, null, '', 'GET', 'HEAD']) assert.strictEqual(why(await httpc.collect({ url, method, body: 'x' }, ctx()))[0], 'ok', String(method));
    f.setMode('echo');
    await httpc.collect({ url, method: 'GET', body: 'x' }, ctx());
    assert.deepStrictEqual([f.lastMethod, f.lastBody, f.lastHeaders['content-length']], ['GET', '', undefined], 'a leftover body is not sent');
    // a redirect is an answer, not an instruction
    f.setMode('redirect');
    const hits = f.hits;
    assert.strictEqual(val(await httpc.collect({ url }, ctx()), 'status'), 302);
    assert.deepStrictEqual([f.hits - hits, f.lastUrl], [1, '/health'], 'the redirect target was not requested');
    // refused, unknown host, a header Node will not send
    assert.deepStrictEqual(why(await httpc.collect({ url: 'http://127.0.0.1:1/' }, ctx())), ['target_fail', 'http_conn_refused']);
    assert.deepStrictEqual(why(await httpc.collect({ url: 'http://nope.invalid/' }, ctx({ lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } }))), ['target_fail', 'http_dns']);
    assert.deepStrictEqual(why(await httpc.collect({ url, auth: { type: 'bearer', token_env: 'MMP_SRC_T' } }, ctx({ env: { MMP_SRC_T: 'line\nbreak' } }))), ['collector_fail', 'http_request_error']);
  } finally { await f.close(); }
});

test('HTTP transport: TLS is verified against the name; an environment proxy is never used', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => { res.end('{"status":"UP"}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const f = createFakeTarget(); const port = await f.listen();
  let proxied = 0;
  const proxy = net.createServer(s => { proxied++; s.destroy(); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  try {
    // a certificate nobody vouches for: refused
    assert.deepStrictEqual(why(await httpc.collect({ url: `https://localhost:${server.address().port}/` }, ctx())), ['target_fail', 'http_tls']);
    // the same certificate trusted (a process started with it as an extra CA): accepted under the name it carries —
    // and still refused under the address, and under another name that resolves to the same address
    const tlsCode = `const h = require(${JSON.stringify(path.join(__dirname, '../src/server/collectors/http'))}); const c = x => ({ env: {}, timeout_ms: 3000, max_bytes: 65536, ...x });
      const w = o => { const s = o.find(x => x.metric === '*'); return s ? s.reason_code : 'ok'; };
      (async () => { const out = [];
        out.push(w(await h.collect({ url: 'https://localhost:${server.address().port}/' }, c())));
        out.push(w(await h.collect({ url: 'https://127.0.0.1:${server.address().port}/' }, c())));
        out.push(w(await h.collect({ url: 'https://other.test:${server.address().port}/' }, c({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] }))));
        console.log(JSON.stringify(out)); })();`;
    const tlsOut = await new Promise((res, rej) => {
      const p = spawn(process.execPath, ['-e', tlsCode], { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(dir, 'c.pem') } });
      let o = ''; p.stdout.on('data', d => { o += d; }); p.on('exit', c => (c === 0 ? res(o) : rej(new Error(`exit ${c}`))));
    });
    assert.deepStrictEqual(JSON.parse(tlsOut), ['ok', 'http_tls', 'http_tls'], 'the certificate is checked against the name the URL gave, not against the address that was dialled');
    // the same collector in a process told to use a proxy: the proxy sees nothing, the target is asked directly
    const code = `require(${JSON.stringify(path.join(__dirname, '../src/server/collectors/http'))}).collect({ url: 'http://127.0.0.1:${port}/health' }, { env: {}, timeout_ms: 3000, max_bytes: 65536 }).then(o => { console.log(JSON.stringify(o.map(x => x.quality))); })`;
    const out = await new Promise((res, rej) => {
      const p = spawn(process.execPath, ['-e', code], { env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, http_proxy: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '', no_proxy: '' } });
      let o = ''; p.stdout.on('data', d => { o += d; }); p.on('exit', c => (c === 0 ? res(o) : rej(new Error(`exit ${c}`))));
    });
    assert.deepStrictEqual(JSON.parse(out), ['ok', 'ok', 'ok']);
    assert.deepStrictEqual([proxied, f.hits], [0, 1], 'not one connection to the proxy');
  } finally { await f.close(); await new Promise(r => proxy.close(r)); server.closeAllConnections(); await new Promise(r => server.close(r)); }
});

test('SQL collection is always encrypted: switching it off is refused when saved and never connects', async () => {
  let conns = 0;
  const srv = net.createServer(s => { conns++; s.destroy(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const cfg = { server: '127.0.0.1', port: srv.address().port, database: 'x', user_env: 'MMP_SRC_U', password_env: 'MMP_SRC_P', query: 'SELECT 1 AS v' };
    for (const encrypt of [false, 0, 'false', 'no']) {
      assert.ok(sqlc.validate({ ...cfg, encrypt }).some(e => /encrypt cannot be switched off/.test(e)), String(encrypt));
      assert.deepStrictEqual(why(await sqlc.collect({ ...cfg, encrypt }, ctx({ env: { MMP_SRC_U: 'u', MMP_SRC_P: 'p' }, timeout_ms: 1000 }))), ['collector_fail', 'sql_tls_required']);
    }
    assert.strictEqual(conns, 0, 'not connected');
    assert.deepStrictEqual(sqlc.validate({ ...cfg, encrypt: true, trust_cert: true }), []);
    assert.deepStrictEqual(sqlc.validate(cfg), []);
    // what the driver is told, for a configuration that is accepted (with or without the field)
    const mssql = require('mssql'); const Pool = mssql.ConnectionPool; const seen = [];
    mssql.ConnectionPool = function (c) { seen.push(c.options.encrypt); return new Pool(c); };
    try { for (const c of [cfg, { ...cfg, encrypt: true }]) await sqlc.collect(c, ctx({ env: { MMP_SRC_U: 'u', MMP_SRC_P: 'p' }, timeout_ms: 1000 })); } finally { mssql.ConnectionPool = Pool; }
    assert.deepStrictEqual(seen, [true, true]);
    assert.strictEqual(conns, 2);
  } finally { await new Promise(r => srv.close(r)); }
});

test('Storage certificate settings: a CA file is read and handed to the driver; both settings together, or an unreadable file, are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-ca-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'ca.pem'), '-days', '2', '-subj', '/CN=test-ca'], { stdio: 'ignore' });
  const ca = path.join(dir, 'ca.pem');
  const base = { MMP_DB_SERVER: 'db.plant.lan', MMP_DB_USER: 'u', MMP_DB_PASSWORD: 'p' };
  const c = dbConfig({ ...base, MMP_DB_CA_FILE: ca });
  assert.deepStrictEqual([c.options.encrypt, c.options.trustServerCertificate], [true, false]);
  assert.match(c.options.cryptoCredentialsDetails.ca, /BEGIN CERTIFICATE/);
  assert.strictEqual(dbConfig(base).options.cryptoCredentialsDetails, undefined);
  fs.writeFileSync(path.join(dir, 'bom.pem'), '﻿' + fs.readFileSync(ca, 'utf8'));
  assert.ok(dbConfig({ ...base, MMP_DB_CA_FILE: path.join(dir, 'bom.pem') }).options.cryptoCredentialsDetails.ca.startsWith('-----BEGIN'));
  fs.writeFileSync(path.join(dir, 'text.pem'), 'not a certificate');
  fs.writeFileSync(path.join(dir, 'cut.pem'), fs.readFileSync(ca, 'utf8').split('\n').filter((l, i) => i !== 3 && i !== 4).join('\n'));   // two lines of the certificate are missing
  for (const f of [path.join(dir, 'missing.pem'), path.join(dir, 'text.pem'), path.join(dir, 'cut.pem'), dir]) assert.throws(() => dbConfig({ ...base, MMP_DB_CA_FILE: f }), e => e.code === 'db_ca_file_unreadable', f);
  assert.throws(() => dbConfig({ ...base, MMP_DB_CA_FILE: ca, MMP_DB_TRUST_CERT: '1' }), e => e.code === 'db_cert_config_conflict');
  // "this machine" spelled the SQL Server way
  assert.deepStrictEqual(['.', '(local)', '(LOCAL)', 'localhost', 'db1'].map(s => dbConfig({ ...base, MMP_DB_SERVER: s }).server), ['localhost', 'localhost', 'localhost', 'localhost', 'db1']);
  // what diagnostics says about the certificate
  const st = (server, extra = {}) => dbCertState({ MMP_DB_SERVER: server, ...extra });
  assert.deepStrictEqual([st('db1', { MMP_DB_CA_FILE: ca, MMP_DB_TRUST_CERT: '1' }), st('db1', { MMP_DB_CA_FILE: path.join(dir, 'missing.pem') })], ['conflict', 'unreadable']);
  assert.ok(verdict({ config: { db_cert: 'conflict' } }).some(x => x.code === 'db_cert_config' && x.level === 'fail'));
  assert.deepStrictEqual([st('db1'), st('db1', { MMP_DB_TRUST_CERT: '1' }), st('127.0.0.1', { MMP_DB_TRUST_CERT: '1' }), st('LOCALHOST', { MMP_DB_TRUST_CERT: '1' }), st('.', { MMP_DB_TRUST_CERT: '1' }), st(undefined, { MMP_DB_TRUST_CERT: '1' }), st('db1', { MMP_DB_CA_FILE: ca })],
    ['verified', 'not_verified', 'local', 'local', 'local', 'local', 'verified']);
  // a named instance or a port after the machine name is still this machine
  assert.deepStrictEqual(['localhost\\SQLEXPRESS', '.\\SQLEXPRESS', '127.0.0.1,1433', 'db1\\X'].map(s => st(s, { MMP_DB_TRUST_CERT: '1' })), ['local', 'local', 'local', 'not_verified']);
  assert.strictEqual(dbConfig({ ...base, MMP_DB_SERVER: '.\\SQLEXPRESS' }).server, 'localhost\\SQLEXPRESS');
  const v = d => verdict(d).map(x => x.code);
  assert.ok(v({ config: { trust_cert: true, db_cert: 'not_verified' } }).includes('db_cert_not_verified'));
  assert.ok(v({ config: { trust_cert: true, db_cert: 'local' } }).includes('trust_cert'));
  assert.ok(!v({ config: { trust_cert: true, db_cert: 'local' } }).includes('db_cert_not_verified'));
  assert.ok(v({ settings: { http_allow: '' } }).includes('http_allow_empty'));
  assert.ok(!v({ settings: {} }).includes('http_allow_empty') && !v({ settings: { http_allow: 'loopback' } }).includes('http_allow_empty'));
});

test('http_allow: saved through the settings API (empty allowed, entries checked), applied by the next collection and by a source test at once; start refusals', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('http_allow');
  const app = await startApp(pool);
  const f = createFakeTarget(); const port = await f.listen();
  const children = [];
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tgt = await c.post('/api/v1/admin/targets', { name: 't' });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 's', config_json: { url: `http://127.0.0.1:${port}/health` }, interval_s: 1 });
    const sig = await c.post('/api/v1/admin/signals', { name: 'g', category_id: cats.app, target_id: tgt.id, metric: 'up', source_id: src.id });
    const last = async () => (await pool.request().query(`SELECT TOP 1 quality, reason_code FROM sample_raw WHERE signal_id = ${sig.id} ORDER BY ingest_seq DESC`)).recordset[0];
    const T = '/api/v1/admin/sources/test';
    const draft = { source_type: 'http_check', config_json: { url: `http://127.0.0.1:${port}/health` } };
    // a test before the first cycle already runs on the saved policy
    await pool.request().query("UPDATE setting SET value = '' WHERE [key] = 'http_allow'");
    assert.strictEqual((await c.post(T, draft)).samples[0].reason_code, 'http_dest_denied');
    await pool.request().query("UPDATE setting SET value = 'loopback,private' WHERE [key] = 'http_allow'");
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await last()).quality, 0);
    // saved empty (in whatever case the key is typed): nothing is allowed — the test says so at once, the cycle from its next run
    assert.deepStrictEqual(await c.put('/api/v1/admin/settings/HTTP_ALLOW', { value: '' }), { key: 'http_allow', value: '' });
    assert.strictEqual((await c.post(T, draft)).samples[0].reason_code, 'http_dest_denied');
    assert.strictEqual((await c.post(`/api/v1/admin/diagnostics/sources/${src.id}/probe`, {})).samples[0].reason_code, 'http_dest_denied');
    const hits = f.hits;
    await app.engine.runCycle({ force: true });
    assert.deepStrictEqual(Object.values(await last()), [2, 'http_dest_denied']);
    assert.strictEqual(f.hits, hits, 'nothing was sent');
    await c.put('/api/v1/admin/settings/http_allow', { value: '127.0.0.0/8, 10.0.0.0/8' });
    assert.ok((await c.post(T, draft)).samples.every(x => x.quality === 'ok'));
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await last()).quality, 0);
    for (const value of ['example.com', '10.0.0.0/40', 'loopback;private']) await assert.rejects(c.put('/api/v1/admin/settings/http_allow', { value }), e => e.status === 400, value);
    for (const key of ['cycle_s', 'display_tz']) await assert.rejects(c.put(`/api/v1/admin/settings/${key}`, { value: '' }), e => e.status === 400, `${key} cannot be empty`);
    await assert.rejects(c.put('/api/v1/admin/settings/display_tz', { value: '   ' }), e => e.status === 400);
    // a URL that can never be collected is refused when the source is saved
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'meta', config_json: { url: 'http://169.254.169.254/' } }), e => e.status === 400);
    await assert.rejects(c.post('/api/v1/admin/sources', { source_type: 'sql_scan', name: 'plain', config_json: { server: 'x', database: 'y', user_env: 'MMP_SRC_U', password_env: 'MMP_SRC_P', query: 'SELECT 1 AS v', encrypt: false } }), e => e.status === 400);

    // start: certificate settings that cannot be used are a refusal (exit 5) before any connection; another server whose
    // certificate is not checked is said, not refused
    ensureBuilt();
    const bad = spawnMmp({ ...dbEnv(), MMP_DB_NAME: 'mmp_t_http_allow', MMP_DB_CA_FILE: path.join(os.tmpdir(), 'no-such-ca.pem'), MMP_DB_TRUST_CERT: '' }); children.push(bad);
    assert.strictEqual(await bad.exited, 5);
    assert.ok(bad.events.some(e => e.event === 'db_ca_file_unreadable') && !bad.events.some(e => e.event === 'db_connect_failed'));
    const both = spawnMmp({ ...dbEnv(), MMP_DB_NAME: 'mmp_t_http_allow', MMP_DB_CA_FILE: path.join(os.tmpdir(), 'no-such-ca.pem') }); children.push(both);   // dbEnv has MMP_DB_TRUST_CERT=1
    assert.strictEqual(await both.exited, 5);
    assert.ok(both.events.some(e => e.event === 'db_cert_config_conflict'));
    const far = spawnMmp({ ...dbEnv(), MMP_DB_SERVER: 'no-such-db.invalid', MMP_DB_NAME: 'x' }); children.push(far);
    await far.wait('db_cert_not_verified', 20000);
    await far.wait('db_connect_failed', 30000);
    await far.kill();
  } finally { for (const p of children) await p.kill(); await f.close(); await app.close(); await pool.close(); }
});

test('HTTP transport: an unasked protocol switch fails at once; 205 has no body; deflate split after one byte; name lookups are bounded', async () => {
  const zlib = require('node:zlib');
  const answers = { '/101': 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n', '/205': 'HTTP/1.1 205 Reset Content\r\n\r\n' };
  const socks = new Set();
  const srv = net.createServer(s => { socks.add(s); s.on('error', () => {}); s.once('data', d => { const p = String(d).split(' ')[1]; s.write(answers[p]); }); });   // left open
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    let t0 = Date.now();
    assert.deepStrictEqual(why(await httpc.collect({ url: `${base}/101` }, ctx({ timeout_ms: 3000 }))), ['target_fail', 'http_conn_refused']);
    assert.ok(Date.now() - t0 < 1500, 'not at the deadline');
    t0 = Date.now();
    assert.deepStrictEqual(why(await httpc.collect({ url: `${base}/205` }, ctx({ timeout_ms: 3000 }))), ['ok', null]);
    assert.ok(Date.now() - t0 < 1500, 'a 205 is not waited on for a body');
  } finally { for (const s of socks) s.destroy(); await new Promise(r => srv.close(r)); }

  // a zlib-wrapped deflate body whose first chunk is one byte
  const packed = zlib.deflateSync(Buffer.from('{"status":"UP"}'));
  const out = await new Promise((res, rej) => { const i = new httpc.Inflate(); const got = []; i.on('data', c => got.push(c)); i.on('end', () => res(Buffer.concat(got).toString())); i.on('error', rej); i.write(packed.subarray(0, 1)); i.end(packed.subarray(1)); });
  assert.strictEqual(out, '{"status":"UP"}');
  const one = await new Promise((res, rej) => { const i = new httpc.Inflate(); const got = []; i.on('data', c => got.push(c)); i.on('end', () => res(Buffer.concat(got).toString())); i.on('error', rej); i.end(zlib.deflateRawSync(Buffer.from('raw'))); });
  assert.strictEqual(one, 'raw');

  // three lookups that do not come back hold the three places; a fourth caller starts none, and its deadline still holds
  const hung = []; let started = 0;
  const never = () => { started++; return new Promise(r => hung.push(r)); };
  const slow = [1, 2, 3].map(() => httpc.collect({ url: 'http://slow.test/' }, ctx({ timeout_ms: 150, lookup: never })));
  assert.deepStrictEqual((await Promise.all(slow)).map(o => why(o)[1]), ['http_timeout', 'http_timeout', 'http_timeout']);
  assert.strictEqual(started, 3);
  assert.deepStrictEqual(why(await httpc.collect({ url: 'http://slow.test/' }, ctx({ timeout_ms: 150, lookup: never })))[1], 'http_timeout');
  assert.strictEqual(started, 3, 'no fourth lookup while three are still out');
  for (const r of hung) r([]);
  await sleep(50);
  assert.strictEqual(started, 3, 'a caller that gave up starts no lookup when its turn comes');
  const f = createFakeTarget(); const port = await f.listen();
  try { assert.deepStrictEqual(why(await httpc.collect({ url: `http://svc.test:${port}/health` }, ctx({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] }))), ['ok', null], 'the places came back'); } finally { await f.close(); }
});
