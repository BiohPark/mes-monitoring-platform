'use strict';
// I1: configuration bundles — shape and placeholders (pure), preview / apply / export through the API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { skipNoDb, freshDb, startApp, client, sql } = require('./helpers');
const { prepare, scrub } = require('../src/server/bundle');

const demo = () => JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/demo.mmp.json'), 'utf8'));
const demoValues = () => JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/demo.values.json'), 'utf8'));
const codes = r => r.errors.map(e => `${e.path}:${e.code}`);

test('I1 prepare: shape, placeholders, values (no database)', () => {
  const ok = prepare(demo(), demoValues(), { schemaVersion: 4 });
  assert.deepStrictEqual(ok.errors, []);
  // a placeholder takes the typed value; a preset is written out
  const mem = ok.resolved.sources.find(s => s.name === 'demo-db-os-memory').config_json;
  assert.strictEqual(mem.port, 14330, 'a number stays a number');
  assert.strictEqual(mem.server, '127.0.0.1');
  assert.ok(/^SELECT /.test(mem.query) && mem.values.mem_used_pct && !('preset' in mem));
  assert.match(ok.digest, /^[0-9a-f]{64}$/);
  assert.strictEqual(prepare(demo(), demoValues()).digest, ok.digest, 'the same input, the same digest');
  assert.notStrictEqual(prepare(demo(), { ...demoValues(), DB_PORT: 1433 }).digest, ok.digest, 'other values, another digest');

  const bad = (edit, values = demoValues()) => { const b = demo(); edit(b); return codes(prepare(b, values, { schemaVersion: 4 })); };
  assert.deepStrictEqual(bad(b => { b.mmp_bundle = 2; }), ['mmp_bundle:bundle_version']);
  assert.deepStrictEqual(bad(b => { b.users = []; }), ['users:unknown_key']);
  assert.deepStrictEqual(bad(b => { b.requires_schema = 5; }), ['requires_schema:bundle_needs_newer_release']);
  assert.deepStrictEqual(bad(b => { b.targets[0].address = 'x'; }), ['targets[0].address:unknown_field']);
  assert.deepStrictEqual(bad(b => { b.signals[0].policy.colour = 'red'; }), ['signals[0].policy.colour:unknown_field']);
  // placeholders: only whole values, only at names and addresses — never in a query, a body, a variable name, a key
  assert.deepStrictEqual(bad(b => { b.sources[0].config_json.url = 'http://${HOST}/health'; }), ['sources[0].config_json.url:placeholder_inside_text', '(values).FAKE_HEALTH_URL:value_not_used']);
  assert.deepStrictEqual(bad(b => { b.sources[1].config_json.query = '${DB_HOST}'; delete b.sources[1].config_json.preset; }), ['sources[1].config_json.query:placeholder_not_allowed_here']);
  assert.deepStrictEqual(bad(b => { b.sources[1].config_json.user_env = '${DB_HOST}'; }), ['sources[1].config_json.user_env:placeholder_not_allowed_here']);
  assert.deepStrictEqual(bad(b => { b.sources[0].config_json['${DB_HOST}'] = 1; }), ['sources[0].config_json.${DB_HOST}:placeholder_in_key']);
  assert.deepStrictEqual(bad(b => { b.signals[0].metric = '${DB_HOST}'; }), ['signals[0].metric:placeholder_not_allowed_here']);
  assert.deepStrictEqual(bad(() => {}, { FAKE_HEALTH_URL: 'http://127.0.0.1:1/h', DB_HOST: 'h' }), ['sources[1].config_json.port:placeholder_without_value', 'sources[2].config_json.port:placeholder_without_value']);
  assert.deepStrictEqual(bad(() => {}, { ...demoValues(), EXTRA: 'x' }), ['(values).EXTRA:value_not_used']);
  assert.deepStrictEqual(bad(() => {}, { ...demoValues(), READER_PASSWORD: 'hunter2hunter2' }), ['(values).READER_PASSWORD:value_looks_like_secret']);
  assert.deepStrictEqual(bad(() => {}, { ...demoValues(), DB_HOST: { a: 1 } })[0], '(values).DB_HOST:value_type');
  for (const k of ['DB_PASSWORD_1', 'API_TOKEN_PROD', 'READER_SECRET_A', 'DB_PASSWORD_ENV', 'X_API_KEY', 'PW']) assert.deepStrictEqual(bad(() => {}, { ...demoValues(), [k]: 'x' }), [`(values).${k}:value_looks_like_secret`], k);
  for (const k of ['DB_HOST_2', 'KEYSTONE_URL', 'PASSAGE', 'TOKENIZER_HOST']) assert.deepStrictEqual(bad(() => {}, { ...demoValues(), [k]: 'x' }), [`(values).${k}:value_not_used`], k);
  assert.deepStrictEqual(bad(b => { b.sources[1].config_json.preset = 'nope'; }), ['sources[1].config_json.preset:unknown_preset']);
  assert.deepStrictEqual(bad(b => { b.sources[1].config_json.query = 'SELECT 1'; }), ['sources[1].config_json.preset:preset_with_query']);
  // the trial kit's bundle (examples/trial.mmp.json) with values as the kit generates them
  const trial = prepare(JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/trial.mmp.json'), 'utf8')), { SQL_HOST: '127.0.0.1', SQL_PORT: 1433, HEALTH_URL: 'http://127.0.0.1:8480/api/v1/health' }, { schemaVersion: 4 });
  assert.deepStrictEqual(trial.errors, []);
  // no error carries a value of the values file
  const all = JSON.stringify(prepare({ ...demo(), targets: [{ name: 'x${DB_HOST}' }] }, { ...demoValues(), DB_HOST: 'plant-db-canary-01' }).errors);
  assert.ok(!all.includes('plant-db-canary-01'));
  assert.strictEqual(scrub('url: http://plant-db-canary-01:8080/x is not allowed', { H: 'plant-db-canary-01' }), 'url: http://${H}:8080/x is not allowed');
});

test('I1 preview, apply, update, export', { skip: skipNoDb, timeout: 240000 }, async () => {
  const pool = await freshDb('i1');
  const { app, base, engine } = await startApp(pool);
  const count = async t => (await pool.request().query(`SELECT COUNT(*) AS n FROM ${t}`)).recordset[0].n;
  const snap = async () => ({ target: await count('target'), source: await count('source'), signal: await count('signal'), policy: await count('rag_policy'), audit: await count('audit_log'), board: await count('board') });
  try {
    const c = await client(base);
    const post = (p, b) => c.post(p, b).then(r => ({ status: 200, body: r }), e => ({ status: e.status, body: e.body }));
    const canary = 'canary-host-7f3a.plant.example';
    const values = { ...demoValues(), DB_HOST: canary };
    const body = { bundle: demo(), values };

    // 1. preview: the plan, nothing written (not a row, not an audit line)
    const before = await snap();
    const p1 = await post('/api/v1/admin/config/preview', body);
    assert.strictEqual(p1.status, 200, JSON.stringify(p1.body));
    assert.strictEqual(p1.body.applied, false); assert.strictEqual(p1.body.ok, true);
    assert.deepStrictEqual(p1.body.counts, { create: 18, update: 0, same: 0, skip_differs: 0, error: 0 });   // 1 group + 1 target + 1 link + 3 sources + 6 signals + 5 policies + 1 board
    assert.deepStrictEqual(await snap(), before, 'a preview leaves the database as it was');
    assert.match(p1.body.fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(p1.body).includes(canary), 'the plan names entities, not values');

    // 2. apply needs the fingerprint of a preview; another one is refused and nothing is written
    assert.strictEqual((await post('/api/v1/admin/config/apply', body)).status, 400);
    const wrong = await post('/api/v1/admin/config/apply', { ...body, plan: '0'.repeat(64) });
    assert.strictEqual(wrong.status, 409); assert.strictEqual(wrong.body.error, 'plan_changed');
    assert.deepStrictEqual(await snap(), before);

    // 3. apply: everything in one transaction, each row audited as the forms audit it, one row for the import
    const a1 = await post('/api/v1/admin/config/apply', { ...body, plan: p1.body.fingerprint });
    assert.strictEqual(a1.status, 200, JSON.stringify(a1.body)); assert.strictEqual(a1.body.applied, true);
    const after = await snap();
    assert.deepStrictEqual([after.target - before.target, after.source - before.source, after.signal - before.signal, after.policy - before.policy, after.board - before.board], [1, 3, 6, 5, 1]);
    const imp = (await pool.request().query("SELECT entity_id, after_json FROM audit_log WHERE action = 'import'")).recordset;
    assert.strictEqual(imp.length, 1); assert.strictEqual(imp[0].entity_id, 'demo');
    assert.ok(!imp[0].after_json.includes(canary), 'the import row has the digest and the counts, not the values');
    const src = (await pool.request().query("SELECT config_json, secret_env_names FROM source WHERE name = 'demo-db-health'")).recordset[0];
    assert.strictEqual(JSON.parse(src.config_json).server, canary);
    assert.strictEqual(JSON.parse(src.config_json).port, 14330);
    assert.match(src.secret_env_names, /MMP_SRC_READER_USER/, 'the forms\' own check ran (it derives the variable names)');
    const sig = (await pool.request().query("SELECT s.name, s.unit, g.name AS grp, p.red_on, p.enter_n FROM signal s LEFT JOIN service_group g ON g.id = s.service_group_id LEFT JOIN rag_policy p ON p.signal_id = s.id WHERE s.metric = 'up'")).recordset[0];
    assert.deepStrictEqual([sig.name, sig.grp, sig.red_on, sig.enter_n], ['Web health', 'Demo service', 0, 3]);

    // 4. again: all the same — no row rewritten, no version moved, no audit line (preview and apply)
    const ver = async () => (await pool.request().query('SELECT (SELECT SUM(config_version) FROM signal) AS cv, (SELECT SUM(version) FROM rag_policy) AS pv, (SELECT SUM(version) FROM board) AS bv, (SELECT MAX(updated_utc) FROM source) AS su')).recordset[0];
    const v0 = await ver(); const s0 = await snap();
    const p2 = await post('/api/v1/admin/config/preview', body);
    assert.deepStrictEqual(p2.body.counts, { create: 0, update: 0, same: 18, skip_differs: 0, error: 0 });
    assert.deepStrictEqual(p2.body.impact, { resets_signals: 0, switches_off_signals: 0, closes_alerts: 0 });
    const a2 = await post('/api/v1/admin/config/apply', { ...body, plan: p2.body.fingerprint });
    assert.strictEqual(a2.status, 200);
    assert.deepStrictEqual(await ver(), v0);
    assert.strictEqual((await snap()).audit, s0.audit + 1, 'only the import row itself');

    // 5. the site changed something (a threshold; a signal switched off); the bundle changed a source's address.
    //    create_only (the default) leaves existing rows that differ alone and says so
    await pool.request().query("UPDATE rag_policy SET red_on = 5 WHERE signal_id = (SELECT id FROM signal WHERE metric = 'dbs_not_online'); UPDATE signal SET enabled = 0 WHERE metric = 'queue'");
    const moved = { bundle: demo(), values: { ...values, DB_HOST: 'other-' + canary } };
    const p3 = await post('/api/v1/admin/config/preview', moved);
    assert.deepStrictEqual(p3.body.counts, { create: 0, update: 0, same: 15, skip_differs: 3, error: 0 });
    const diff = Object.fromEntries(p3.body.plan.filter(x => x.action === 'skip_differs').map(x => [`${x.kind} ${x.key}`, x.fields]));
    assert.deepStrictEqual(diff, { 'sources demo-db-os-memory': ['config_json'], 'sources demo-db-health': ['config_json'], 'policies demo-app/db/dbs_not_online': ['red_on'] });
    assert.ok(p3.body.plan.filter(x => x.key === 'demo-app/app/queue').every(x => x.action === 'same'), 'enabled is not named in the bundle: the site\'s switch is not a difference');
    const a3 = await post('/api/v1/admin/config/apply', { ...moved, plan: p3.body.fingerprint });
    assert.strictEqual(a3.status, 200);
    assert.strictEqual(JSON.parse((await pool.request().query("SELECT config_json FROM source WHERE name = 'demo-db-health'")).recordset[0].config_json).server, canary, 'create_only did not touch it');

    // 6. update is asked for explicitly; the preview says what it does to the running site
    const p4 = await post('/api/v1/admin/config/preview', { ...moved, mode: 'update' });
    assert.deepStrictEqual(p4.body.counts, { create: 0, update: 3, same: 15, skip_differs: 0, error: 0 });
    assert.strictEqual(p4.body.impact.resets_signals, 2, 'the two signals fed by the two re-addressed sources');
    //    the plan is bound to the rows it read: one of them saved again in between (same content, a later change time)
    //    and the apply is refused
    await pool.request().query("UPDATE source SET updated_utc = DATEADD(second, 5, updated_utc) WHERE name = 'demo-db-health'");
    const stale = await post('/api/v1/admin/config/apply', { ...moved, mode: 'update', plan: p4.body.fingerprint });
    assert.strictEqual(stale.status, 409);
    const p5 = await post('/api/v1/admin/config/preview', { ...moved, mode: 'update' });
    const cv0 = (await pool.request().query("SELECT config_version FROM signal WHERE metric = 'dbs_not_online'")).recordset[0].config_version;
    const a5 = await post('/api/v1/admin/config/apply', { ...moved, mode: 'update', plan: p5.body.fingerprint });
    assert.strictEqual(a5.status, 200, JSON.stringify(a5.body));
    assert.strictEqual(JSON.parse((await pool.request().query("SELECT config_json FROM source WHERE name = 'demo-db-health'")).recordset[0].config_json).server, 'other-' + canary);
    assert.strictEqual((await pool.request().query("SELECT config_version FROM signal WHERE metric = 'dbs_not_online'")).recordset[0].config_version, cv0 + 1, 'the source\'s signals mean something new');
    assert.strictEqual((await pool.request().query("SELECT red_on FROM rag_policy WHERE signal_id = (SELECT id FROM signal WHERE metric = 'dbs_not_online')")).recordset[0].red_on, 1);
    assert.strictEqual((await pool.request().query("SELECT enabled FROM signal WHERE metric = 'queue'")).recordset[0].enabled, false, 'still switched off by the site');

    // 7. errors: the forms' checks, one answer with a path; nothing of a failed apply is kept (a late failure rolls back)
    const broken = demo();
    broken.targets.push({ name: 'new-target' });
    broken.sources.push({ name: 'writes', source_type: 'sql_scan', config_json: { server: '${DB_HOST}', database: 'x', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', query: 'DELETE FROM t' } });
    broken.sources.push({ name: 'bad-env', source_type: 'sql_scan', config_json: { server: '${DB_HOST}', database: 'x', user_env: 'MMP_DB_USER', password_env: 'MMP_DB_PASSWORD', query: 'SELECT 1 AS a', values: { a: 'a' } } });
    broken.sources.push({ name: 'secret-inline', source_type: 'http_check', config_json: { url: 'http://127.0.0.1:1/', auth: { type: 'bearer', token: 'abcdefghijklmnop' } } });
    broken.signals.push({ name: 'orphan', category: 'os', target: 'no-such-target', source: null, metric: 'x' });
    broken.signals.push({ name: 'mine', category: 'platform', target: 'demo-app', source: null, metric: 'self' });
    broken.signals.push({ name: 'twice', category: 'db', target: 'demo-app', source: null, metric: 'dbs_not_online' });
    broken.boards.push({ uid: 'demo-rot', kind: 'rotation', title: 'r', definition: { boards: ['no-such-board'], interval_s: 30 } });
    const s7 = await snap();
    const p6 = await post('/api/v1/admin/config/preview', { bundle: broken, values: moved.values, mode: 'update' });
    assert.strictEqual(p6.body.ok, false);
    const errs = Object.fromEntries(p6.body.plan.filter(x => x.action === 'error').map(x => [x.key, [...new Set(x.errors.map(e => e.code))].join(',')]));
    assert.deepStrictEqual(Object.keys(errs).sort(), ['bad-env', 'demo-app/db/dbs_not_online', 'demo-app/platform/self', 'demo-rot', 'no-such-target/os/x', 'secret-inline', 'writes'].sort());
    assert.strictEqual(errs['no-such-target/os/x'], 'unresolved_reference'); assert.strictEqual(errs['demo-app/platform/self'], 'reserved'); assert.strictEqual(errs['demo-app/db/dbs_not_online'], 'duplicate_in_bundle');
    assert.ok(!JSON.stringify(p6.body).includes(canary), 'messages are scrubbed of the values');
    const a6 = await post('/api/v1/admin/config/apply', { bundle: broken, values: moved.values, mode: 'update', plan: p6.body.fingerprint });
    assert.strictEqual(a6.status, 422);
    assert.deepStrictEqual(await snap(), s7, 'new-target was not created: an import with an error writes nothing');
    //    shape errors never reach the database
    const shape = await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, users: [] }, values: {} });
    assert.strictEqual(shape.status, 422); assert.deepStrictEqual(shape.body.errors.map(e => e.code), ['unknown_key']);

    // 8. export: natural keys, no ids, the platform's own rows and untouched presets left out, said to be site-local, audited
    const ex = await c.post('/api/v1/admin/config/export', {});
    assert.match(ex.site_local, /never commit/);
    assert.ok(!ex.targets.some(t => t.name === 'platform') && !ex.signals.some(s => s.category === 'platform'));
    assert.ok(!ex.boards.some(b => b.uid === 't1-summary'), 'an untouched preset board is not exported');
    assert.ok(!/"(id|target_id|source_id|category_id|signal_id)":/.test(JSON.stringify(ex)));
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export' AND entity = 'config'")).recordset[0].n, 1);
    //    round trip into another, empty database: everything is created, and importing it again changes nothing
    const pool2 = await freshDb('i1b');
    const two = await startApp(pool2);
    try {
      const c2 = await client(two.base);
      const { site_local, ...clean } = ex;
      const pv = await c2.post('/api/v1/admin/config/preview', { bundle: clean, values: {} });
      assert.strictEqual(pv.ok, true, JSON.stringify(pv.plan.filter(x => x.action === 'error')));
      assert.strictEqual(pv.counts.create, ex.service_groups.length + ex.targets.length + ex.service_targets.length + ex.sources.length + ex.signals.length + ex.signals.filter(x => x.policy).length + ex.boards.length);
      await c2.post('/api/v1/admin/config/apply', { bundle: clean, values: {}, plan: pv.fingerprint });
      const ex2 = await c2.post('/api/v1/admin/config/export', {});
      assert.deepStrictEqual(ex2, ex, 'the same configuration, whatever the ids');
      const pv2 = await c2.post('/api/v1/admin/config/preview', { bundle: clean, values: {} });
      assert.strictEqual(pv2.counts.same, pv.counts.create);
      // with site_local left in (an export imported as it is) it is accepted too
      assert.strictEqual((await c2.post('/api/v1/admin/config/preview', { bundle: ex, values: {} })).ok, true);
    } finally { await two.engine.stop(); await two.app.close(); await pool2.close(); }

    // 8b. what the reviews found
    {
      // a name that comes from the values file is shown as the bundle writes it: the plan never carries the value
      const named = { mmp_bundle: 1, name: 'named', targets: [{ name: '${T1}' }], signals: [{ name: 'S', category: 'os', target: '${T1}', source: null, metric: 'm1' }] };
      const nv = { T1: 'canary-target-9d1e' };
      const np = await post('/api/v1/admin/config/preview', { bundle: named, values: nv });
      assert.deepStrictEqual(np.body.plan.map(x => [x.path, x.key, x.action]), [['targets[0]', '${T1}', 'create'], ['signals[0]', '${T1}/os/m1', 'create']]);
      assert.ok(!JSON.stringify(np.body).includes(nv.T1));
      await post('/api/v1/admin/config/apply', { bundle: named, values: nv, plan: np.body.fingerprint });
      // the metric's letter case finds the stored signal (the database's comparison) and never rewrites its identity
      const cased = { mmp_bundle: 1, signals: [{ name: 'S renamed', category: 'os', target: nv.T1.toUpperCase() + '  ', source: null, metric: 'M1' }] };
      const cp = await post('/api/v1/admin/config/preview', { bundle: cased, values: {}, mode: 'update' });
      const ci = (await pool.request().query('SELECT CAST(DATABASEPROPERTYEX(DB_NAME(), \'Collation\') AS nvarchar(128)) AS c')).recordset[0].c;
      if (/_CI_/.test(ci)) {
        assert.deepStrictEqual(cp.body.plan.map(x => [x.action, x.fields]), [['update', ['name']]]);
        await post('/api/v1/admin/config/apply', { bundle: cased, values: {}, mode: 'update', plan: cp.body.fingerprint });
        assert.deepStrictEqual((await pool.request().query("SELECT metric, name FROM signal WHERE name = 'S renamed'")).recordset, [{ metric: 'm1', name: 'S renamed' }]);
        // two spellings of one target in a bundle are one row: a duplicate
        const dup = await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, targets: [{ name: nv.T1, kind: 'a' }, { name: nv.T1.toUpperCase(), kind: 'b' }] }, values: {} });
        assert.deepStrictEqual(dup.body.plan.map(x => x.action), ['skip_differs', 'error']);
        assert.strictEqual((await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, targets: [{ name: 'PLATFORM ' }] }, values: {} })).body.plan[0].errors[0].code, 'reserved');
      }
      // the same source configuration with its keys in another order is the same: no signal starts again
      const re = demo(); const cfg = re.sources[0].config_json; re.sources[0].config_json = Object.fromEntries(Object.entries(cfg).reverse()); re.sources[0].interval_s = 11;
      const cvSum = async () => (await pool.request().query('SELECT SUM(config_version) AS v FROM signal')).recordset[0].v;
      const cv1 = await cvSum();
      const rp = await post('/api/v1/admin/config/preview', { bundle: re, values: moved.values, mode: 'update' });
      assert.deepStrictEqual(rp.body.plan.filter(x => x.action === 'update').map(x => [x.key, x.fields]), [['demo-web-health', ['interval_s']]]);
      assert.strictEqual(rp.body.impact.resets_signals, 0);
      assert.strictEqual((await post('/api/v1/admin/config/apply', { bundle: re, values: moved.values, mode: 'update', plan: rp.body.fingerprint })).status, 200);
      assert.strictEqual(await cvSum(), cv1, 'an interval change is not a change of meaning');
      // a signal that exists and differs is skipped, and a policy it did not have is its own line: created, and said so
      const np2 = { mmp_bundle: 1, signals: [{ name: 'another name', category: 'os', target: 'demo-app', source: null, metric: 'cpu_used_pct', policy: { direction: 'high', red_on: 90 } }] };
      const pp = await post('/api/v1/admin/config/preview', { bundle: np2, values: {} });
      assert.deepStrictEqual(pp.body.plan.map(x => [x.kind, x.action]), [['signals', 'skip_differs'], ['policies', 'create']]);
      // a type the form would not take is said before anything is compared
      const ty = await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, targets: [{ name: 'demo-app', enabled: 'false', kind: null }], signals: [{ name: 'x', category: 'os', target: 'demo-app', source: null, metric: 'cpu_used_pct', policy: { red_on: '90' } }] }, values: {} });
      assert.deepStrictEqual(ty.body.errors.map(e => `${e.path}:${e.code}`), ['targets[0].enabled:wrong_type', 'targets[0].kind:wrong_type', 'signals[0].policy.red_on:wrong_type']);
      // switching a source off stops its signals: counted, with their open alerts
      const sid = (await pool.request().query("SELECT id FROM signal WHERE metric = 'up'")).recordset[0].id;
      await pool.request().input('s', sql.Int, sid).query("INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES ('i1-k', @s, 'open', SYSUTCDATETIME())");
      const offB = demo(); offB.sources[0].enabled = false; offB.sources[0].interval_s = 11;
      const op = await post('/api/v1/admin/config/preview', { bundle: offB, values: moved.values, mode: 'update' });
      assert.deepStrictEqual(op.body.impact, { resets_signals: 0, switches_off_signals: 2, closes_alerts: 1 });   // (its third signal was already off)
      // the count is part of the plan: another alert in between, and the apply is refused
      await pool.request().input('s', sql.Int, (await pool.request().query("SELECT id FROM signal WHERE metric = 'response_ms'")).recordset[0].id).query("INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES ('i1-k2', @s, 'open', SYSUTCDATETIME())");
      assert.strictEqual((await post('/api/v1/admin/config/apply', { bundle: offB, values: moved.values, mode: 'update', plan: op.body.fingerprint })).status, 409);
      // a form save of a row the plan refers to (the signal's target) between preview and apply: refused
      const tp = await post('/api/v1/admin/config/preview', { bundle: np2, values: {} });
      await pool.request().query("UPDATE target SET updated_utc = DATEADD(second, 7, updated_utc) WHERE name = 'demo-app'");
      assert.strictEqual((await post('/api/v1/admin/config/apply', { bundle: np2, values: {}, plan: tp.body.fingerprint })).status, 409);
      // a credential in a URL's query is refused by the shared check (forms and import alike); "${" in a query is text
      const q1 = await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, sources: [{ name: 'q', source_type: 'http_check', config_json: { url: 'http://127.0.0.1:1/h?api_key=abcdef' } }] }, values: {} });
      assert.match(q1.body.plan[0].errors[0].detail, /credential in its query/);
      const lit = await post('/api/v1/admin/config/preview', { bundle: { mmp_bundle: 1, sources: [{ name: 'lit', source_type: 'sql_scan', config_json: { server: '127.0.0.1', database: 'x', user_env: 'MMP_SRC_READER_USER', password_env: 'MMP_SRC_READER_PASSWORD', query: "SELECT COUNT(*) AS n FROM t WHERE q = '${literal}'", values: { n: 'n' } } }] }, values: {} });
      assert.deepStrictEqual(lit.body.plan.map(x => x.action), ['create']);
      assert.deepStrictEqual(codes(prepare({ mmp_bundle: 1, targets: [{ name: 't' }] }, { DB_PASSWORD_ENV: 'x' })), ['(values).DB_PASSWORD_ENV:value_looks_like_secret']);
    }

    // 8c. the trial kit's bundle imports as it is, and again is all the same
    {
      const tb = { bundle: JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/trial.mmp.json'), 'utf8')), values: { SQL_HOST: '127.0.0.1', SQL_PORT: 14330, HEALTH_URL: `${base}/api/v1/health` } };
      const tp = await post('/api/v1/admin/config/preview', tb);
      assert.deepStrictEqual(tp.body.counts, { create: 12, update: 0, same: 0, skip_differs: 0, error: 0 }, JSON.stringify(tp.body.plan.filter(x => x.action === 'error')));   // 1 + 1 + 2 + 4 + 4
      assert.strictEqual((await post('/api/v1/admin/config/apply', { ...tb, plan: tp.body.fingerprint })).status, 200);
      assert.strictEqual((await post('/api/v1/admin/config/preview', tb)).body.counts.same, 12);
    }

    // 9. only an administrator
    await c.post('/api/v1/admin/users', { login: 'op1', password: 'operator-password-1', role: 'operator' });
    const op = await client(base, 'op1', 'operator-password-1');
    for (const r of ['preview', 'apply', 'export']) await assert.rejects(op.post(`/api/v1/admin/config/${r}`, body), e => e.status === 403);
  } finally { await engine.stop(); await app.close(); await pool.close(); }
});

test('I1 the command line client: preview, apply with the plan, export; exit codes; nothing of the values in its output', { skip: skipNoDb, timeout: 240000 }, async () => {
  const os = require('node:os');
  const { run } = require('../src/server/configcli');
  const { ADMIN_PW, spawnMmp, dbEnv } = require('./helpers');
  const { ensureBuilt } = require('./browser');
  const pool = await freshDb('i1cli');
  const { app, base, engine } = await startApp(pool);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-i1-'));
  const canary = 'cli-canary-41c2.plant.example';
  const bundleFile = path.join(__dirname, '../examples/demo.mmp.json');
  const valuesFile = path.join(dir, 'site.values.json');
  fs.writeFileSync(valuesFile, JSON.stringify({ ...demoValues(), DB_HOST: canary }));
  const cli = async (args, env = { MMP_ADMIN_PASSWORD: ADMIN_PW }) => { const lines = []; const code = await run([...args, '--url', base], env, { out: l => lines.push(l), err: l => lines.push(`ERR ${l}`), password: async () => 'typed-wrong-password' }); return { code, text: lines.join('\n') }; };
  const sessions = async () => (await pool.request().query('SELECT COUNT(*) AS n FROM app_session')).recordset[0].n;
  try {
    const p = await cli(['--config-preview', bundleFile, '--values', valuesFile]);
    assert.strictEqual(p.code, 0, p.text);
    assert.match(p.text, /^create\s+targets\s+demo-app$/m);
    assert.match(p.text, /counts: create 18 · update 0 · same 0 · skip_differs 0 · error 0/);
    const print = /^fingerprint: ([0-9a-f]{64})$/m.exec(p.text)[1];
    assert.ok(!p.text.includes(canary));
    assert.strictEqual(await sessions(), 0, 'signed out again');
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM target WHERE name = 'demo-app'")).recordset[0].n, 0);
    // apply: needs --plan; with the preview's it is done
    assert.strictEqual((await cli(['--config-apply', bundleFile, '--values', valuesFile])).code, 1);
    assert.strictEqual((await cli(['--config-apply', bundleFile, '--values', valuesFile, '--plan', '0'.repeat(64)])).code, 2);
    const a = await cli(['--config-apply', bundleFile, '--values', valuesFile, '--plan', print]);
    assert.strictEqual(a.code, 0, a.text); assert.match(a.text, /^applied$/m);
    assert.strictEqual((await pool.request().query('SELECT COUNT(*) AS n FROM signal WHERE target_id = (SELECT id FROM target WHERE name = \'demo-app\')')).recordset[0].n, 6);
    // errors: a missing value (refused before anything is looked at), a wrong password, nobody listening, a missing file
    fs.writeFileSync(path.join(dir, 'few.values.json'), JSON.stringify({ DB_HOST: 'h' }));
    const few = await cli(['--config-preview', bundleFile, '--values', path.join(dir, 'few.values.json')]);
    assert.strictEqual(few.code, 2); assert.match(few.text, /placeholder_without_value/);
    const wrongPw = await cli(['--config-preview', bundleFile, '--values', valuesFile], {});
    assert.strictEqual(wrongPw.code, 3); assert.match(wrongPw.text, /sign-in refused/);
    // the variable is admin's password: for another account it is asked for
    const other = []; assert.strictEqual(await run(['--config-preview', bundleFile, '--values', valuesFile, '--url', base, '--login', 'kim'], { MMP_ADMIN_PASSWORD: ADMIN_PW }, { out: () => {}, err: () => {}, password: async () => { other.push(1); return 'typed-wrong-password'; } }), 3); assert.strictEqual(other.length, 1);
    const lines = []; assert.strictEqual(await run(['--config-preview', bundleFile, '--values', valuesFile, '--url', 'http://127.0.0.1:9'], { MMP_ADMIN_PASSWORD: ADMIN_PW }, { out: l => lines.push(l), err: l => lines.push(l) }), 3);
    assert.strictEqual((await cli(['--config-preview', path.join(dir, 'nope.json')])).code, 1);
    // plain http to another machine is refused before the password is asked for; so is --ca-file with http
    const { checkUrl, baseUrl } = require('../src/server/configcli');
    assert.strictEqual(baseUrl([], {}), 'http://127.0.0.1:8480');
    assert.strictEqual(baseUrl([], { MMP_HOST: '0.0.0.0', MMP_PORT: '9000' }), 'http://127.0.0.1:9000');
    assert.strictEqual(baseUrl([], { MMP_HOST: '::1' }), 'http://[::1]:8480');
    assert.strictEqual(baseUrl([], { MMP_TLS_PFX: 'x', MMP_HOSTS: 'mmp.plant.example, other' }), 'https://mmp.plant.example:8480');
    assert.strictEqual((await cli(['--config-preview', bundleFile, '--values'])).code, 1, 'a flag without its value');
    assert.match(checkUrl('http://mmp.plant.example:8480', false), /this machine only/);
    assert.strictEqual(checkUrl('https://mmp.plant.example:8480', true), null);
    assert.strictEqual(checkUrl('http://127.0.0.1:8480', false), null);
    assert.match(checkUrl('http://127.0.0.1:8480', true), /https/);
    assert.match(checkUrl('ftp://x', false), /http/);
    const asked = []; assert.strictEqual(await run(['--config-preview', bundleFile, '--values', valuesFile, '--url', 'http://mmp.plant.example:8480'], {}, { out: () => {}, err: l => asked.push(l), password: async () => { asked.push('ASKED'); return 'x'; } }), 1);
    assert.ok(!asked.includes('ASKED'));
    // export: a new file, said to be site-local; never over an existing one
    const exFile = path.join(dir, 'export.site.mmp.json');
    const ex = await cli(['--config-export', exFile]);
    assert.strictEqual(ex.code, 0, ex.text); assert.match(ex.text, /keep it at the site/);
    assert.strictEqual(JSON.parse(fs.readFileSync(exFile, 'utf8')).signals.length, 6);
    assert.strictEqual((await cli(['--config-export', exFile])).code, 1);
    assert.strictEqual(await sessions(), 0);
    // the built executable's entry takes the same flags, makes no log folder, and its default address comes from MMP_PORT
    ensureBuilt();
    const port = new URL(base).port;
    const e = spawnMmp({ ...dbEnv(), MMP_PORT: port, MMP_ADMIN_PASSWORD: ADMIN_PW }, ['--config-preview', bundleFile, '--values', valuesFile]);
    let outText = ''; e.child.stdout.on('data', d => { outText += d; });
    assert.strictEqual(await e.exited, 0, outText);
    assert.match(outText, /counts: create 0 · update 0 · same 18/);
    assert.ok(!fs.existsSync(path.join(e.dir, 'logs')), 'a client run writes no log');
  } finally { await engine.stop(); await app.close(); await pool.close(); }
});
