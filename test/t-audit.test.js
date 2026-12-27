'use strict';
// B5c: reading the audit trail — filters, paging, export as CSV, what is never repeated out of it.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client } = require('./helpers');
const { createApi } = require('../src/server/api');
const { maskDeep, maskText, changedKeys, csvCell, secretKey, hasSecret } = require('../src/server/redact');

test('Redaction and CSV cells (unit)', () => {
  for (const k of ['password', 'Password', 'db_pwd', 'apiKey', 'api_key', 'x-api-key', 'client_secret', 'token', 'accessToken', 'credential', 'Authorization', 'authorization', 'Cookie', 'pw_hash', 'pw_mark', 'passphrase', 'private_key', 'privateKey', 'Proxy-Authorization', 'credentials', 'secrets', 'tokens', 'passwords', 'secret_key', 'access_key', 'private-key', 'pfx_passphrase', 'old_pw_hash', 'passwd', 'pw']) assert.ok(secretKey(k), k);
  for (const k of ['password_env', 'token_env', 'name', 'url', 'tokens_per_min', 'author', 'spw', 'key', 'keyboard', 'status']) assert.ok(!secretKey(k), k);
  assert.deepStrictEqual(maskDeep({ name: 'a', password: 'p', cfg: { headers: { Authorization: 'Bearer x', Accept: 'j' }, auth: { token_env: 'MMP_SRC_T', token: 't' }, list: [{ secret: 's', ok: 1 }] }, pw: null, apikey: null }),
    { name: 'a', password: '***', cfg: { headers: { Authorization: '***', Accept: 'j' }, auth: { token_env: 'MMP_SRC_T', token: '***' }, list: [{ secret: '***', ok: 1 }] }, pw: null, apikey: null });
  // a row stored with its JSON columns as text: opened, masked, closed again
  assert.deepStrictEqual(maskDeep({ config_json: '{"headers":{"Authorization":"Bearer x"},"password":"p","url":"u"}', note: '[not json', broken_json: 'bad{' }),
    { config_json: '{"headers":{"Authorization":"***"},"password":"***","url":"u"}', note: '[not json', broken_json: '(unreadable)' });
  assert.deepStrictEqual([maskText(null), maskText('{"a":1}'), maskText('not json {"password":"p"}')], [null, { a: 1 }, '(unreadable)']);
  // an address with a credential in it: before its @, or as a parameter (written in any way, in a text or as the text)
  for (const [was, is] of [
    ['https://u:p@plant.example/a', 'https://***@plant.example/a'], ['https://u:p@q@plant.example', 'https://***@plant.example'], ['https://user name:p w@plant.example/', 'https://***@plant.example/'],
    ['https://plant.example/a?x=1&token=abc&y=2#z', 'https://plant.example/a?x=1&token=***&y=2#z'], ['https://plant.example/?api%5Fkey=abc', 'https://plant.example/?api%5Fkey=***'],
    ['https://plant.example/?password=a b c&n=1', 'https://plant.example/?password=***&n=1'], ['https://plant.example/#access_token=abc', 'https://plant.example/#access_token=***'],
    ['https://plant.example/a;x=1?token=abc', 'https://plant.example/a;x=1?token=***'], ['https://plant.example/a;token=abc/b;x=1', 'https://plant.example/a;token=***;x=1'],
    ['https://plant.example/?token=a;b?c&n=1', 'https://plant.example/?token=***&n=1'], ['https://plant.example/?a=1;token=b;c', 'https://plant.example/?a=1;token=***'], ['https://plant.example/?a=1?token=b', 'https://plant.example/?a=1?token=***'],
    [`https://plant.example/?${'k'.repeat(300)}_token=abc`, `https://plant.example/?${'k'.repeat(300)}_token=***`], ['jdbc:sqlserver://db1:1433;user=u;password=a/b c;x=1', 'jdbc:sqlserver://db1:1433;user=u;password=***'],
    ['jdbc:sqlserver://db1:1433;user=u;password={a?b;c d};encrypt=true', 'jdbc:sqlserver://db1:1433;user=u;password=***'], ['see postgres://u:p@db1/x?sslmode=a&password=b c', 'see postgres://***@db1/x?sslmode=a&password=***'],
    ['https://plant.example/a jdbc:sqlserver://db1;password={a;b}c;encrypt=true', 'https://plant.example/a jdbc:sqlserver://db1;password=***'], ['https://plant.example/?password=a b https://plant.example/b?token=c d', 'https://plant.example/?password=*** https://plant.example/b?token=***'],
    ['see https://plant.example/a\u00a0b?token=abc', 'see https://plant.example/a\u00a0b?token=***'],
    ['see https://plant.example/?token=abc and mail a@b.example', 'see https://plant.example/?token=*** and mail a@b.example'],
  ]) { assert.strictEqual(maskDeep(was), is); assert.deepStrictEqual(maskDeep({ config_json: JSON.stringify({ url: was }) }), { config_json: JSON.stringify({ url: is }) }); }
  for (const s of ['https://plant.example/a?x=1&tokens_per_min=3', 'https://plant.example/~a@b', 'jdbc:sqlserver://db1:1433;user=u;encrypt=true', 'https://plant.example/a&token=literal', 'a@b.example ? token=abc', 'https://plant.example/?token=']) { assert.strictEqual(maskDeep(s), s); }
  assert.ok(!hasSecret({ title: 'https://plant.example/?token=abc' }), 'what is refused when saved goes by the names of the fields');
  const t0 = performance.now(); for (const s of ['://;', ';a=', '?token', '://a@', 'a:']) for (const head of ['', 'x ', 'https://a https://b ']) maskDeep(`${head}https://${s.repeat(200000)}`); assert.ok(performance.now() - t0 < 5000, 'long texts');
  const known = new Set(['name', 'enabled', 'config_json']);
  assert.deepStrictEqual(changedKeys({ name: 'a', enabled: true, config_json: { u: 1 }, 'site-secret-key': 1 }, { name: 'b', enabled: true, config_json: { u: 2 }, 'site-secret-key': 2 }, known), ['config_json', 'name', 'other']);
  assert.deepStrictEqual([changedKeys(null, { name: 'a' }, known), changedKeys('text', ['a'], known), changedKeys({ name: 1 }, { name: 1 }, known)], [['name'], [], []]);
  // a spreadsheet must not run a cell; quotes, commas and line ends are CSV-quoted
  assert.deepStrictEqual(['=1+1', '+1', '-1', '@x', ' =1', '\t=1', '\r=1', '\n=1', '\u0001=1', 'a=1', '1-2', 'plain', 'a,b', 'say "x"', 'two\nlines', '한글, 값', null, 5, { a: 1 }].map(csvCell),
    ["'=1+1", "'+1", "'-1", "'@x", "' =1", "'\t=1", "\"'\r=1\"", "\"'\n=1\"", "'\u0001=1", 'a=1', '1-2', 'plain', '"a,b"', '"say ""x"""', '"two\nlines"', '"한글, 값"', '', '5', '"{""a"":1}"']);
});

test('Audit: filters, half-open time range, paging without gaps, export (CSV, cut, recorded first), secrets masked, a copy without values', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('audit');
  const app = await startApp(pool, { api: { exportMax: 30 } });
  try {
    const c = await client(app.base);
    await c.post('/api/v1/admin/users', { login: 'adm2', role: 'admin', password: 'second-admin-pw-1' });
    const c2 = await client(app.base, 'adm2', 'second-admin-pw-1');
    const t1 = await c.post('/api/v1/admin/targets', { name: 'audit-t1' });
    await c2.post('/api/v1/admin/targets', { name: 'audit-t2' });
    await c.put(`/api/v1/admin/targets/${t1.id}`, { name: 'audit-t1b' });
    await c2.put('/api/v1/admin/settings/cycle_s', { value: '9' });
    // rows at known times, and rows a script might have written: a secret-looking key, text that is not JSON, a formula
    const ins = (actor, action, entity, id, before, after, at) => pool.request().input('a', sql.NVarChar(64), actor).input('ac', sql.NVarChar(32), action).input('e', sql.NVarChar(32), entity).input('id', sql.NVarChar(64), id)
      .input('b', sql.NVarChar(sql.MAX), before).input('af', sql.NVarChar(sql.MAX), after).input('at', sql.DateTime2(3), new Date(at)).query('INSERT audit_log (at_utc, actor, action, entity, entity_id, before_json, after_json) VALUES (@at, @a, @ac, @e, @id, @b, @af)');
    await ins('script', 'update', 'source', '77', '{"name":"s","config_json":{"headers":{"Authorization":"Bearer LEAK-1"},"password":"LEAK-2"}}', '{"name":"s2","config_json":{"api_key":"LEAK-3","site-internal-key":"v"}}', '2026-11-01T00:00:00.000Z');
    await ins('script', 'update', 'source', '78', 'LEAK-4 not json', null, '2026-11-01T00:00:01.000Z');
    await ins('=cmd|calc', 'login_failed', 'app_user', null, null, '{"source":"10.1.2.3"}', '2026-11-02T00:00:00.000Z');
    await ins('system', 'create', 'app_user', 'admin', null, null, '2026-11-03T00:00:00.000Z');
    const get = async q => { const r = await fetch(`${app.base}/api/v1/admin/audit${q}`, { headers: { cookie: c.cookieHeader } }); return { status: r.status, rows: r.status === 200 ? await r.json() : null, more: r.headers.get('x-has-more'), next: r.headers.get('x-next-before-id') }; };

    // --- filters, alone and together
    const all = (await get('')).rows;
    assert.ok(all.length >= 11 && all.every((r, i) => i === 0 || BigInt(r.id) < BigInt(all[i - 1].id)), 'newest first');
    const of = async q => (await get(q)).rows.map(r => `${r.actor}:${r.action}:${r.entity}:${r.entity_id}`);
    assert.deepStrictEqual(await of('?entity=target'), [`admin:update:target:${t1.id}`, `adm2:create:target:${t1.id + 1}`, `admin:create:target:${t1.id}`]);
    assert.deepStrictEqual(await of(`?entity=target&entity_id=${t1.id}`), [`admin:update:target:${t1.id}`, `admin:create:target:${t1.id}`]);
    assert.deepStrictEqual(await of('?actor=adm2&action=create'), [`adm2:create:target:${t1.id + 1}`]);
    assert.deepStrictEqual(await of('?actor=nobody-such'), []);
    assert.deepStrictEqual(await of('?action=update&entity=setting'), ['adm2:update:setting:cycle_s']);
    // [from, to): the row at `from` is in, the row at `to` is not
    assert.deepStrictEqual(await of('?from=2026-11-01T00:00:00Z&to=2026-11-02T00:00:00Z'), ['script:update:source:78', 'script:update:source:77']);
    assert.deepStrictEqual(await of('?from=2026-11-02T00:00:00.000Z&to=2026-11-03T00:00:00Z&entity=app_user'), ['=cmd|calc:login_failed:app_user:null']);
    for (const bad of ['?limit=0', '?limit=501', '?limit=x', '?before_id=0', '?before_id=abc', '?from=yesterday', '?from=2026-11-01', '?from=0000-01-01T00:00:00Z', '?from=2026-02-30T00:00:00Z', '?to=2026-11-01T00:00:00+09:00', '?from=2026-11-02T00:00:00Z&to=2026-11-01T00:00:00Z', '?nope=1', `?actor=${'a'.repeat(65)}`])
      assert.strictEqual((await get(bad)).status, 400, bad);

    // --- paging to the end while rows keep being added: every row that was there once, none twice
    const want = all.map(r => String(r.id)); const got = []; let q = '?limit=4';
    for (let i = 0; i < 20; i++) {
      const p = await get(q); got.push(...p.rows.map(r => String(r.id)));
      await c.post('/api/v1/admin/targets', { name: `while-paging-${i}` });
      if (p.more !== 'true') break;
      q = `?limit=4&before_id=${p.next}`;
    }
    assert.deepStrictEqual(got, want);

    // --- always: secret-looking values are masked, text that is not JSON is not passed on
    const src = (await get('?entity=source')).rows;
    assert.ok(!JSON.stringify(src).includes('LEAK'), 'no stored secret in the list');
    assert.deepStrictEqual(JSON.parse(src[1].after_json).config_json, { api_key: '***', 'site-internal-key': 'v' });
    assert.strictEqual(JSON.parse(src[0].before_json), '(unreadable)');

    // --- export: a recorded request (POST), CSV with a BOM, the same filters
    const exp = async body => { const r = await fetch(`${app.base}/api/v1/admin/audit/export`, { method: 'POST', headers: { cookie: c.cookieHeader, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, type: r.headers.get('content-type'), cut: r.headers.get('x-truncated'), n: r.headers.get('x-rows'), text: r.status === 200 ? Buffer.from(await r.arrayBuffer()).toString('utf8') : await r.text() }; };
    const e1 = await exp({ entity: 'source' });
    assert.deepStrictEqual([e1.status, e1.type, e1.cut, e1.n, e1.text.charCodeAt(0)], [200, 'text/csv; charset=utf-8', 'false', '2', 0xFEFF]);
    const lines = e1.text.slice(1).trimEnd().split('\r\n');
    assert.strictEqual(lines[0], 'id,at_utc,actor,action,entity,entity_id,before,after');
    assert.ok(lines.length === 3 && !e1.text.includes('LEAK') && /"\(unreadable\)"|\(unreadable\)/.test(lines[1]) && /""api_key"":""\*\*\*""/.test(lines[2]));
    // a cell a spreadsheet would run gets a quote in front
    assert.match((await exp({ action: 'login_failed' })).text, /,'=cmd\|calc,login_failed,/);
    // recorded before anything is sent, with what was asked for
    const rec = (await pool.request().query("SELECT actor, after_json FROM audit_log WHERE action = 'export' ORDER BY id")).recordset;
    assert.deepStrictEqual(rec.map(r => [r.actor, JSON.parse(r.after_json)]), [['admin', { filters: { entity: 'source' }, redact: false }], ['admin', { filters: { action: 'login_failed' }, redact: false }]]);
    // an export is of what was in the trail before its own record: that row is not in it
    const self = await exp({ action: 'export' });
    assert.deepStrictEqual([self.n, self.text.trimEnd().split('\r\n').length], ['2', 3]);
    // cut at the maximum (30 here), and said so
    for (let i = 0; i < 20; i++) await ins('filler', 'create', 'target', String(1000 + i), null, null, '2026-12-01T00:00:00.000Z');
    const big = await exp({});
    assert.deepStrictEqual([big.cut, big.n, big.text.trimEnd().split('\r\n').length], ['true', '30', 31]);
    for (const bad of [{ nope: 1 }, { from: 'x' }, { redact: 'yes' }, { limit: 5 }, []]) assert.ok([400, 415].includes((await exp(bad)).status), JSON.stringify(bad));
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export'")).recordset[0].n, 4, 'a refused export leaves no row');

    // --- a copy that leaves the site: which fields changed, people numbered, no names as identifiers, no values at all
    // (no time filter on the first one: its own record must not be its first line, naming who asked)
    const own = await exp({ redact: true, action: 'export' });
    assert.strictEqual(own.text.trimEnd().split('\r\n').length - 1, (await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export'")).recordset[0].n - 1, 'the earlier exports, not this one');
    const r = await exp({ redact: true, to: '2026-11-04T00:00:00Z' });
    const rl = r.text.slice(1).trimEnd().split('\r\n');
    assert.strictEqual(rl[0], 'id,at_utc,actor,action,entity,entity_id,changed');
    const cells = rl.slice(1).map(l => l.split(','));
    assert.deepStrictEqual(cells.map(x => x.slice(2)), [['system', 'create', 'app_user', '', ''], ['user-1', 'login_failed', 'app_user', '', 'source'], ['user-2', 'update', 'source', '78', ''], ['user-2', 'update', 'source', '77', 'config_json name']]);
    assert.ok(!/LEAK|10\.1\.2\.3|site-internal|script|calc|admin/.test(rl.slice(1).join('\n')), 'no value, no address, no login, no key a person typed');

    // a board's identifier is a name somebody chose, also when it is all digits: not in the copy (a signal's number is)
    await ins('adm2', 'update', 'board', '4471002', '{"title":"a"}', '{"title":"b"}', '2026-12-02T00:00:00.000Z');
    await ins('adm2', 'update', 'signal', '12', '{"name":"a"}', '{"name":"b"}', '2026-12-02T00:00:01.000Z');
    const ids = (await exp({ redact: true, from: '2026-12-02T00:00:00Z', to: '2026-12-02T00:00:02Z' })).text.trimEnd().split('\r\n').slice(1).map(l => l.split(',').slice(4, 6));
    assert.deepStrictEqual(ids, [['signal', '12'], ['board', '']]);

    // --- cut by size too (a trail of large rows is not held in memory whole): the rows that fit, and said so
    const small = createApi({ pool, engine: app.engine, log() {}, exportBytes: 400 }).app;
    await small.listen({ port: 0, host: '127.0.0.1' });
    try {
      const r2 = await fetch(`http://127.0.0.1:${small.server.address().port}/api/v1/admin/audit/export`, { method: 'POST', headers: { cookie: c.cookieHeader, 'content-type': 'application/json' }, body: JSON.stringify({ entity: 'target' }) });
      const body = Buffer.from(await r2.arrayBuffer()).toString('utf8').trimEnd().split('\r\n');
      assert.deepStrictEqual([r2.status, r2.headers.get('x-truncated'), Number(r2.headers.get('x-rows')) >= 1, body.length - 1], [200, 'true', true, Number(r2.headers.get('x-rows'))]);
      assert.ok(Buffer.byteLength(body.slice(1).join('\r\n')) <= 400);
    } finally { await small.close(); }

    // --- one at a time; administrators only
    const slow = pool.request.bind(pool); let hold; const gate = new Promise(res => { hold = res; });
    pool.request = () => { const rq = slow(); const run = rq.query.bind(rq); rq.query = async (text, ...a) => { if (/FROM audit_log\s+WHERE \(@b IS NULL/.test(text)) await gate; return run(text, ...a); }; return rq; };
    const first = exp({ entity: 'target' });
    await new Promise(res => setTimeout(res, 200));
    assert.strictEqual((await exp({ entity: 'target' })).status, 429);
    hold(); pool.request = slow;
    assert.strictEqual((await first).status, 200);
    await c.post('/api/v1/admin/users', { login: 'op1', role: 'operator', password: 'operator-pw-1234' });
    const op = await client(app.base, 'op1', 'operator-pw-1234');
    await assert.rejects(op.get('/api/v1/admin/audit'), e => e.status === 403);
    await assert.rejects(op.post('/api/v1/admin/audit/export', {}), e => e.status === 403);
  } finally { await app.close(); await pool.close(); }
});
