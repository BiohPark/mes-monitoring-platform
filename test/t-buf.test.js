'use strict';
// T-BUF (S-02, B4): the storage database goes away and comes back. Collection goes on meanwhile; every result that
// finished is stored afterwards, once, at its own time and in order; what does not fit is dropped oldest first and the
// number is recorded; another engine taking over stops this one from writing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sql, skipNoDb, freshDb, dbProxy, dbEnv, sleep } = require('./helpers');
const { dbConfig, connect, storeDown } = require('../src/server/db');
const { createEngine } = require('../src/server/engine');
const { createFakeTarget } = require('../tools/fake-target');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const one = async (pool, text) => (await q(pool, text))[0];
const DOWN = () => Object.assign(new Error('socket hang up'), { code: 'ESOCKET' });

// a database, a pool through a proxy that can be cut (the engine's), a direct pool (the test's), fake targets
async function setup(name, { engine: opts = {} } = {}) {
  const direct = await freshDb(name);
  const px = dbProxy(); const port = await px.up();
  const pool = await connect({ ...dbConfig({ ...dbEnv(), MMP_DB_PORT: String(port), MMP_DB_NAME: `mmp_t_${name}` }), connectionTimeout: 2000, requestTimeout: 5000 }, { retries: 1 });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-buf-'));
  const events = [];
  const mkEngine = (more = {}) => createEngine({ pool, log: o => events.push(o), logDir, budgetMs: 3000, graceMs: 300, aliveMs: 800, ...opts, ...more });
  const engine = mkEngine();
  await engine.startup();
  const cat = (await one(direct, "SELECT id FROM signal_category WHERE code = 'app'")).id;
  const targets = [];
  // one source on its own fake target, with a signal per metric
  const mk = async (label, metrics = ['up'], extra = '') => {
    const f = createFakeTarget(); const fp = await f.listen(); targets.push(f);
    const tid = (await one(direct, `INSERT target (name) OUTPUT inserted.id VALUES (N't-${label}')`)).id;
    const src = (await direct.request().input('c', sql.NVarChar(sql.MAX), JSON.stringify({ url: `http://127.0.0.1:${fp}/health`, values: { queue: 'body.queue' } }))
      .query(`INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) OUTPUT inserted.id VALUES ('http_check', 'agentless', N'${label}', @c, 1, 2000, 100, 1048576)`)).recordset[0].id;
    const ids = [];
    for (const m of metrics) ids.push((await one(direct, `INSERT signal (name, category_id, target_id, metric, source_id${extra ? ', stale_after_s' : ''}) OUTPUT inserted.id VALUES (N'${label}-${m}', ${cat}, ${tid}, '${m}', ${src}${extra ? ', ' + extra : ''})`)).id);
    return { f, src, tid, ids };
  };
  const raws = async id => q(direct, `SELECT observed_utc, quality, value FROM sample_raw WHERE signal_id = ${id} ORDER BY ingest_seq`);
  const trs = async id => q(direct, `SELECT from_state, to_state, at_utc, reason_code FROM state_transition WHERE signal_id = ${id} AND kind = 'shown' ORDER BY id`);
  const notes = () => { const f = path.join(logDir, 'alerts.log'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; };
  const cyc = (e = engine) => e.runCycle({ force: true });
  const close = async () => { await engine.stop(); await pool.close().catch(() => {}); await px.down().catch(() => {}); for (const f of targets) await f.close(); await direct.close(); };
  return { direct, px, pool, engine, mkEngine, events, mk, raws, trs, notes, cyc, close, logDir, q: text => q(direct, text) };
}
const ordered = rows => rows.every((r, i) => i === 0 || rows[i - 1].observed_utc <= r.observed_utc);

test('storeDown: the driver errors of a cut connection, not a refused login or a constraint', () => {
  for (const code of ['ESOCKET', 'ECONNRESET', 'ETIMEOUT', 'EINVALIDSTATE', 'ECONNCLOSED', 'ECLOSE', 'ENOTOPEN']) assert.ok(storeDown(Object.assign(new Error('x'), { code })), code);
  assert.ok(storeDown(Object.assign(new Error('x'), { name: 'RequestError', code: 'EREQUEST', originalError: { code: 'ECONNRESET' } })), 'a wrapped error');
  assert.ok(storeDown(Object.assign(new Error('x'), { code: 'EREQUEST', number: 4060 })), 'the database is not available');
  assert.ok(storeDown(Object.assign(new Error('x'), { name: 'ConnectionError', code: 'ESOCKET' })));
  for (const e of [{ name: 'ConnectionError', code: 'ELOGIN', number: 18456 }, { code: 'EREQUEST', number: 547 }, { code: 'EREQUEST', number: 1205 }, { code: 'EWRITER_BUSY' }, { code: 'ESUPERSEDED' }, {}]) assert.ok(!storeDown(Object.assign(new Error('x'), e)), JSON.stringify(e));
  assert.ok(storeDown(Object.assign(new Error('operation timed out'), { name: 'TimeoutError' })), 'no connection came free in the pool: transient, not a refusal');
  assert.ok(storeDown(new (require('tarn').TimeoutError)('operation timed out')), 'the pool\'s own error as it really is: no code, and the name "Error"');
  assert.ok(storeDown({ name: 'ConnectionError', code: 'ELOGIN', originalError: { info: { number: 4060 } } }), 'the server names the reason of a refused login in info');
  assert.ok(!storeDown(null) && !storeDown(undefined));
});

test('T-BUF: outage and return — nothing missing, own times, in order; an alert that came and went is history, not news', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('buf');
  try {
    const a = await t.mk('a', ['up', 'queue']);   // one source, two signals
    const b = await t.mk('b');
    await t.cyc(); await t.cyc();   // both Green (exit_n 2)
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${a.ids[0]}`)).state, 'green');
    const before = (await t.raws(a.ids[0])).length;
    const fullSave = t.engine.health.lastFullSaveMs;

    // the store goes away; the target dies for three collections and comes back for two
    await t.px.down();
    const tDown = new Date();
    const hits0 = a.f.hits;
    a.f.setMode('down500');
    const first = await t.cyc();
    assert.strictEqual(first.store_down, true, 'the cycle only collected'); assert.strictEqual(t.engine.settled(), false, 'no hour is closed before what waits is applied');
    const later = Date.now() + 61 * 60e3; const seen = t.engine.health.lastCycleMs; t.engine.health.lastCycleMs = later;
    assert.strictEqual(t.engine.settled(later), false, 'however long the store is away'); t.engine.health.lastCycleMs = seen;
    await t.cyc(); await t.cyc();
    a.f.setMode('ok');
    const t1 = Date.now();
    await t.cyc(); await t.cyc();
    assert.ok(Date.now() - t1 < 6000, 'a cycle while down does not wait for a request timeout');
    assert.strictEqual(a.f.hits - hits0, 5, 'collection went on');
    assert.deepStrictEqual([t.engine.health.buffer.held, t.engine.health.buffer.dropped_results], [10, 0], 'five results of each source are waiting');
    assert.ok(t.engine.health.buffer.down_since_utc);
    assert.strictEqual(t.engine.health.lastFullSaveMs, fullSave, 'health does not call these cycles saved');
    assert.ok(t.engine.health.lastSaveFailures >= 1);
    assert.strictEqual((await t.raws(a.ids[0])).length, before, 'nothing could be written');
    assert.ok(t.events.some(e => e.event === 'store_down'));

    // it comes back: one cycle stores everything
    await t.px.up();
    const tUp = new Date();
    const back = await t.cyc();
    assert.deepStrictEqual([back.store_down, back.save_failed, back.held], [undefined, 0, 0]); assert.strictEqual(t.engine.settled(), true);
    for (const id of [...a.ids, ...b.ids]) {
      const rows = await t.raws(id);
      assert.strictEqual(rows.length, before + 5 + 1, `signal ${id}: one sample for every result, and this cycle's`);
      assert.ok(ordered(rows), 'in order');
      const mid = rows.slice(before, before + 5);
      assert.ok(mid.every(r => r.observed_utc >= tDown && r.observed_utc <= tUp), 'at the times they were collected');
    }
    assert.deepStrictEqual((await t.raws(a.ids[0])).slice(before).map(r => r.quality), [1, 1, 1, 0, 0, 0]);
    // the state went through it in order: Red after the third failure, Green after the second good one, at those times
    const tr = (await t.trs(a.ids[0])).slice(-2);
    assert.deepStrictEqual(tr.map(x => `${x.from_state}>${x.to_state}`), ['green>red', 'red>green']);
    assert.ok(tr.every(x => x.at_utc >= tDown && x.at_utc <= tUp) && tr[0].at_utc < tr[1].at_utc);
    const al = await q(t.direct, `SELECT status, opened_utc, resolved_utc, resolved_reason, notify_count FROM alert WHERE signal_id = ${a.ids[0]}`);
    assert.strictEqual(al.length, 1);
    assert.deepStrictEqual([al[0].status, al[0].resolved_reason, al[0].notify_count], ['resolved', 'recovered', 0]);
    assert.ok(al[0].opened_utc >= tDown && al[0].resolved_utc <= tUp && al[0].opened_utc < al[0].resolved_utc);
    assert.deepStrictEqual(t.notes(), [], 'opened and closed within the kept results: nothing is sent');
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${b.ids[0]}`)).state, 'green');
    // recorded once, and health is whole again
    const audit = await q(t.direct, "SELECT entity_id, after_json FROM audit_log WHERE action = 'store_outage'");
    assert.strictEqual(audit.length, 1);
    const rec = JSON.parse(audit[0].after_json);
    assert.deepStrictEqual([rec.store_down, rec.replayed_results, rec.dropped_results, rec.rejected], [true, 10, 0, 0]);
    assert.ok(t.engine.health.lastFullSaveMs > fullSave && t.engine.health.buffer.down_since_utc == null);
    assert.ok(t.events.some(e => e.event === 'store_back'));
    // the next cycle adds one sample each, nothing twice
    await t.cyc();
    for (const id of [...a.ids, ...b.ids]) assert.strictEqual((await t.raws(id)).length, before + 7);
    assert.strictEqual((await q(t.direct, "SELECT 1 AS x FROM audit_log WHERE action = 'store_outage'")).length, 1);

    // a dead route (the port answers nothing): once the store is known to be down, a cycle asks briefly and collects —
    // it does not sit out a connection or request timeout first
    await t.px.hole();
    await t.cyc();   // finds out (this one may wait for a timeout)
    const t2 = Date.now();
    const quick = await t.cyc();
    assert.strictEqual(quick.store_down, true);
    assert.ok(Date.now() - t2 < 1700, `a cycle against a dead route took ${Date.now() - t2} ms (probe 800 ms, connection timeout 2000 ms)`);
    await t.px.up();
    // (a probe still waiting on the dead route is not doubled: the store counts as back once that one has ended)
    for (let i = 0; i < 8 && (await t.cyc()).store_down; i++) await sleep(400);
    assert.strictEqual(t.engine.health.buffer.held, 0);

    // an outage the target does not come back from: the alert is still open afterwards and is sent once, marked late
    await t.px.down();
    b.f.setMode('down500');
    await t.cyc(); await t.cyc(); await t.cyc();
    await t.px.up();
    await t.cyc();
    const open = t.notes().filter(n => n.kind === 'alert_open');
    assert.strictEqual(open.length, 1);
    assert.deepStrictEqual([open[0].signal, open[0].late], ['b-up', true]);
    await t.cyc();
    assert.strictEqual(t.notes().filter(n => n.kind === 'alert_open').length, 1, 'once');
  } finally { await t.close(); }
});

test('T-BUF: the scheduler itself keeps collecting through an outage (no settings read before the cycle)', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_loop');
  try {
    const a = await t.mk('a');
    await t.direct.request().query("UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");
    t.engine.start();
    for (let i = 0; i < 100 && (await t.raws(a.ids[0])).length < 2; i++) await sleep(100);
    const n0 = (await t.raws(a.ids[0])).length;
    assert.ok(n0 >= 2);
    await t.px.down();
    const h0 = a.f.hits;
    await sleep(4200);
    assert.ok(a.f.hits - h0 >= 3, `collected ${a.f.hits - h0} times in four seconds without the store`);
    await t.px.up();
    for (let i = 0; i < 100 && t.engine.health.buffer.held > 0; i++) await sleep(100);
    for (let i = 0; i < 50 && t.engine.health.buffer.down_since_utc != null; i++) await sleep(100);
    await t.engine.stop();
    const rows = await t.raws(a.ids[0]);
    assert.ok(rows.length >= n0 + 3 && ordered(rows));
    const gaps = rows.slice(1).map((r, i) => r.observed_utc - rows[i].observed_utc);
    assert.ok(Math.max(...gaps) < 2600, `no hole in the series (largest step ${Math.max(...gaps)} ms)`);
    assert.strictEqual(rows.length, a.f.hits, 'one sample for every collection');
  } finally { await t.close(); }
});

test('T-BUF: buffer_max — oldest dropped and counted, 0 keeps nothing but saves as ever; the audit row is written once', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_max');
  try {
    const a = await t.mk('a');
    await t.cyc();
    await t.direct.request().query("UPDATE setting SET value = '3' WHERE [key] = 'buffer_max'");
    await t.cyc();
    const before = (await t.raws(a.ids[0])).length;
    await t.px.down();
    const marks = [];
    for (let i = 0; i < 5; i++) { await t.cyc(); marks.push(new Date()); await sleep(15); }
    assert.deepStrictEqual([t.engine.health.buffer.held, t.engine.health.buffer.dropped_results], [3, 2]);
    assert.strictEqual(t.events.filter(e => e.event === 'buffer_dropped' && e.reason === 'overflow').reduce((n, e) => n + e.count, 0), 2);
    await t.px.up();
    // the audit write commits but loses its answer: the retry finds the row and writes no second one
    const query = sql.Request.prototype.query; const commit = sql.Transaction.prototype.commit; let armed = false; let lost = 0;
    sql.Request.prototype.query = function (text, ...rest) { if (typeof text === 'string' && /store_outage/.test(text)) armed = true; return query.call(this, text, ...rest); };
    sql.Transaction.prototype.commit = async function () { const out = await commit.call(this); if (armed && !lost) { lost++; armed = false; throw DOWN(); } return out; };
    try { await t.cyc(); } finally { sql.Request.prototype.query = query; sql.Transaction.prototype.commit = commit; }
    assert.strictEqual(lost, 1);
    await t.cyc();
    const rows = await t.raws(a.ids[0]);
    assert.strictEqual(rows.length, before + 3 + 2, 'the three newest kept results, and the two cycles since');
    assert.ok(rows[before].observed_utc > marks[1], 'the two oldest are the ones that went');
    const audit = await q(t.direct, "SELECT after_json FROM audit_log WHERE action = 'store_outage'");
    assert.strictEqual(audit.length, 1, 'one row although it was sent twice');
    assert.deepStrictEqual((({ replayed_results, dropped_results }) => [replayed_results, dropped_results])(JSON.parse(audit[0].after_json)), [3, 2]);
    assert.strictEqual(t.engine.health.buffer.dropped_results, 0, 'recorded, so no longer pending');

    // buffer_max 0: nothing is kept through an outage (all counted), a normal cycle saves as ever
    await t.direct.request().query("UPDATE setting SET value = '0' WHERE [key] = 'buffer_max'");
    await t.cyc();
    const n1 = (await t.raws(a.ids[0])).length;
    await t.px.down();
    await t.cyc(); await t.cyc();
    assert.deepStrictEqual([t.engine.health.buffer.held, t.engine.health.buffer.dropped_results], [0, 2]);
    await t.px.up();
    await t.cyc();
    assert.strictEqual((await t.raws(a.ids[0])).length, n1 + 1);
    const second = await q(t.direct, "SELECT after_json FROM audit_log WHERE action = 'store_outage' ORDER BY id");
    assert.strictEqual(second.length, 2);
    assert.strictEqual(JSON.parse(second[1].after_json).dropped_results, 2);
  } finally { await t.close(); }
});

test('T-BUF: the store goes before a result leaves the queue, or in the middle of a cycle — kept, applied once', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_mid');
  try {
    const s1 = await t.mk('one'); const s2 = await t.mk('two'); const s3 = await t.mk('three');
    await t.cyc();
    const n = async x => (await t.raws(x.ids[0])).length;
    // 1. the first read of the cycle is fine, a later one (the open alert keys) is not
    const keys = t.engine.alerts.openKeys;
    t.engine.alerts.openKeys = async () => { throw DOWN(); };
    const r = await t.cyc();
    t.engine.alerts.openKeys = keys;
    assert.strictEqual(r.store_down, true);
    assert.strictEqual(t.engine.health.buffer.held, 3, 'the results are still there');
    await t.cyc();
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [3, 3, 3]);

    // 2. the first signal commits, then the store is gone: the others are not tried, their results stay
    const begin = sql.Transaction.prototype.begin; const commit = sql.Transaction.prototype.commit;
    let commits = 0; let begins = 0;
    sql.Transaction.prototype.commit = async function () { const out = await commit.call(this); commits++; return out; };
    sql.Transaction.prototype.begin = async function (...args) { if (commits >= 1) { begins++; throw DOWN(); } return begin.apply(this, args); };
    let mid;
    try { mid = await t.cyc(); } finally { sql.Transaction.prototype.begin = begin; sql.Transaction.prototype.commit = commit; }
    assert.ok(mid.save_failed >= 1 && mid.unfinished === 2, JSON.stringify(mid));
    assert.strictEqual(begins, 2, 'one signal tried twice, the rest not at all');
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [4, 3, 3]);
    assert.strictEqual(t.engine.health.buffer.held, 2, 'only what a signal still needs is kept');
    // a result that finishes after the snapshot is not touched by the cleanup: it is simply there next cycle
    await t.cyc();
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [5, 5, 5], 'the committed signal did not get its result twice');
    assert.strictEqual(t.engine.health.buffer.held, 0);

    // 3. retries used up on a lock: kept, not lost. A failure that will not go away: that signal lets go, the others do not wait
    let fails = 0;
    sql.Transaction.prototype.commit = async function () { if (fails < 3) { fails++; await this.rollback(); throw Object.assign(new Error('deadlock'), { number: 1205 }); } return commit.call(this); };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [5, 6, 6], 'the signal whose three attempts were lock victims has nothing yet');
    assert.strictEqual(t.engine.health.buffer.held, 1);
    await t.cyc();
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [7, 7, 7]);
    fails = 0;
    sql.Transaction.prototype.commit = async function () { if (fails < 1) { fails++; await this.rollback(); throw Object.assign(new Error('constraint'), { number: 547, code: 'EREQUEST' }); } return commit.call(this); };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [7, 8, 8]);
    assert.strictEqual(t.engine.health.buffer.held, 0, 'refused for good: not kept');
    assert.strictEqual(t.events.filter(e => e.event === 'buffer_dropped' && e.reason === 'rejected').reduce((n, e) => n + e.count, 0), 1, 'and counted');
    await t.cyc();
    assert.deepStrictEqual([await n(s1), await n(s2), await n(s3)], [8, 9, 9]);
    assert.strictEqual(JSON.parse((await one(t.direct, "SELECT TOP 1 after_json FROM audit_log WHERE action = 'store_outage' ORDER BY id DESC")).after_json).rejected, 1);

    // 4. a signal seen switched off whose reset could not be written, switched on again before the next try: its alert
    // and its consecutive counts still end (C6)
    s2.f.setMode('down500');
    await t.cyc(); await t.cyc(); await t.cyc();
    const openOf = async () => q(t.direct, `SELECT status, resolved_reason FROM alert WHERE signal_id = ${s2.ids[0]}`);
    assert.deepStrictEqual((await openOf()).map(x => x.status), ['open']);
    await t.direct.request().query(`UPDATE signal SET enabled = 0 WHERE id = ${s2.ids[0]}`);
    sql.Transaction.prototype.commit = async function () { await this.rollback(); throw Object.assign(new Error('deadlock'), { number: 1205 }); };   // every transaction of this cycle
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.deepStrictEqual((await openOf()).map(x => x.status), ['open'], 'the reset did not go through');
    await t.direct.request().query(`UPDATE signal SET enabled = 1 WHERE id = ${s2.ids[0]}`);
    await t.cyc();
    assert.deepStrictEqual((await openOf()).map(x => [x.status, x.resolved_reason]), [['resolved', 'signal_disabled']], 'the old alert ended although the signal is on again');
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${s2.ids[0]}`)).state, 'gray', 'and its state started over');
    await t.cyc(); await t.cyc(); await t.cyc();
    assert.deepStrictEqual((await openOf()).map(x => x.status).sort(), ['open', 'resolved'], 'still failing: Red again after three in a row, with a new alert');
  } finally { await t.close(); }
});

test('T-BUF: a long backlog goes in parts; a signal switched off and on does not get old results; silence breaks the count', { skip: skipNoDb, timeout: 240e3 }, async () => {
  const t = await setup('buf_long');
  try {
    const a = await t.mk('a', ['up', 'queue']);
    await t.cyc(); await t.cyc();
    const n = async id => (await t.raws(id)).length;
    // 'queue' is switched off (seen by the engine), then the store goes; 'up' keeps the source's results in the queue
    await t.direct.request().query(`UPDATE signal SET enabled = 0 WHERE id = ${a.ids[1]}`);
    await t.cyc();
    const q0 = await n(a.ids[1]); const u0 = await n(a.ids[0]);
    await t.px.down();
    for (let i = 0; i < 520; i++) await t.cyc();
    assert.strictEqual(t.engine.health.buffer.held, 520);
    await t.px.up();
    await t.direct.request().query(`UPDATE signal SET enabled = 1 WHERE id = ${a.ids[1]}`);
    const fullSave = t.engine.health.lastFullSaveMs;
    const p1 = await t.cyc();
    assert.strictEqual(await n(a.ids[0]), u0 + 500, 'the first part');
    assert.deepStrictEqual([p1.unfinished, p1.save_failed], [1, 0]);
    assert.strictEqual(t.engine.health.lastFullSaveMs, fullSave, 'a cycle that is still catching up is not a full save');
    assert.ok(t.engine.health.lastSaveFailures >= 1, 'and health is degraded, not ok');
    assert.strictEqual(t.engine.health.buffer.held, 21, 'what the signal has not reached yet (with this cycle\'s result)');
    await t.cyc();
    assert.strictEqual(await n(a.ids[0]), u0 + 522);
    assert.ok(ordered(await t.raws(a.ids[0])));
    assert.strictEqual(t.engine.health.buffer.held, 0);
    assert.ok(t.engine.health.lastFullSaveMs > fullSave);
    assert.strictEqual(await n(a.ids[1]), q0 + 2, 'switched back on: only what was collected since');

    // a hold that ended during the outage is released only when the signal has caught up: released after the first part
    // (Red so far), it would open an alert that the rest of the backlog closes at an earlier time
    const c = await t.mk('c');
    await t.direct.request().query(`UPDATE signal SET hold_reason = N'planned work' WHERE id = ${c.ids[0]}`);
    await t.cyc(); await t.cyc();
    assert.strictEqual((await one(t.direct, `SELECT hold_kind FROM signal_state WHERE signal_id = ${c.ids[0]}`)).hold_kind, 'hold');
    await t.px.down();
    c.f.setMode('down500');
    for (let i = 0; i < 505; i++) await t.cyc();
    c.f.setMode('ok');
    for (let i = 0; i < 5; i++) await t.cyc();
    await t.direct.request().query(`UPDATE signal SET hold_reason = NULL WHERE id = ${c.ids[0]}`);
    await t.px.up();
    await t.cyc();
    const part = await one(t.direct, `SELECT state, hold_kind, raw_state FROM signal_state WHERE signal_id = ${c.ids[0]}`);
    assert.deepStrictEqual([part.hold_kind, part.raw_state], ['hold', 'red'], 'still held while the rest of the backlog waits');
    await t.cyc();
    const doneC = await one(t.direct, `SELECT state, hold_kind FROM signal_state WHERE signal_id = ${c.ids[0]}`);
    assert.deepStrictEqual([doneC.state, doneC.hold_kind], ['green', null]);
    assert.strictEqual((await q(t.direct, `SELECT 1 AS x FROM alert WHERE signal_id = ${c.ids[0]}`)).length, 0, 'no alert for what happened under the hold');
    await t.direct.request().query(`UPDATE signal SET enabled = 0 WHERE id = ${c.ids[0]}`);

    // an alert that opens at the end of the first part and closes in the second is still "came and went": nothing is sent
    const e = await t.mk('e');
    await t.cyc(); await t.cyc();
    await t.px.down();
    for (let i = 0; i < 497; i++) await t.cyc();
    e.f.setMode('down500');
    for (let i = 0; i < 3; i++) await t.cyc();
    e.f.setMode('ok');
    for (let i = 0; i < 5; i++) await t.cyc();
    await t.px.up();
    await t.cyc();
    assert.deepStrictEqual((await q(t.direct, `SELECT status FROM alert WHERE signal_id = ${e.ids[0]}`)).map(x => x.status), ['open'], 'opened by the last result of the first part');
    assert.strictEqual(t.notes().filter(n => n.signal === 'e-up').length, 0, 'not sent while the rest of the backlog waits (not by the sweep for unsent alerts either)');
    await t.cyc();
    assert.deepStrictEqual((await q(t.direct, `SELECT status FROM alert WHERE signal_id = ${e.ids[0]}`)).map(x => x.status), ['resolved']);
    assert.strictEqual(t.notes().filter(n => n.signal === 'e-up').length, 0, 'it came and went within the backlog');
    await t.direct.request().query(`UPDATE signal SET enabled = 0 WHERE id = ${e.ids[0]}`);

    // two failures with a silence longer than the stale rule between them are not two in a row (enter_n 3 needs three)
    const b = await t.mk('b', ['up'], '1');
    await t.cyc(); await t.cyc();
    await t.px.down();
    b.f.setMode('down500');
    await t.cyc(); await t.cyc();
    await sleep(2300);   // longer than stale_after_s (1) plus one collection interval (1)
    await t.cyc();
    b.f.setMode('ok');
    await t.px.up();
    await t.cyc();
    assert.strictEqual((await q(t.direct, `SELECT 1 AS x FROM alert WHERE signal_id = ${b.ids[0]}`)).length, 0, 'no alert from failures that were not consecutive');
    const gone = (await t.trs(b.ids[0])).find(x => x.reason_code === 'stale');
    assert.ok(gone, 'the silence is in the history');
    const rawB = (await t.raws(b.ids[0])).map(x => x.observed_utc.getTime());
    assert.ok(rawB.includes(gone.at_utc.getTime() - 2000), 'from interval_s + stale_after_s after the sample before it, as a live cycle would have found it');

    // ... and only for kept results: a live signal collected less often than its stale rule still becomes Green
    // (the stale check of a cycle comes after its fresh sample)
    const d = await t.mk('d', ['up'], '1');
    for (let i = 0; i < 3; i++) { await t.cyc(); await sleep(2150); }   // each silence longer than the rule plus an interval
    await t.cyc();
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${d.ids[0]}`)).state, 'green');
  } finally { await t.close(); }
});

test('T-BUF: another engine takes the database — this one writes nothing more and says so; the fence holds writes back', { skip: skipNoDb, timeout: 120e3 }, async () => {
  let fenceOk = true; let told = 0;   // (the start asks it too: the database is ours then)
  const t = await setup('buf_gen', { engine: { fence: async () => fenceOk, onSuperseded: () => { told++; } } });
  try {
    const a = await t.mk('a');
    await t.cyc();
    const n = async () => (await t.raws(a.ids[0])).length;
    // after an outage nothing is written until the fence agrees
    fenceOk = false;
    await t.px.down();
    await t.cyc(); await t.cyc();
    await t.px.up();
    const held = await t.cyc();
    assert.strictEqual(held.store_down, true);
    assert.strictEqual(await n(), 1, 'the store is back but the locks are not confirmed: still only collecting');
    assert.ok(t.events.some(e => e.event === 'store_back_fenced'));
    fenceOk = true;
    await t.cyc();
    assert.strictEqual(await n(), 5);

    // a newer generation in the database: every write of this engine stops, including the heartbeat
    const hb = (await one(t.direct, 'SELECT COUNT(*) AS n FROM heartbeat')).n;
    await t.direct.request().query("UPDATE setting SET value = CAST(CAST(value AS int) + 1 AS nvarchar(20)) WHERE [key] = 'engine_generation'");
    const e = await t.cyc().then(() => null, x => x);
    assert.strictEqual(e && e.code, 'ESUPERSEDED');
    assert.strictEqual(t.engine.superseded, true);
    assert.deepStrictEqual(await t.cyc(), { superseded: true });
    assert.strictEqual(await n(), 5);
    assert.strictEqual((await one(t.direct, 'SELECT COUNT(*) AS n FROM heartbeat')).n, hb);
    // the scheduler stops for good and tells main
    t.engine.start();
    for (let i = 0; i < 50 && !told; i++) await sleep(50);
    assert.strictEqual(told, 1);
    assert.ok(t.engine.stopped && t.events.some(x => x.event === 'engine_superseded'));
  } finally { await t.close(); }
});

test('T-BUF: results for closed hours are kept as late samples once, even with no state yet and a lost answer', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_late');
  try {
    const a = await t.mk('a', ['up'], '0');   // no stale rule: nothing but its samples would give this signal a state row
    // every hour up to tomorrow is closed: whatever is collected now is late (kept, never evaluated)
    await t.direct.request().input('v', sql.NVarChar(64), new Date(Date.now() + 86400e3).toISOString()).query("UPDATE setting SET value = @v WHERE [key] = 'finalized_before_utc'");
    const late = async () => (await one(t.direct, `SELECT COUNT(*) AS n FROM late_samples WHERE signal_id = ${a.ids[0]}`)).n;
    const commit = sql.Transaction.prototype.commit; let lost = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost) { lost = true; throw DOWN(); } return r; };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(lost);
    assert.strictEqual(await late(), 1, 'the retry after the lost answer added nothing');
    // ... and when the retry cannot even start (the store is gone): the next cycle still does not write it again
    const begin = sql.Transaction.prototype.begin; let lost2 = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost2) { lost2 = true; throw DOWN(); } return r; };
    sql.Transaction.prototype.begin = async function (...args) { if (lost2) throw DOWN(); return begin.apply(this, args); };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; sql.Transaction.prototype.begin = begin; }
    assert.strictEqual(await late(), 2, 'committed, answer lost, retry failed');
    await t.cyc();
    assert.strictEqual(await late(), 3, 'the kept result was found written; only the new one was added');
    await t.px.down();
    await t.cyc(); await t.cyc();
    await t.px.up();
    await t.cyc();
    assert.strictEqual(await late(), 6);
    await t.cyc();
    assert.strictEqual(await late(), 7, 'kept results are not looked at again');
    assert.strictEqual((await t.raws(a.ids[0])).length, 0);
  } finally { await t.close(); }
});

test('A changed target starts from nothing: not the old Gray age, not the old sample times', { skip: skipNoDb, timeout: 60e3 }, async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const t = await setup('buf_key', { engine: { now: () => new Date(clock), budgetMs: 500 } });
  try {
    const cat = (await one(t.direct, "SELECT id FROM signal_category WHERE code = 'app'")).id;
    const t1 = (await one(t.direct, "INSERT target (name) OUTPUT inserted.id VALUES (N'old')")).id;
    const t2 = (await one(t.direct, "INSERT target (name) OUTPUT inserted.id VALUES (N'new')")).id;
    const src = await t.mk('k');
    src.f.setMode('auth');   // credentials refused: collected, but unknown Gray
    const sid = src.ids[0];
    await t.direct.request().query(`UPDATE signal SET target_id = ${t1} WHERE id = ${sid}`);
    await t.cyc();
    const st0 = await one(t.direct, `SELECT state, since_utc, last_sample_utc FROM signal_state WHERE signal_id = ${sid}`);
    assert.deepStrictEqual([st0.state, st0.since_utc.getTime()], ['gray', clock]);
    assert.ok(st0.last_sample_utc, 'it has samples');
    clock += 2 * 3600e3;
    await t.direct.request().query(`UPDATE signal SET target_id = ${t2} WHERE id = ${sid}; UPDATE source SET interval_s = 86400 WHERE id = ${src.src}`);
    src.f.setMode('hang');
    // it is collected at once, but there is no answer yet in this cycle (and a signal keeps its source: one without never counts as unknown for too long, which would prove nothing here)
    const r = await t.engine.runCycle();
    const st1 = await one(t.direct, `SELECT since_utc, last_sample_utc, last_ok_utc FROM signal_state WHERE signal_id = ${sid}`);
    assert.strictEqual(st1.since_utc.getTime(), clock, 'the new target has been unknown since now, not for two hours');
    assert.deepStrictEqual([st1.last_sample_utc, st1.last_ok_utc], [null, null], 'the old target\'s sample times are gone');
    assert.strictEqual(r.escalated, 0, 'and does not count as unknown for too long at once');
    assert.strictEqual((await t.q(`SELECT 1 AS x FROM alert WHERE signal_id = ${sid}`)).length, 0);
  } finally { await t.close(); }
});

test('The platform signal does not recover while a signal is still catching up; a heartbeat is written once', { skip: skipNoDb, timeout: 120e3 }, async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const t = await setup('buf_self', { engine: { now: () => new Date(clock) } });
  try {
    const a = await t.mk('a');
    const self = async () => (await one(t.direct, `SELECT state, last_reason_code FROM signal_state WHERE signal_id = ${t.engine.selfSignalId}`));
    const alerts = async () => (await t.q(`SELECT severity, status, resolved_reason FROM alert WHERE signal_id = ${a.ids[0]} ORDER BY id`)).map(x => [x.severity, x.status, x.resolved_reason]);
    a.f.setMode('auth');   // our credentials refused: the collector's fault, unknown Gray
    await t.cyc();
    clock += 1000e3;       // longer than gray_escalate_s (900)
    await t.cyc();
    assert.deepStrictEqual([(await self()).state, await alerts()], ['green', [['unknown', 'open', null]]], 'said of the signal, not of the platform');
    // the platform turns Red by what is its own: something could not be stored
    await t.direct.request().query(`ALTER TABLE signal_state WITH NOCHECK ADD CONSTRAINT ck_no CHECK (signal_id <> ${a.ids[0]} OR last_sample_utc IS NULL)`);
    clock += 1000; await t.cyc();
    await t.direct.request().query('ALTER TABLE signal_state DROP CONSTRAINT ck_no');
    assert.deepStrictEqual(Object.values(await self()), ['red', 'plat_save_failed']);
    await t.px.down();
    for (let i = 0; i < 505; i++) { clock += 1000; await t.cyc(); }
    a.f.setMode('ok');
    for (let i = 0; i < 3; i++) { clock += 1000; await t.cyc(); }
    await t.px.up();
    clock += 1000;
    const part = await t.cyc();
    assert.strictEqual(part.unfinished, 1);
    assert.strictEqual((await self()).state, 'red', 'the signal is only partly evaluated: no recovery yet');
    assert.deepStrictEqual(await alerts(), [['unknown', 'open', null]]);
    clock += 1000;
    await t.cyc();
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${a.ids[0]}`)).state, 'green');
    assert.strictEqual((await self()).state, 'green');
    assert.deepStrictEqual(await alerts(), [['unknown', 'resolved', 'observed_again']]);

    // the heartbeat's commit loses its answer: the retry finds the row
    const hb = async () => (await one(t.direct, 'SELECT COUNT(*) AS n FROM heartbeat')).n;
    const n0 = await hb();
    const commit = sql.Transaction.prototype.commit; let commits = 0;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (++commits === 2) throw DOWN(); return r; };   // 1 the signal, 2 the heartbeat
    clock += 1000;
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(commits >= 3);
    assert.strictEqual(await hb(), n0 + 1);
  } finally { await t.close(); }
});

for (const gap of [1, 600]) test(`unknown by a failure the engine saw while the store was away counts from that failure, not from the return (first result after ${gap} s)`, { skip: skipNoDb, timeout: 120e3 }, async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const t = await setup(`buf_own${gap}`, { engine: { now: () => new Date(clock) } });
  try {
    const a = await t.mk('a');
    for (let i = 0; i < 3; i++) { clock += 1000; await t.cyc(); }
    assert.strictEqual((await one(t.direct, `SELECT state FROM signal_state WHERE signal_id = ${a.ids[0]}`)).state, 'green');
    await t.px.down(); a.f.setMode('auth'); clock += (gap - 1) * 1000;   // 600: too old already when the first failure is in
    for (let i = 0; i < 25; i++) { clock += 60e3; await t.cyc(); }   // longer than gray_escalate_s (900)
    await t.px.up(); clock += 1000; await t.cyc();
    const s = await one(t.direct, `SELECT state, last_reason_code FROM signal_state WHERE signal_id = ${a.ids[0]}`);
    assert.strictEqual(s.state, 'gray');
    assert.deepStrictEqual((await t.q(`SELECT severity, status, notify_held FROM alert WHERE signal_id = ${a.ids[0]}`)).map(x => Object.values(x)), [['unknown', 'open', false]], 'at the return, not after another quarter of an hour');
  } finally { await t.close(); }
});

test('T-BUF: a result that finishes after the cycle took its snapshot is the next cycle\'s — not cleaned away, stored once', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_snap', { engine: { budgetMs: 2700 } });
  try {
    const slow = await t.mk('slow'); const fast = await t.mk('fast');
    slow.f.setMode('slow');   // answers after 3 s: past the 2.7 s the cycle waits
    await t.direct.request().query(`UPDATE source SET timeout_ms = 8000 WHERE id = ${slow.src}`);
    // the cycle's transactions are slowed down so that the slow answer arrives while they run, before the cleanup
    const begin = sql.Transaction.prototype.begin;
    sql.Transaction.prototype.begin = async function (...args) { await sleep(250); return begin.apply(this, args); };
    try { await t.cyc(); } finally { sql.Transaction.prototype.begin = begin; }
    assert.strictEqual((await t.raws(fast.ids[0])).length, 1);
    assert.strictEqual((await t.raws(slow.ids[0])).length, 0);
    assert.strictEqual(slow.f.hits, 1);
    assert.strictEqual(t.engine.pendingCount, 1, 'the late answer is waiting, untouched by the cleanup of the cycle it missed');
    slow.f.setMode('hang');   // the next collection of it will not finish in time either
    await t.direct.request().query(`UPDATE source SET timeout_ms = 500 WHERE id = ${slow.src}`);
    await t.cyc();
    const rows = await t.raws(slow.ids[0]);
    assert.ok(rows.length >= 1 && rows[0].quality === 0, 'stored by the next cycle');
    await t.cyc();
    assert.strictEqual((await t.raws(slow.ids[0])).filter(r => r.quality === 0).length, 1, 'once');

    // buffer_max 0: an answer that arrives after the snapshot of a cycle without the store is not kept either
    await sleep(900);
    await t.direct.request().query("UPDATE setting SET value = '0' WHERE [key] = 'buffer_max'");
    await t.direct.request().query(`UPDATE source SET timeout_ms = 8000 WHERE id = ${slow.src}`);
    slow.f.setMode('ok');
    await t.cyc();
    slow.f.setMode('slow');
    await t.px.down();
    await t.cyc();
    await sleep(600);   // the slow answer has arrived by now
    assert.strictEqual(t.engine.pendingCount, 0);
    assert.ok(t.engine.health.buffer.dropped_results >= 2, 'counted');
    await t.px.up();
  } finally { await t.close(); }
});

test('T-BUF: a stop does not start working through a backlog; a kept result holds only its own signals', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('buf_stop');
  try {
    const a = await t.mk('a'); const b = await t.mk('b');
    await t.cyc();
    await t.px.down();
    for (let i = 0; i < 4; i++) await t.cyc();
    assert.strictEqual(t.engine.health.buffer.held, 8);
    await t.px.up();
    // the stop arrives while the first signal's transaction of the catch-up cycle is running
    const begin = sql.Transaction.prototype.begin; let slowed = 0;
    sql.Transaction.prototype.begin = async function (...args) { if (!slowed++) await sleep(400); return begin.apply(this, args); };
    assert.ok(t.engine.pendingKeys.length === 8 && t.engine.pendingKeys.every(k => k === 1), 'each kept result holds the keys of its own source\'s signals, not of every signal');
    try {
      const cycle = t.engine.runCycle();
      await sleep(150);
      const stopping = t.engine.stop();
      await cycle; await stopping;
    } finally { sql.Transaction.prototype.begin = begin; }
    const n = [(await t.raws(a.ids[0])).length, (await t.raws(b.ids[0])).length].sort();
    assert.deepStrictEqual(n, [1, 5], 'the transaction in progress finished; the other backlog was not started');
    assert.ok(t.engine.pendingCount >= 4, `and is still waiting, to be reported as dropped by the stop (${t.engine.pendingCount})`);
  } finally { await t.close(); }
});

test('T-BUF: an open held back for a backlog survives a commit whose answer was lost', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('buf_carry');
  try {
    const a = await t.mk('a');
    await t.cyc(); await t.cyc();
    await t.px.down();
    a.f.setMode('down500');
    for (let i = 0; i < 505; i++) await t.cyc();   // Red from the third on, and still Red at the end
    await t.px.up();
    // the first part commits (the alert is open, its notification held back for the rest) — and the answer is lost
    const commit = sql.Transaction.prototype.commit; let lost = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost) { lost = true; throw DOWN(); } return r; };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(lost);
    assert.deepStrictEqual((await q(t.direct, `SELECT status, notify_count FROM alert WHERE signal_id = ${a.ids[0]}`)).map(x => [x.status, x.notify_count]), [['open', 0]]);
    assert.deepStrictEqual(t.notes(), [], 'nothing yet: the backlog is only partly applied');
    await t.cyc();
    const open = t.notes().filter(n => n.kind === 'alert_open');
    assert.deepStrictEqual(open.map(n => [n.signal, n.late]), [['a-up', true]], 'sent once the signal has caught up, although the retry no longer saw the transition');
    await t.cyc();
    assert.strictEqual(t.notes().filter(n => n.kind === 'alert_open').length, 1);
  } finally { await t.close(); }
});
