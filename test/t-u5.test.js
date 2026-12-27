'use strict';
// U5 without a browser: a signal without a source does not turn the platform Red, every reason code and every audited
// word has its Korean text, how a value is written, and the names the audit list adds.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, transitionsOf } = require('./helpers');
const { REASONS, mapReasons } = require('../src/server/reasons');

const ROOT = path.join(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
const keys = new Set([...src('web/strings.js').matchAll(/'([\w.]+)':/g)].map(m => m[1]));

test('U5: every reason code has a text on the screen', () => {
  const all = [...new Set([...REASONS, ...mapReasons()])];
  assert.ok(all.length > 40, String(all.length));
  assert.deepStrictEqual(all.filter(c => !keys.has(`reason.${c}`)), []);
  // and no text for a code that no longer exists
  assert.deepStrictEqual([...keys].filter(k => k.startsWith('reason.') && !all.includes(k.slice(7))), []);
});

test('U5: every action and entity the server writes into the audit trail has its word and is in the filters', () => {
  const dir = path.join(ROOT, 'src/server');
  const text = fs.readdirSync(dir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const actions = new Set(); const entities = new Set();
  // audit(actor, 'action', 'entity', …): what is written as a literal; a condition's literals are taken one by one
  for (const m of text.matchAll(/\baudit\(([^\n]*)/g)) {
    const a = m[1].split(', ');
    for (const w of (a[1] || '').matchAll(/'([a-z_]+)'/g)) actions.add(w[1]);
    for (const w of (a[2] || '').matchAll(/'([a-z_]+)'/g)) entities.add(w[1]);
  }
  for (const m of text.matchAll(/INSERT audit_log \(actor, action, entity[^)]*\)(?: OUTPUT [\w.]+)? VALUES \([^,]+, '([a-z_]+)', '([a-z_]+)'/g)) { actions.add(m[1]); entities.add(m[2]); }
  for (const m of text.matchAll(/\bfailed\([^\n]*'([a-z_]+)'\)/g)) actions.add(m[1]);
  // written through a variable: a default argument, and what is done to an alert (the route's name, or the run's own `action`)
  for (const m of text.matchAll(/, action = '([a-z_]+)'/g)) actions.add(m[1]);
  for (const m of text.matchAll(/\balertAction\('([a-z_]+)'/g)) actions.add(m[1]);
  for (const m of text.matchAll(/\baudit\([^\n]*?, (\w+)\.table,/g)) { const e = { MW: 'maintenance_window' }[m[1]]; if (e) entities.add(e); else assert.strictEqual(m[1], 'spec', `an entity written through ${m[1]}: name its table here`); }
  const run = text.slice(text.indexOf("alertAction('ack'"), text.indexOf("app.get('/api/v1/alerts/:id/events'"));
  for (const m of run.matchAll(/\baction: ([^,}]+)/g)) for (const w of m[1].matchAll(/'([a-z_]+)'/g)) actions.add(w[1]);
  for (const a of ['login', 'password_change_failed', 'store_outage', 'import', 'probe', 'revert', 'login_failed', 'ack', 'note']) assert.ok(actions.has(a), `the scan sees ${a}`);
  for (const e of ['app_user', 'engine', 'config', 'source_draft', 'maintenance_window', 'audit_log']) assert.ok(entities.has(e), `the scan sees ${e}`);
  assert.deepStrictEqual([...actions].filter(a => !keys.has(`audit.action.${a}`)), []);
  assert.deepStrictEqual([...entities].filter(e => !keys.has(`audit.entity.${e}`)), []);
  const screen = src('web/audit.jsx');
  const listed = name => new Set([...screen.match(new RegExp(`const ${name} = \\[([^;]*)\\];`))[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]));
  const inFilter = listed('ACTIONS');
  assert.deepStrictEqual([...actions].filter(a => !inFilter.has(a)), []);
  const tabs = new Set([...src('web/changes.mjs').match(/TABS = \{([^}]*)\}/)[1].matchAll(/(\w+):/g)].map(m => m[1]));
  assert.deepStrictEqual([...entities].filter(e => !tabs.has(e) && !listed('ENTITIES').has(e)), []);
});

test('U5: how a value is written', async () => {
  const { fmtVal, fmtNum } = await import('../src/web/format.mjs');
  const cases = [[0, '0'], [-0, '0'], [42, '42'], [-7, '-7'], [1e21, '1000000000000000000000'], [1e23, '100000000000000000000000'], [1e-101, '1e-101'], [1e-90, `0.${'0'.repeat(89)}1`], [87.123456, '87.12'], [87.5, '87.5'], [99.999, '100'], [100.001, '100'], [1.005, '1'], [-3.14159, '-3.14'],
    [0.123456, '0.123'], [0.1, '0.1'], [0.000012345, '0.0000123'], [1e-7, '0.0000001'], [0.9999, '1'], [-0.05, '-0.05'], ['12.50', '12.5'], [null, null], [undefined, null], ['', null], ['x', 'x']];
  assert.deepStrictEqual(cases.map(([v]) => fmtNum(v)), cases.map(c => c[1]));
  assert.deepStrictEqual([fmtVal(87.123, '%'), fmtVal(3, null), fmtVal(null, '%')], ['87.12 %', '3', null]);
});

test('U5: what a row of the trail is called', async () => {
  const { nameOf } = await import('../src/web/changes.mjs');
  assert.strictEqual(nameOf({ entity: 'app_user', action: 'login', entity_id: '3' }, null, null), '');
  assert.strictEqual(nameOf({ entity: 'app_user', action: 'update', entity_id: '3' }, null, { login: 'kim' }), 'kim');
  assert.strictEqual(nameOf({ entity: 'config', action: 'export', entity_id: '-' }, null, {}), '');
  assert.strictEqual(nameOf({ entity: 'engine', action: 'store_outage', entity_id: '2026-12-01T00:00:00Z' }, null, {}), '');
  assert.strictEqual(nameOf({ entity: 'rag_policy', action: 'update', entity_id: '9', entity_name: 'queue' }, {}, {}), 'queue');
  assert.strictEqual(nameOf({ entity: 'rag_policy', action: 'update', entity_id: '9' }, {}, {}), '9');
});

test('U5: the month an instant is in, in the site\'s zone', async () => {
  const { monthOf } = await import('../src/web/report.mjs');
  assert.deepStrictEqual([monthOf('2026-12-31T15:30:00Z', 'Asia/Seoul'), monthOf('2026-12-31T15:30:00Z', 'UTC')], ['2027-01', '2026-12']);
});

test('U5: a signal without a source stays unknown and nobody is told; one whose collection fails gets an alert', { skip: skipNoDb, timeout: 90e3 }, async () => {
  const pool = await freshDb('u5');
  let clock = Date.now();
  const app = await startApp(pool, { now: () => new Date(clock) });
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
    const lone = await c.post('/api/v1/admin/signals', { name: 'lone', category_id: cats.app, target_id: tg.id, metric: 'm1', unit: '%' });
    await c.post('/api/v1/admin/policies', { signal_id: lone.id, red_on: 90, gray_escalate_s: 60 });
    const self = () => stateOf(pool, app.engine.selfSignalId);
    const cyc = async ms => { clock += ms; return app.engine.runCycle({ force: true }); };
    const alerts = async () => (await pool.request().query(`SELECT severity, status, reason_code FROM alert WHERE signal_id = ${lone.id}`)).recordset.map(x => Object.values(x));
    await cyc(0); let r = await cyc(3600e3);
    assert.deepStrictEqual([(await stateOf(pool, lone.id)).state, (await stateOf(pool, lone.id)).last_reason_code], ['gray', 'not_collectable'], 'unknown, and it says why');
    assert.strictEqual(r.escalated, 0);
    assert.deepStrictEqual(await alerts(), []);
    assert.strictEqual((await c.get('/api/v1/summary')).unknown_gray.filter(x => x.id === lone.id).length, 1, 'still listed as unknown');

    // the same signal with a source that cannot be read (its secret is not set): counted from the attachment on, then said
    const s = await c.post('/api/v1/admin/sources', { source_type: 'http_check', path: 'agentless', name: 'gate', config_json: { url: 'http://127.0.0.1:9/x', auth: { type: 'bearer', token_env: 'MMP_SRC_U5_NOT_SET' } }, interval_s: 10, timeout_ms: 1000 });
    await c.put(`/api/v1/admin/signals/${lone.id}`, { source_id: s.id });
    r = await cyc(1000);
    assert.strictEqual(r.escalated, 0, 'not for the hour it had no source');
    r = await cyc(120e3);
    assert.strictEqual((await stateOf(pool, lone.id)).state, 'gray');
    assert.strictEqual(r.escalated, 1);
    assert.deepStrictEqual(await alerts(), [['unknown', 'open', 'secret_env_missing']]);
    assert.notStrictEqual((await self()).state, 'red', 'the platform itself is well');
    // a source of a type this build has no collector for: another reason, and it counts — somebody expects values
    await pool.request().query(`ALTER TABLE source NOCHECK CONSTRAINT ALL; UPDATE source SET source_type = 'from_later' WHERE id = ${s.id}`);
    r = await cyc(120e3);
    assert.deepStrictEqual([(await stateOf(pool, lone.id)).last_reason_code, r.escalated], ['source_unsupported', 1]);
    await pool.request().query(`UPDATE source SET source_type = 'http_check' WHERE id = ${s.id}`);
    // detached again: out of the count at once
    await c.put(`/api/v1/admin/signals/${lone.id}`, { source_id: null });
    r = await cyc(1000);
    assert.strictEqual(r.escalated, 0);

    // --- the names the list of the trail adds
    const pol = (await c.get('/api/v1/admin/policies')).find(p => p.signal_id === lone.id);
    await c.put(`/api/v1/admin/policies/${pol.id}`, { red_on: 80 });
    await pool.request().query(`INSERT audit_log (actor, action, entity, entity_id) VALUES ('admin', 'probe', 'source', '${s.id}'), ('admin', 'update', 'rag_policy', '1; DROP'), ('admin', 'update', 'rag_policy', '99999999999')`);
    const rows = (await c.get('/api/v1/admin/audit?limit=50'));
    const named = rows.filter(x => x.entity_name);
    assert.deepStrictEqual([...new Set(named.map(x => `${x.entity}:${x.action}:${x.entity_name}`))].sort(), ['rag_policy:create:lone', 'rag_policy:update:lone', 'source:probe:gate']);
    assert.ok(rows.some(x => x.entity === 'rag_policy' && x.entity_id === '1; DROP' && !('entity_name' in x)), 'what is not a number is not looked up');
    // (a name is masked like the rest of the row: somebody typed the whole address)
    await c.put(`/api/v1/admin/signals/${lone.id}`, { name: 'http://reader:hunter2@press.example/x' });
    const said = await c.get('/api/v1/admin/audit?limit=50');
    assert.strictEqual(said.find(x => x.entity === 'rag_policy' && x.action === 'update' && x.entity_name).entity_name, 'http://***@press.example/x');
    assert.ok(!JSON.stringify(said).includes('hunter2'));
  } finally { await app.close(); await pool.close(); }
});

test('U5: a value is shown as current only while it is', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u5val');
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
    const ids = [];
    // the fourth to the sixth are under a hold: the reason shown is the hold, what the samples say is in raw_reason_code
    const cases = [['red', 'ok', null, null], ['red', 'target_fail', 'http_5xx', null], ['red', 'ok', 'stale', null], ['gray', 'ok', 'hold', null], ['gray', 'ok', 'hold', 'stale'], ['gray', 'target_fail', 'hold', 'http_5xx'],
      // not collected since: this build has no collector for its source, or it was switched off and on again; and one just read, waiting for its N
      ['gray', 'ok', 'source_unsupported', null], ['gray', 'ok', 'switched_on', null], ['gray', 'ok', 'awaiting_samples', null]];
    const q = v => (v ? `'${v}'` : 'NULL');
    for (const [i, [state, quality, reason, raw]] of cases.entries()) {
      const s = await c.post('/api/v1/admin/signals', { name: `s${i}`, category_id: cats.app, target_id: tg.id, metric: `m${i}`, unit: '%' }); ids.push(s.id);
      const held = reason === 'hold';
      await pool.request().query(`DELETE FROM signal_state WHERE signal_id = ${s.id}; INSERT signal_state (signal_id, state, gray_kind, since_utc, last_value, last_quality, last_reason_code, last_sample_utc, raw_state, raw_since_utc, raw_reason_code, hold_kind)
        VALUES (${s.id}, '${state}', ${held ? "'hold'" : 'NULL'}, SYSUTCDATETIME(), 95.5, '${quality}', ${q(reason)}, SYSUTCDATETIME(), ${held ? "'red', SYSUTCDATETIME()" : 'NULL, NULL'}, ${q(raw)}, ${held ? "'hold'" : 'NULL'})`);
    }
    const red = (await c.get('/api/v1/summary')).red;
    assert.deepStrictEqual(ids.slice(0, 3).map(id => { const r = red.find(x => x.id === id); return [r.value, r.unit, r.reason_code]; }), [[95.5, '%', null], [null, '%', 'http_5xx'], [null, '%', 'stale']]);
    const of = (rows, k) => ids.map(id => rows.find(x => x.id === id)[k]);
    const rows = await c.get('/api/v1/signals');
    assert.deepStrictEqual(of(rows, 'value_current'), [true, false, false, true, false, false, false, false, true], 'a hold does not make an old value a current one');
    assert.deepStrictEqual(of(rows, 'last_value'), Array(9).fill(95.5), 'people see the last good value, named so');
    // read before the unit was changed: neither value nor state of the signal as it is now, for anybody (the engine has not run since)
    await pool.request().query(`UPDATE signal_state SET eval_key = CONCAT(signal_id, ':${tg.id}:m0#v1') WHERE signal_id = ${ids[0]}`);
    const first = async () => { const r = (await c.get('/api/v1/signals')).find(x => x.id === ids[0]); return [r.last_value, r.value_current]; };
    assert.deepStrictEqual(await first(), [95.5, true]);
    await pool.request().query(`UPDATE signal SET unit = 's', config_version = 2 WHERE id = ${ids[0]}`);
    assert.deepStrictEqual(await first(), [null, false]);
    const sum = await c.get('/api/v1/summary');
    assert.deepStrictEqual([sum.red.some(x => x.id === ids[0]), sum.unknown_gray.filter(x => x.id === ids[0]).map(x => x.reason_code)], [false, ['key_changed']]);
    await pool.request().query(`UPDATE signal_state SET eval_key = CONCAT(signal_id, ':${tg.id}:m0#v2') WHERE signal_id = ${ids[0]}`);
    assert.deepStrictEqual(await first(), [95.5, true]);
    // a wall shows the current ones only: the others do not leave the server
    const PW = 'wall-password-1234';
    await c.post('/api/v1/admin/boards', { uid: 'w-table', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'a', kind: 'signal_table' }] } });
    await c.post('/api/v1/admin/users', { login: 'wall1', role: 'wall', password: PW, wall_board_uid: 'w-table' });
    assert.deepStrictEqual(of(await (await client(app.base, 'wall1', PW)).get('/api/v1/signals'), 'last_value'), [95.5, null, null, 95.5, null, null, null, null, 95.5]);
    await c.post('/api/v1/admin/boards', { uid: 'w-red', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'a', kind: 'red_list' }] } });
    await c.post('/api/v1/admin/users', { login: 'wall2', role: 'wall', password: PW, wall_board_uid: 'w-red' });
    const w = (await (await client(app.base, 'wall2', PW)).get('/api/v1/summary')).red;
    assert.deepStrictEqual(ids.slice(0, 2).map(id => { const r = w.find(x => x.id === id); return [r.value, r.unit]; }), [[95.5, 's'], [null, undefined]], 'a unit only with its value');
  } finally { await app.close(); await pool.close(); }
});

test('U5: the log memory: a closed hour is an event, rolled rows are not; events are read before the database is', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const { createMaintenance } = require('../src/server/retention');
  const { collect } = require('../src/server/diagnostics');
  const pool = await freshDb('u5ev');
  try {
    const events = []; const t0 = Date.now(); let clock = t0;
    const tick = createMaintenance({ pool, log: e => events.push(e), now: () => new Date(clock) });
    const settings = Object.fromEntries((await pool.request().query('SELECT [key], value FROM setting')).recordset.map(r => [r.key, r.value]));
    const rollups = () => events.filter(e => e.event === 'rollup');
    await tick(settings);
    const first = rollups().length;
    await pool.request().query(`INSERT target (name) VALUES ('press-1'); INSERT signal (name, category_id, target_id, metric) SELECT TOP (1) 's', c.id, t.id, 'm' FROM signal_category c CROSS JOIN target t WHERE t.name = 'press-1' AND c.code = 'app';
      INSERT bucket_state (signal_id, hour_utc, config_version, dirty, is_final, max_seq, applied_seq) SELECT TOP (1) id, DATEADD(hour, DATEDIFF(hour, 0, SYSUTCDATETIME()), 0), 1, 1, 0, 1, 0 FROM signal`);
    clock += 120e3; await tick(settings);
    assert.ok(tick.last.finalize.rows > 0, 'a row was rolled');
    assert.deepStrictEqual(rollups().slice(first).filter(e => !e.hours), [], 'and is no event');   // (an hour that closes just now, by the database\'s clock, is one)
    // an hour an earlier run left unfinished: finishing it is one
    await pool.request().query("DELETE FROM setting WHERE [key] = 'finalize_pending_utc'; INSERT setting ([key], value) VALUES ('finalize_pending_utc', CONVERT(nvarchar(40), DATEADD(hour, DATEDIFF(hour, 0, SYSUTCDATETIME()) - 30, 0), 126) + 'Z')");
    const before = rollups().length; clock += 120e3; await tick(settings);
    assert.strictEqual(rollups().length, before + 1);
  } finally { await pool.close(); }
  const log = () => {}; log.recent = () => [{ at: '2026-12-01T00:00:00.000Z', event: 'store_failed' }];
  const d = await collect({ pool, log });   // the pool is closed: no database
  assert.ok(d.db.error);
  assert.deepStrictEqual(d.events.map(e => e.event), ['store_failed']);
});

test('U5: a test collection whose browser left while the request was still being checked does not start', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u5gone');
  // the check of the draft waits here until the browser is gone
  let reached; const atCheck = new Promise(r => { reached = r; }); let go; const wait = new Promise(r => { go = r; });
  const slow = new Proxy(pool, { get(o, k) {
    if (k !== 'request') { const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; }
    return () => { const r = o.request(); const q = r.query.bind(r); r.query = async s => { if (/FROM failure_class_map/.test(String(s))) { reached(); await wait; } return q(s); }; return r; };
  } });
  let hits = 0; const target = require('node:http').createServer(() => { hits++; }); await new Promise(r => target.listen(0, '127.0.0.1', r));
  const app = await startApp(pool, { api: { pool: slow } });
  try {
    const c = await client(app.base);
    const ctl = new AbortController();
    const sent = fetch(`${app.base}/api/v1/admin/sources/test`, { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', cookie: c.cookieHeader },
      body: JSON.stringify({ source_type: 'http_check', config_json: { url: `http://127.0.0.1:${target.address().port}/` }, timeout_ms: 20000 }) }).then(r => r.status, e => e.name);
    await atCheck; ctl.abort(); assert.strictEqual(await sent, 'AbortError');
    await new Promise(r => setTimeout(r, 300)); go();
    await new Promise(r => setTimeout(r, 1000));
    assert.deepStrictEqual([app.engine.probingCount, hits], [0, 0]);
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'source_draft'")).recordset[0].n, 0, 'nothing was collected, and the trail does not say so');
  } finally { go(); target.closeAllConnections(); target.close(); await app.close(); await pool.close(); }
});
