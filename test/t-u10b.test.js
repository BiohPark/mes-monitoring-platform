'use strict';
// U10b: the platform's own rows — the target `platform` and the engine's two signals on it — cannot be renamed, switched
// off, changed or imitated, through the forms or a bundle; what refers to them already can still be changed and moved
// away; an installation where they were changed before gets them back at the start.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, runtimeLogin, spawnMmp, dbEnv, ADMIN_PW, sql } = require('./helpers');
const { dbConfig, connect } = require('../src/server/db');
const { writerLock, adminLock } = require('../src/server/retention');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const rowsOf = (pool, text) => pool.request().query(text).then(r => r.recordset);
const answer = p => p.then(body => ({ status: 200, body }), e => { if (!e.status) throw e; return { status: e.status, body: e.body }; });
const refused = async (p, field) => {
  const r = await answer(p);
  assert.deepStrictEqual([r.status, r.body.error, Object.keys(r.body.fields)], [400, 'reserved', field ? [field] : []], JSON.stringify(r.body));
};

test('U10b: the platform\'s own rows through the forms', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10b'); const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const A = '/api/v1/admin'; const { selfSignalId: self, capSignalId: cap } = app.engine;
    const tg = (await rowsOf(pool, "SELECT * FROM target WHERE name = 'platform'"))[0];
    const audits = async () => (await rowsOf(pool, 'SELECT COUNT(*) AS n FROM audit_log'))[0].n;
    const site = await c.post(`${A}/targets`, { name: 'plant-app' });
    const before = await audits();

    // the target: not renamed, not switched off, and no other row takes its name — as the database compares names
    await refused(c.put(`${A}/targets/${tg.id}`, { name: 'elsewhere' }), 'name');
    await refused(c.put(`${A}/targets/${tg.id}`, { name: 'Platform' }), 'name');
    await refused(c.put(`${A}/targets/${tg.id}`, { enabled: false }), 'enabled');
    for (const name of ['platform', 'PLATFORM', 'platform  ']) await refused(c.put(`${A}/targets/${site.id}`, { name }), 'name');
    await refused(c.post(`${A}/targets`, { name: 'platform' }), 'name');
    // the engine's two signals: nothing about them; nor their thresholds, old or new
    for (const id of [self, cap]) for (const body of [{ enabled: false }, { name: 'x' }, { hold_reason: 'x' }, { target_id: site.id }, { metric: 'other' }]) await refused(c.put(`${A}/signals/${id}`, body));
    const pol = (await rowsOf(pool, `SELECT * FROM rag_policy WHERE signal_id = ${self}`))[0];
    await refused(c.put(`${A}/policies/${pol.id}`, { red_on: 5 }), 'signal_id');
    await pool.request().query(`DELETE FROM rag_policy WHERE signal_id = ${cap}`);
    await refused(c.post(`${A}/policies`, { signal_id: cap, amber_on: 5 }), 'signal_id');
    // a site signal does not choose the platform's target or category anew (ids as text are the same ids)
    const mk = o => c.post(`${A}/signals`, { name: 's', category_id: cats.os, target_id: site.id, metric: 'm', ...o });
    await refused(mk({ target_id: tg.id }), 'target_id');
    await refused(mk({ target_id: String(tg.id) }), 'target_id');
    await refused(mk({ category_id: cats.platform }), 'category_id');
    assert.strictEqual(await audits(), before, 'a refusal leaves no row in the trail');
    const s = await mk({});
    await refused(c.put(`${A}/signals/${s.id}`, { target_id: tg.id }), 'target_id');
    await refused(c.put(`${A}/signals/${s.id}`, { category_id: cats.platform }), 'category_id');
    // what sits there already: renamed, switched off and on, given a policy, but not made one of the engine's own; moved away, and not back
    const old = (await rowsOf(pool, `INSERT signal (name, category_id, target_id, metric) OUTPUT inserted.id VALUES (N'old', ${cats.platform}, ${tg.id}, 'queue')`))[0].id;
    await c.put(`${A}/signals/${old}`, { name: 'old one' }); await c.put(`${A}/signals/${old}`, { enabled: false }); await c.put(`${A}/signals/${old}`, { enabled: true });
    await c.post(`${A}/policies`, { signal_id: old, red_on: 5 });
    await pool.request().query(`UPDATE signal SET metric = 'gone' WHERE id = ${cap}`);   // (free, so that the unique key is not what refuses it)
    await refused(c.put(`${A}/signals/${old}`, { metric: 'capacity_pct' }), 'metric');
    await refused(c.put(`${A}/signals/${old}`, { metric: 'CAPACITY_PCT' }), 'metric');
    await pool.request().query(`UPDATE signal SET metric = 'capacity_pct' WHERE id = ${cap}`);
    // a short hold of the platform's target: only when there is something on it that can be held
    const hold = () => answer(c.post('/api/v1/maintenance/quick', { scope: 'target', scope_id: tg.id, minutes: 30, reason: 'r' }));
    await c.put(`${A}/signals/${old}`, { target_id: site.id });
    assert.deepStrictEqual([(await hold()).status, Object.keys((await hold()).body.fields)], [400, ['scope_id']]);
    await refused(c.put(`${A}/signals/${old}`, { target_id: tg.id }), 'target_id');
    await pool.request().query(`UPDATE signal SET target_id = ${tg.id} WHERE id = ${old}`);
    assert.strictEqual((await hold()).status, 200);
    // the rest of the target's row, and switching it on when it is off, are ordinary
    await c.put(`${A}/targets/${tg.id}`, { kind: 'mmp' });
    await pool.request().query(`UPDATE target SET enabled = 0 WHERE id = ${tg.id}`);
    assert.strictEqual((await c.put(`${A}/targets/${tg.id}`, { enabled: true })).enabled, true);
    // an ordinary refusal is still `invalid`; a preview of thresholds writes nothing and is not refused
    assert.strictEqual((await answer(c.post(`${A}/targets`, { name: '' }))).body.error, 'invalid');
    assert.strictEqual((await answer(c.post(`${A}/targets`, { name: 'plant-app' }))).body.error, 'invalid');
  } finally { await app.close(); await pool.close(); }
});

test('U10b: a bundle and the platform\'s own rows', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10bb'); const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const send = (what, bundle, more = {}) => answer(c.post(`/api/v1/admin/config/${what}`, { bundle: { mmp_bundle: 1, ...bundle }, values: {}, mode: 'update', ...more }));
    const plan = r => r.body.plan.map(p => [p.path, p.action, ...(p.errors || []).map(e => e.code)]);
    // a site signal that somebody put on the platform's target before: not `same`, not `skip_differs` — refused, in both modes
    const tid = (await rowsOf(pool, "SELECT id FROM target WHERE name = 'platform'"))[0].id;
    await pool.request().query(`INSERT signal (name, category_id, target_id, metric) VALUES (N'old', ${cats.os}, ${tid}, 'queue')`);
    const signal = { name: 'old', category: 'os', target: 'platform', source: null, metric: 'queue' };
    for (const mode of ['create_only', 'update']) for (const sg of [signal, { ...signal, name: 'other' }, { ...signal, target: 'PLATFORM ' }, { ...signal, source: 'no such source' }, { ...signal, metric: 'new' }]) {
      const p = await send('preview', { signals: [sg] }, { mode });
      assert.deepStrictEqual([p.body.ok, plan(p)], [false, [['signals[0]', 'error', 'reserved']]], `${mode} ${JSON.stringify(sg)}`);
      assert.strictEqual((await send('apply', { signals: [sg] }, { mode, plan: p.body.fingerprint })).status, 422);
    }
    assert.deepStrictEqual(plan(await send('preview', { targets: [{ name: 'platform ' }, { name: 'platforms' }] })), [['targets[0]', 'error', 'reserved'], ['targets[1]', 'create']]);
    // an ordinary bundle is not touched by any of it: applied, and `same` when it comes again; the export has neither row
    const good = { targets: [{ name: 'plant-app' }], signals: [{ ...signal, target: 'plant-app', policy: { red_on: 5 } }] };
    const p = await send('preview', good); assert.strictEqual((await send('apply', good, { plan: p.body.fingerprint })).body.applied, true);
    assert.deepStrictEqual([...new Set(plan(await send('preview', good)).map(x => x[1]))], ['same']);
    const ex = await c.post('/api/v1/admin/config/export', {});
    assert.deepStrictEqual([ex.targets.map(t => t.name), ex.signals.map(s => s.target)], [['plant-app'], ['plant-app']]);
  } finally { await app.close(); await pool.close(); }
});

test('U10b: the start puts the platform\'s own rows back', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10br'); let app = await startApp(pool);
  try {
    const restored = a => a.logLines.map(l => JSON.parse(l)).filter(l => l.event === 'platform_row_restored').map(l => [l.entity, l.id]);
    const { selfSignalId: self, capSignalId: cap } = app.engine;
    assert.deepStrictEqual(restored(app), [], 'nothing to put back on a new installation');
    const cat = (await rowsOf(pool, "SELECT id FROM signal_category WHERE code = 'os'"))[0].id; const tid = (await rowsOf(pool, "SELECT id FROM target WHERE name = 'platform'"))[0].id;
    const src = (await rowsOf(pool, "INSERT source (source_type, name, config_json) OUTPUT inserted.id VALUES ('http_check', 'probe', '{\"url\":\"http://127.0.0.1:1/\"}')"))[0].id;
    const [on, off] = (await rowsOf(pool, `INSERT signal (name, category_id, target_id, metric, enabled) OUTPUT inserted.id VALUES (N'site on', ${cat}, ${tid}, 'a', 1), (N'site off', ${cat}, ${tid}, 'b', 0)`)).map(r => r.id);
    await app.close(); app = null;
    // as an earlier build let an administrator leave them
    await pool.request().query(`UPDATE target SET enabled = 0, name = N'Platform' WHERE id = ${tid}; UPDATE signal SET enabled = 0, hold_reason = N'x' WHERE id = ${self}; UPDATE signal SET source_id = ${src} WHERE id = ${cap}; UPDATE rag_policy SET amber_on = 5, red_on = 6 WHERE signal_id = ${cap}`);
    const capPolicy = (await rowsOf(pool, `SELECT id FROM rag_policy WHERE signal_id = ${cap}`))[0].id;
    app = await startApp(pool);
    assert.deepStrictEqual(restored(app), [['signal', on], ['target', tid], ['signal', self], ['rag_policy', capPolicy], ['signal', cap]]);
    assert.deepStrictEqual(await rowsOf(pool, `SELECT direction, amber_on, red_on, target_fail_state, version FROM rag_policy WHERE id = ${capPolicy}`), [{ direction: 'high', amber_on: 70, red_on: null, target_fail_state: 'amber', version: 2 }], 'the thresholds the engine judges by are the ones the chart draws');
    assert.deepStrictEqual(await rowsOf(pool, `SELECT name, enabled FROM target WHERE id = ${tid}`), [{ name: 'platform', enabled: true }]);
    assert.deepStrictEqual(await rowsOf(pool, `SELECT id, enabled, source_id, hold_reason FROM signal WHERE id IN (${self}, ${cap}, ${on}, ${off}) ORDER BY id`),
      [self, cap, on, off].map(id => ({ id, enabled: id === self || id === cap, source_id: null, hold_reason: null })), 'site signals that did not work do not start by themselves');
    const trail = await rowsOf(pool, "SELECT actor, action, entity, entity_id, before_json, after_json FROM audit_log WHERE actor = 'system' AND action = 'update' ORDER BY id");
    assert.deepStrictEqual(trail.map(a => [a.entity, a.entity_id]), [['signal', String(on)], ['target', String(tid)], ['signal', String(self)], ['rag_policy', String(capPolicy)], ['signal', String(cap)]]);
    assert.deepStrictEqual([JSON.parse(trail[1].before_json).enabled, JSON.parse(trail[1].after_json).enabled], [false, true]);
    await app.close(); app = await startApp(pool);
    assert.deepStrictEqual(restored(app), [], 'once');
    await app.close(); app = null;
    // only the letters differ: the same row, spelled right again
    await pool.request().query(`UPDATE target SET name = N'Platform' WHERE id = ${tid}`);
    app = await startApp(pool);
    assert.deepStrictEqual([restored(app), (await rowsOf(pool, `SELECT name FROM target WHERE id = ${tid}`))[0].name], [[['target', tid]], 'platform']);
    await app.close(); app = null;
    // a target that was renamed is left alone; the platform gets a new one, with signals of its own
    await pool.request().query(`UPDATE target SET name = N'old-platform', enabled = 0 WHERE id = ${tid}`);
    app = await startApp(pool);
    assert.deepStrictEqual(restored(app), []);
    assert.deepStrictEqual(await rowsOf(pool, `SELECT name, enabled FROM target WHERE id = ${tid}`), [{ name: 'old-platform', enabled: false }]);
    assert.notStrictEqual(app.engine.selfSignalId, self);
    await app.engine.runCycle({ force: true });
    const c = await client(app.base);
    assert.strictEqual((await c.get('/api/v1/summary')).platform.state, 'green');
  } finally { if (app) await app.close(); await pool.close(); }
});

test('U10b: a site signal under the free name of one of ours starts over as ours', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10ba'); let app = await startApp(pool);
  try {
    const { selfSignalId: self, capSignalId: cap } = app.engine; await app.engine.runCycle({ force: true });
    const { category_id: cat, target_id: tid } = (await rowsOf(pool, `SELECT category_id, target_id FROM signal WHERE id = ${self}`))[0];
    const src = (await rowsOf(pool, "INSERT source (source_type, name, config_json) OUTPUT inserted.id VALUES ('http_check', 'probe', '{\"url\":\"http://127.0.0.1:1/\"}')"))[0].id;
    const [heldKey, fedKey] = ['self', 'capacity_pct'].map(m => `:${tid}:${m}`); const ahead = new Date(Date.now() + 7200e3).toISOString();
    // as an earlier build let it happen: ours given other names, a held site signal and one that is collected under theirs
    const ids = (await rowsOf(pool, `UPDATE signal SET metric = metric + '_old' WHERE id IN (${self}, ${cap});
      INSERT signal (name, category_id, target_id, metric, hold_reason) VALUES (N'held', ${cat}, ${tid}, 'self', N'x');
      INSERT signal (name, category_id, target_id, metric, source_id) VALUES (N'fed', ${cat}, ${tid}, 'capacity_pct', ${src});
      SELECT id FROM signal WHERE name IN (N'held', N'fed') ORDER BY id`)).map(r => r.id); const [held, fed] = ids;
    await app.engine.runCycle({ force: true });
    const state = async id => (await rowsOf(pool, `SELECT state, gray_kind, last_value FROM signal_state WHERE signal_id = ${id}`))[0];
    assert.deepStrictEqual([(await state(held)).state, (await state(held)).gray_kind], ['gray', 'hold']);
    await app.close(); app = null;
    await pool.request().query(`UPDATE signal_state SET state = 'red', gray_kind = NULL, last_value = 990 WHERE signal_id = ${fed};
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) VALUES ('${fed}${fedKey}', ${fed}, 'open', 'x', '${ahead}'), ('${held}${heldKey}', ${held}, 'open', 'x', DATEADD(minute, -5, SYSUTCDATETIME()));
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${fed}, DATEADD(second, -5, SYSUTCDATETIME()), 1, 1, 990, 0)`);
    app = await startApp(pool);
    assert.deepStrictEqual([app.engine.selfSignalId, app.engine.capSignalId], ids);
    assert.deepStrictEqual(await rowsOf(pool, `SELECT source_id, hold_reason, stale_after_s, config_version FROM signal WHERE id IN (${ids}) ORDER BY id`),
      [{ source_id: null, hold_reason: null, stale_after_s: 0, config_version: 1 }, { source_id: null, hold_reason: null, stale_after_s: 0, config_version: 2 }]);
    for (const id of ids) assert.deepStrictEqual(await state(id), { state: 'gray', gray_kind: 'unknown', last_value: null });
    // the alerts of what they were are over — also of the held one, whose source may have been taken off before; not told, as of anything held
    assert.deepStrictEqual(await rowsOf(pool, `SELECT signal_id, status, resolved_reason FROM alert ORDER BY signal_id`), ids.map(id => ({ signal_id: id, status: 'resolved', resolved_reason: 'config_changed' })));
    // (opened while the clock was two hours ahead, and closed when it was closed: a time still to come would keep it off the hand-over's list)
    const closed = (await rowsOf(pool, `SELECT resolved_utc FROM alert WHERE signal_id = ${fed}`))[0].resolved_utc; assert.ok(closed <= new Date(), String(closed));
    assert.deepStrictEqual((await rowsOf(pool, `SELECT payload_json FROM notify_outbox WHERE kind = 'alert_resolved'`)).map(r => JSON.parse(r.payload_json)).map(p => [p.dedup_key, p.at_utc]), [[`${fed}${fedKey}`, closed.toISOString()]]);
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await state(held)).state, 'green', 'out of its hold');
    const c = await client(app.base);
    assert.strictEqual((await c.get('/api/v1/summary')).platform.state, 'green');
    const at = ms => new Date(Date.now() + ms).toISOString().slice(0, 19) + 'Z';
    const series = await c.get(`/api/v1/signals/${fed}/series?step=raw&from=${at(-600e3)}&to=${at(60e3)}`);
    assert.deepStrictEqual([series.meta.config_version, JSON.stringify(series).includes('990')], [2, false], 'what the source collected is not in its series');
    // the source was only taken off, by hand or a form, before this start: neither fed nor held now, but what it left is not ours.
    // (a cycle may have come in between, too: the state is ours then, the alert still is not; a capacity never opens one)
    for (const key of [`${fed}${fedKey}#v1`, null]) {
      await app.close(); app = null;
      await pool.request().query(`UPDATE signal_state SET state = 'red', gray_kind = NULL, last_value = 990${key ? `, eval_key = '${key}'` : ''} WHERE signal_id = ${fed}; INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) VALUES ('${fed}${fedKey}', ${fed}, 'open', 'x', SYSUTCDATETIME())`);
      app = await startApp(pool);
      assert.deepStrictEqual([await state(fed), (await rowsOf(pool, "SELECT id FROM alert WHERE status <> 'resolved'")).length], [key ? { state: 'gray', gray_kind: 'unknown', last_value: null } : { state: 'red', gray_kind: null, last_value: 990 }, 0], String(key));
      await app.engine.runCycle({ force: true });
    }
    // an ordinary restart starts nothing over
    const since = async () => rowsOf(pool, `SELECT signal_id, state, since_utc FROM signal_state WHERE signal_id IN (${ids}) ORDER BY signal_id`); const was = await since();
    await app.close(); app = await startApp(pool);
    assert.deepStrictEqual(await since(), was);
  } finally { if (app) await app.close(); await pool.close(); }
});

test('U10b: a rename still on its way when the next platform starts', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10bl'); let app = await startApp(pool);
  try {
    const { selfSignalId: self } = app.engine; await app.close(); app = null;
    const tid = (await rowsOf(pool, "SELECT id FROM target WHERE name = 'platform'"))[0].id;
    const tx = new sql.Transaction(pool); const req = () => new sql.Request(tx); let over = false; let next = null;
    const waiting = async () => (await rowsOf(pool, "SELECT COUNT(*) AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()"))[0].n;
    const queued = async why => { for (const end = Date.now() + 8000; !(await waiting());) { assert.ok(Date.now() < end, why); await new Promise(r => setTimeout(r, 20)); } };
    await tx.begin();
    try {
      assert.ok(await adminLock(req));
      next = startApp(pool); next.catch(() => {});
      await queued('the start waits for the save');
      await new Promise(r => setTimeout(r, 21000)); await queued('and longer than one wait for the lock');
      await writerLock(req);
      await req().query(`UPDATE target SET name = N'old-platform' WHERE id = ${tid}; INSERT target (name, kind) VALUES (N'platform', 'system')`);
      await tx.commit(); over = true;
      app = await next;
    } finally { if (!over) await tx.rollback().catch(() => {}); if (!app && next) await next.then(a => a.close(), () => {}); }
    assert.deepStrictEqual(await rowsOf(pool, "SELECT name FROM target ORDER BY id"), [{ name: 'old-platform' }, { name: 'platform' }]);
    assert.notStrictEqual(app.engine.selfSignalId, self);
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await rowsOf(pool, `SELECT state FROM signal_state WHERE signal_id = ${app.engine.selfSignalId}`))[0].state, 'green');
  } finally { if (app) await app.close(); await pool.close(); }
});

test('U10b: a limit raised while the start waits is the one the gap is judged by', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u10bg'); let app = await startApp(pool); let next = null; let ahead = 0;
  const tx = new sql.Transaction(pool); let over = false;
  try {
    const self = app.engine.selfSignalId; await app.engine.runCycle({ force: true }); await app.close(); app = null;
    await tx.begin(); assert.ok(await adminLock(() => new sql.Request(tx)));
    next = startApp(pool, { now: () => new Date(Date.now() + ahead) }); next.catch(() => {});
    for (const end = Date.now() + 8000; !(await rowsOf(pool, "SELECT 1 AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()")).length;) { assert.ok(Date.now() < end, 'the start waits'); await new Promise(r => setTimeout(r, 20)); }
    ahead = 60e3;   // a wait long enough for the old limit (30 s), not for the new one
    await new sql.Request(tx).query("UPDATE setting SET value = '120' WHERE [key] = 'self_stale_s'"); await tx.commit(); over = true;
    app = await next;
    assert.strictEqual((await rowsOf(pool, `SELECT state FROM signal_state WHERE signal_id = ${self}`))[0].state, 'green');
    assert.deepStrictEqual(await rowsOf(pool, `SELECT id FROM alert WHERE signal_id = ${self}`), []);
  } finally { if (!over) await tx.rollback().catch(() => {}); if (!app && next) await next.then(a => a.close(), () => {}); if (app) await app.close(); await pool.close(); }
});

test('U10b: a clock put right while the start waits', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u10bc'); let app = await startApp(pool); let next = null;
  const tx = new sql.Transaction(pool); let over = false; let ahead = 2 * 3600e3;
  try {
    const cap = app.engine.capSignalId; await app.close(); app = null;
    await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) VALUES ('c', ${cap}, 'open', 'x', DATEADD(minute, -5, SYSUTCDATETIME()))`);
    await tx.begin(); assert.ok(await adminLock(() => new sql.Request(tx)));
    next = startApp(pool, { now: () => new Date(Date.now() + ahead) }); next.catch(() => {});
    for (const end = Date.now() + 8000; !(await rowsOf(pool, "SELECT 1 AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()")).length;) { assert.ok(Date.now() < end, 'the start waits'); await new Promise(r => setTimeout(r, 20)); }
    ahead = 0; await tx.rollback(); over = true;
    app = await next;
    const { resolved_utc: at } = (await rowsOf(pool, `SELECT resolved_utc FROM alert WHERE signal_id = ${cap}`))[0];
    assert.ok(at && at <= new Date(), String(at));
    assert.ok(app.engine.processStart <= new Date(), 'and the start itself is not still to come');
    const c = await client(app.base);
    assert.ok(JSON.stringify(await c.get('/api/v1/alerts?status=resolved')).includes(at.toISOString()));
  } finally { if (!over) await tx.rollback().catch(() => {}); if (!app && next) await next.then(a => a.close(), () => {}); if (app) await app.close(); await pool.close(); }
});

test('U10b: a start that waits for a save can be stopped, and does not go on when the database has become another\'s', { skip: skipNoDb, timeout: 120e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10bs'); const rt = await runtimeLogin('u10bs', 'mmp_t_u10bs'); let p = null; let other = null;
  const generation = async () => (await rowsOf(pool, "SELECT value FROM setting WHERE [key] = 'engine_generation'"))[0].value;
  const queued = async () => { for (const end = Date.now() + 30000; !(await rowsOf(pool, "SELECT 1 AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()")).length;) { assert.ok(Date.now() < end, 'the start waits for the save'); await new Promise(r => setTimeout(r, 20)); } };
  const waitingStart = async (tx, env = {}) => { await tx.begin(); assert.ok(await adminLock(() => new sql.Request(tx))); p = spawnMmp({ ...rt.env, MMP_PORT: '0', ...env }); await queued(); };
  try {
    const was = await generation();
    const tx1 = new sql.Transaction(pool);
    try {
      await waitingStart(tx1, { MMP_SHUTDOWN_MS: '10000' });
      p.child.kill('SIGTERM');
      assert.deepStrictEqual([await p.exited, p.events.some(e => /^(shutdown_timeout|fatal)$/.test(e.event))], [0, false], JSON.stringify(p.events.slice(-4)));
    } finally { await tx1.rollback().catch(() => {}); }
    // the storage writer is held as well: a start that was given up waits for neither, and leaves no mark of a clean stop
    // over whoever has the database by now
    const tx3 = new sql.Transaction(pool); const tx4 = new sql.Transaction(pool);
    try {
      await waitingStart(tx3, { MMP_SHUTDOWN_MS: '10000' });
      await tx4.begin(); await writerLock(() => new sql.Request(tx4));
      p.child.kill('SIGTERM');
      assert.deepStrictEqual([await p.exited, p.events.some(e => /^(shutdown_timeout|fatal)$/.test(e.event))], [0, false], JSON.stringify(p.events.slice(-4)));
    } finally { await tx4.rollback().catch(() => {}); await tx3.rollback().catch(() => {}); }
    assert.deepStrictEqual(await rowsOf(pool, "SELECT value FROM setting WHERE [key] = 'stopped_utc' AND value <> ''"), [], 'no clean stop recorded by a platform that never ran');
    // while it waits its lock connection goes, and another platform takes the database
    const tx2 = new sql.Transaction(pool);
    try {
      await waitingStart(tx2, { MMP_LOCK_CHECK_MS: '600000' });
      const holder = (await rowsOf(pool, "SELECT request_session_id AS id FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND resource_description LIKE '%mmp_instance%' AND request_status = 'GRANT' AND resource_database_id = DB_ID()"))[0].id;
      other = await connect({ ...dbConfig({ ...dbEnv(), MMP_DB_NAME: 'mmp_t_u10bs' }), pool: { max: 1, min: 1 } }, { retries: 1 });
      await pool.request().query(`KILL ${holder}`);
      assert.ok((await other.request().query("DECLARE @r int; EXEC @r = sp_getapplock @Resource = 'mmp_instance', @DbPrincipal = 'public', @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = 10000; SELECT @r AS r")).recordset[0].r >= 0);
    } finally { await tx2.rollback().catch(() => {}); }
    const ended = await Promise.race([p.exited, p.wait('ready').then(() => 'ready', () => p.exited)]);
    assert.deepStrictEqual([ended, p.events.some(e => e.event === 'instance_lock_lost')], [3, true], JSON.stringify(p.events.slice(-4)));
    assert.strictEqual(await generation(), was, 'neither start told the platform that has the database that it was over');
  } finally { if (p) await p.kill(); if (other) await other.close(); await pool.close(); }
});

test('U10b: a save held up until another platform has started writes nothing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10bo'); const app = await startApp(pool);
  const tx = new sql.Transaction(pool); const req = () => new sql.Request(tx); let over = false;
  try {
    const c = await client(app.base); const A = '/api/v1/admin';
    const tid = (await rowsOf(pool, "SELECT id FROM target WHERE name = 'platform'"))[0].id; const plant = (await c.post(`${A}/targets`, { name: 'plant-app' })).id;
    const trail = async () => (await rowsOf(pool, 'SELECT COUNT(*) AS n FROM audit_log'))[0].n; const before = await trail();
    const waiting = async () => (await rowsOf(pool, "SELECT COUNT(*) AS n FROM sys.dm_tran_locks WHERE resource_type = 'APPLICATION' AND request_status = 'WAIT' AND resource_database_id = DB_ID()"))[0].n;
    // every way an administrator (or a shift, with a window) saves: past the first look at whose the database is, then made to wait
    const saves = [() => c.put(`${A}/targets/${plant}`, { name: 'mine' }), () => c.put(`${A}/settings/raw_days`, { value: '40' }), () => c.post(`${A}/config/export`, {}),
      () => c.post(`${A}/config/preview`, { bundle: { mmp_bundle: 1, targets: [{ name: 'new' }] }, values: {}, mode: 'create_only' }), () => c.post('/api/v1/maintenance/quick', { scope: 'target', scope_id: plant, minutes: 30, reason: 'r' })];
    for (const save of saves) {
      over = false; await tx.begin(); assert.ok(await adminLock(req));
      const said = answer(save());
      for (const end = Date.now() + 8000; !(await waiting());) { assert.ok(Date.now() < end, 'the save waits'); await new Promise(r => setTimeout(r, 20)); }
      await req().query("UPDATE setting SET value = CAST(CAST(value AS int) + 1 AS nvarchar(400)) WHERE [key] = 'engine_generation'");
      await tx.commit(); over = true;
      const r = await said; assert.deepStrictEqual([r.status, r.body.error], [503, 'storage_unavailable'], String(save));
      await pool.request().query("UPDATE setting SET value = CAST(CAST(value AS int) - 1 AS nvarchar(400)) WHERE [key] = 'engine_generation'");
    }
    assert.deepStrictEqual([await trail(), await rowsOf(pool, 'SELECT id, name FROM target ORDER BY id')], [before, [{ id: tid, name: 'platform' }, { id: plant, name: 'plant-app' }]]);
    assert.strictEqual((await c.put(`${A}/targets/${plant}`, { name: 'mine' })).name, 'mine', 'ours again: an ordinary save');
  } finally { if (!over) await tx.rollback().catch(() => {}); await app.close(); await pool.close(); }
});

test('U10b: the forms do not offer them', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10bw'); const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    await c.post('/api/v1/admin/targets', { name: 'plant-app' });
    const tid = (await rowsOf(pool, "SELECT id FROM target WHERE name = 'platform'"))[0].id;
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    page.on('dialog', d => d.accept());
    const open = async tab => { await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/${tab}`); await page.locator(`[data-testid=admin-${tab}] tbody tr`).first().waitFor(); await page.waitForLoadState('networkidle'); };   // (each list of choices comes by a request of its own)
    const choices = sel => page.locator(`${sel} option`).allTextContents();
    const choice = async (sel, text) => (await choices(sel)).filter(x => x.includes(text));
    // the platform's target: the form says whose it is, and the server's refusal stands at the field
    await open('targets');
    await page.click('button[aria-label="고치기: platform"]'); await page.locator('[data-testid=reserved-note]').waitFor();
    await page.fill('#fld-name', 'mine'); await page.click('.form button.primary'); await page.locator('#fld-name-err').waitFor();
    await page.fill('#fld-name', 'platform');
    // a new signal: neither the platform's target nor its category; nor the target to a maintenance window
    await pool.request().query(`INSERT signal (name, category_id, target_id, metric) VALUES (N'plain', ${cats.os}, (SELECT id FROM target WHERE name = 'plant-app'), 'p')`);
    const platformName = (await rowsOf(pool, "SELECT name FROM signal_category WHERE code = 'platform'"))[0].name;
    await open('signals');
    assert.deepStrictEqual([await choice('#fld-target_id', 'plant-app'), await choice('#fld-target_id', 'platform'), await choice('#fld-category_id', platformName)], [['plant-app'], [], []]);
    const windowTargets = async () => { await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/maintenance`); await page.waitForLoadState('networkidle'); await page.selectOption('#fld-scope', 'target'); await page.locator('#fld-scope_id').waitFor(); return choice('#fld-scope_id', 'platform'); };
    assert.deepStrictEqual(await windowTargets(), []);
    // a signal that sits there already: the table names the target plainly, the form keeps target and category (also after another was looked at) and says whose they are
    await pool.request().query(`INSERT signal (name, category_id, target_id, metric) VALUES (N'old', ${cats.platform}, ${tid}, 'queue')`);
    assert.deepStrictEqual(await windowTargets(), ['platform (플랫폼 전용)']);
    await open('signals');
    const line = page.locator('[data-testid=admin-signals] tbody tr', { hasText: 'old' });
    assert.ok(!(await line.innerText()).includes('플랫폼 전용')); assert.ok((await line.innerText()).includes('platform'));
    // a copy of it does not come to sit there: both are to be chosen
    await page.click('button[aria-label="복제: old"]'); await page.locator('#fld-target_id').waitFor();
    assert.deepStrictEqual([await page.inputValue('#fld-target_id'), await page.inputValue('#fld-category_id'), await choice('#fld-target_id', 'platform')], ['', '', []]);
    await page.click('button[aria-label="고치기: old"]'); await page.locator('h2:text("고치기: old")').waitFor();
    assert.deepStrictEqual([await choice('#fld-target_id', 'platform'), await choice('#fld-category_id', platformName)], [['platform (플랫폼 전용)'], [`${platformName} (플랫폼 전용)`]]);
    await page.selectOption('#fld-target_id', { label: 'plant-app' });
    assert.deepStrictEqual(await choice('#fld-target_id', 'platform'), ['platform (플랫폼 전용)']);
    await page.click('.form button.primary'); await page.locator('.form .ok:text("저장")').waitFor();
    assert.strictEqual((await rowsOf(pool, "SELECT t.name FROM signal s JOIN target t ON t.id = s.target_id WHERE s.name = 'old'"))[0].name, 'plant-app');
    // a blank before the name makes it another name, for the database and so for the forms
    await c.post('/api/v1/admin/targets', { name: ' platform' });
    await open('signals'); assert.strictEqual((await choice('#fld-target_id', 'platform')).length, 1);
    await open('targets'); await page.locator('[data-testid=admin-targets] tbody tr').last().locator('button[aria-label^="고치기"]').click();
    await page.locator('#fld-name').waitFor(); assert.strictEqual(await page.inputValue('#fld-name'), ' platform'); assert.strictEqual(await page.locator('[data-testid=reserved-note]').count(), 0);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
