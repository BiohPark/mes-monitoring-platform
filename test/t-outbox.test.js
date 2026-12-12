'use strict';
// T-OUTBOX (S-34): a notification is a row written with the alert change; the sender works through the rows —
// each channel at least once, per alert in order, with back-off, nothing that no longer means anything.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sql, skipNoDb, freshDb, runtimeLogin, sleep } = require('./helpers');
const { createEngine } = require('../src/server/engine');
const { purge } = require('../src/server/retention');
const { createFakeTarget } = require('../tools/fake-target');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const one = async (pool, text) => (await q(pool, text))[0];
const DOWN = () => Object.assign(new Error('socket hang up'), { code: 'ESOCKET' });

async function setup(name) {
  const pool = await freshDb(name);
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-outbox-'));
  const events = [];
  const t = { pool, logDir, events, clock: Date.parse('2026-12-01T00:00:00Z'), targets: [], engines: [] };
  t.mkEngine = async () => { const e = createEngine({ pool, log: o => events.push(o), logDir, budgetMs: 3000, graceMs: 300, now: () => new Date(t.clock) }); await e.startup(); t.engines.push(e); return e; };
  t.engine = await t.mkEngine();
  const cat = (await one(pool, "SELECT id FROM signal_category WHERE code = 'app'")).id;
  // a signal on its own fake target; red(): three failing collections -> Red and an alert; green(): two good ones
  t.mk = async label => {
    const f = createFakeTarget(); const fp = await f.listen(); t.targets.push(f);
    const tid = (await one(pool, `INSERT target (name) OUTPUT inserted.id VALUES (N't-${label}')`)).id;
    const src = (await pool.request().input('c', sql.NVarChar(sql.MAX), JSON.stringify({ url: `http://127.0.0.1:${fp}/health` }))
      .query(`INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) OUTPUT inserted.id VALUES ('http_check', 'agentless', N'${label}', @c, 1, 2000, 100, 1048576)`)).recordset[0].id;
    const id = (await one(pool, `INSERT signal (name, category_id, target_id, metric, source_id) OUTPUT inserted.id VALUES (N'${label}', ${cat}, ${tid}, 'up', ${src})`)).id;
    return { f, id, src };
  };
  t.cyc = async (e = t.engine) => { t.clock += 1000; return e.runCycle({ force: true }); };
  t.red = async s => { s.f.setMode('down500'); for (let i = 0; i < 3; i++) await t.cyc(); };
  t.green = async s => { s.f.setMode('ok'); for (let i = 0; i < 2; i++) await t.cyc(); };
  t.rows = async id => q(pool, `SELECT o.id, o.kind, o.state, o.attempts, o.next_try_utc, o.sent_channels, o.last_result FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.signal_id = ${id} ORDER BY o.id`);
  t.alerts = async id => q(pool, `SELECT id, status, notify_count, last_channel_result FROM alert WHERE signal_id = ${id} ORDER BY id`);
  t.lines = (file = 'alerts.log') => { const f = path.join(logDir, file); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []; };
  // channel sends fail while `broken(channel, payload)` says so
  t.breakSend = (e, broken) => { const d = e.alerts.send; e.alerts.send = (ch, n) => (broken(ch, n) ? Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' })) : d(ch, n)); return () => { e.alerts.send = d; }; };
  t.close = async () => { for (const e of t.engines) await e.stop(); for (const f of t.targets) await f.close(); await pool.close(); };
  return t;
}

test('T-OUTBOX: the row is written with the alert; sent once with its notification id; a lost answer queues no second row', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('outbox');
  try {
    const a = await t.mk('a'); const b = await t.mk('b'); const c = await t.mk('c');
    await t.green(a);
    // the transaction that would open the alert fails for good: no alert, no row
    a.f.setMode('down500');
    await t.cyc(); await t.cyc();
    const commit = sql.Transaction.prototype.commit;
    sql.Transaction.prototype.commit = async function () { await this.rollback(); throw Object.assign(new Error('constraint'), { number: 547, code: 'EREQUEST' }); };
    try { await t.cyc(); } finally { sql.Transaction.prototype.commit = commit; }
    assert.deepStrictEqual([(await t.alerts(a.id)).length, (await t.rows(a.id)).length], [0, 0], 'neither exists without the other');
    // ... and when its commit happens but the answer is lost: the retry adds no second row
    let lost = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost) { lost = true; throw DOWN(); } return r; };
    try { await t.red(a); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(lost);
    const al = await t.alerts(a.id);
    assert.deepStrictEqual(al.map(x => [x.status, x.notify_count]), [['open', 1]]);
    const rows = await t.rows(a.id);
    assert.deepStrictEqual(rows.map(r => [r.kind, r.state, r.attempts]), [['alert_open', 'sent', 1]]);
    const lines = t.lines();
    assert.deepStrictEqual(lines.map(n => [n.kind, n.alert_id, n.notification_id, n.signal]), [['alert_open', String(al[0].id), String(rows[0].id), 'a']]);
    assert.match(al[0].last_channel_result, /^sent:log:ok/);
    // recovery: a second row, sent after the first
    await t.green(a);
    assert.deepStrictEqual((await t.rows(a.id)).map(r => [r.kind, r.state]), [['alert_open', 'sent'], ['alert_resolved', 'sent']]);
    assert.deepStrictEqual(t.lines().map(n => n.kind), ['alert_open', 'alert_resolved']);
    assert.strictEqual((await t.alerts(a.id))[0].notify_count, 1, 'a resolved does not count as a notification of the alert');

    // a send that worked but could not be recorded is sent again — with the same notification id — and counted once
    const query = sql.Request.prototype.query; let armed = false; let failed = 0;
    sql.Request.prototype.query = function (text, ...rest) { if (typeof text === 'string' && /UPDATE notify_outbox SET state/.test(text)) armed = true; return query.call(this, text, ...rest); };
    sql.Transaction.prototype.commit = async function () { if (armed && failed < 2) { failed++; armed = false; await this.rollback(); throw DOWN(); } armed = false; return commit.call(this); };
    try { await t.red(b); } finally { sql.Request.prototype.query = query; sql.Transaction.prototype.commit = commit; }
    assert.strictEqual(failed, 2, 'the record and its one retry');
    assert.deepStrictEqual((await t.rows(b.id)).map(r => r.state), ['pending'], 'sent but not recorded: still queued');
    await t.cyc();
    const bl = t.lines().filter(n => n.signal === 'b');
    assert.strictEqual(bl.length, 2, 'sent again');
    assert.strictEqual(bl[0].notification_id, bl[1].notification_id, 'the same notification: a receiver can tell');
    assert.deepStrictEqual((await t.alerts(b.id)).map(x => x.notify_count), [1]);
    assert.deepStrictEqual((await t.rows(b.id)).map(r => r.state), ['sent']);

    // sent, not recorded, and the alert is over before the queue is read again: the open counts as sent (it may be in
    // the file) and its resolved follows — an open in the file is never left without its end
    const d4 = await t.mk('d'); await t.green(d4);
    armed = false; failed = 0;
    sql.Request.prototype.query = function (text, ...rest) { if (typeof text === 'string' && /UPDATE notify_outbox SET state/.test(text)) armed = true; return query.call(this, text, ...rest); };
    sql.Transaction.prototype.commit = async function () { if (armed && failed < 2) { failed++; armed = false; await this.rollback(); throw DOWN(); } armed = false; return commit.call(this); };
    try { await t.red(d4); } finally { sql.Request.prototype.query = query; sql.Transaction.prototype.commit = commit; }
    assert.strictEqual(failed, 2);
    const drain = t.engine.outbox.drain; t.engine.outbox.drain = async () => {};
    await t.green(d4);
    t.engine.outbox.drain = drain;
    assert.deepStrictEqual((await t.rows(d4.id)).map(r => [r.kind, r.state]), [['alert_open', 'pending'], ['alert_resolved', 'pending']]);
    await t.cyc();
    assert.deepStrictEqual((await t.rows(d4.id)).map(r => [r.kind, r.state, r.last_result]), [['alert_open', 'sent', 'unconfirmed'], ['alert_resolved', 'sent', 'log:ok']]);
    assert.deepStrictEqual(t.lines().filter(n => n.signal === 'd').map(n => n.kind), ['alert_open', 'alert_resolved'], 'not sent a second time, and closed');
    assert.deepStrictEqual((await t.alerts(d4.id)).map(x => x.notify_count), [1]);

    // ... and a record that did commit but lost its answer is not applied twice by the retry
    await t.green(b);
    armed = false; let lostRec = 0;
    sql.Request.prototype.query = function (text, ...rest) { if (typeof text === 'string' && /UPDATE notify_outbox SET state/.test(text)) armed = true; return query.call(this, text, ...rest); };
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (armed && !lostRec) { lostRec++; armed = false; throw DOWN(); } armed = false; return r; };
    try { await t.red(b); } finally { sql.Request.prototype.query = query; sql.Transaction.prototype.commit = commit; }
    assert.strictEqual(lostRec, 1);
    const rb = (await t.rows(b.id)).pop();
    assert.deepStrictEqual([rb.kind, rb.state, rb.attempts], ['alert_open', 'sent', 1], 'one attempt');
    assert.strictEqual((await t.alerts(b.id)).pop().notify_count, 1, 'counted once');

    // one pass at a time: two calls while a slow send runs send each row once
    const d = t.engine.alerts.send; let sends = 0;
    const during = [];
    t.engine.alerts.send = async (ch, n) => { sends++; during.push(t.engine.outbox.drain(), t.engine.outbox.drain()); await sleep(150); return d(ch, n); };   // two more calls while this send runs
    c.f.setMode('down500');
    await t.cyc(); await t.cyc(); await t.cyc();
    await Promise.all(during);
    t.engine.alerts.send = d;
    assert.strictEqual(during.length, 2, 'the calls overlapped the send');
    assert.strictEqual(sends, 1);
    assert.strictEqual(t.lines().filter(n => n.signal === 'c').length, 1);
  } finally { await t.close(); }
});

test('T-OUTBOX: a failing channel is retried with back-off, counted once; newer notifications are not held up; 24 hours, then given up', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('outbox_retry');
  try {
    const a = await t.mk('a'); const b = await t.mk('b');
    await t.green(a);
    let restore = t.breakSend(t.engine, (ch, n) => n.signal === 'a');
    await t.red(a);
    let r = (await t.rows(a.id))[0];
    assert.deepStrictEqual([r.state, r.attempts, (await t.alerts(a.id))[0].notify_count], ['pending', 1, 0]);
    assert.strictEqual(r.next_try_utc.getTime(), t.clock + 30000, 'first retry after 30 s');
    assert.match(r.last_result, /log:failed:ENOSPC/);
    assert.ok(t.events.some(e => e.event === 'channel_failed'));
    t.clock += 10000; await t.cyc();
    assert.strictEqual((await t.rows(a.id))[0].attempts, 1, 'not before its time');
    // another signal's alert goes out although an older row is waiting
    await t.red(b);
    assert.deepStrictEqual((await t.rows(b.id)).map(x => x.state), ['sent'], 'a row in back-off does not hold up newer ones');
    t.clock += 31000; await t.cyc();
    r = (await t.rows(a.id))[0];
    assert.deepStrictEqual([r.state, r.attempts], ['pending', 2]);
    assert.ok(r.next_try_utc.getTime() - t.clock >= 59000, 'then 60 s');
    restore();
    t.clock += 61000; await t.cyc();
    assert.deepStrictEqual((await t.rows(a.id)).map(x => [x.state, x.attempts]), [['sent', 3]]);
    assert.deepStrictEqual((await t.alerts(a.id)).map(x => x.notify_count), [1]);
    assert.strictEqual(t.lines().filter(n => n.signal === 'a').length, 1);

    // a resolved never overtakes its open: both wait, and when the open no longer means anything neither is sent
    await t.green(a); await t.green(b);
    const before = t.lines().length;
    restore = t.breakSend(t.engine, (ch, n) => n.signal === 'a');
    await t.red(a);
    await t.green(a);   // recovered while its open is still waiting
    assert.deepStrictEqual((await t.rows(a.id)).slice(-2).map(x => [x.kind, x.state]), [['alert_open', 'pending'], ['alert_resolved', 'pending']], 'the resolved waits behind the open');
    restore();
    t.clock += 700e3; await t.cyc();
    assert.deepStrictEqual((await t.rows(a.id)).slice(-2).map(x => [x.kind, x.state, x.last_result]), [['alert_open', 'skipped', 'obsolete'], ['alert_resolved', 'skipped', 'obsolete']]);
    assert.strictEqual(t.lines().length, before, 'an alert nobody was told about is not announced as over');

    // a row that waited out a long stop untried is not given up unseen: it gets its attempt
    await t.green(b);
    await t.pool.request().query(`UPDATE signal SET enabled = 0 WHERE id = ${a.id}`);
    b.f.setMode('down500');
    await t.cyc(); await t.cyc();
    t.engine.outbox.drain = async () => {};   // the process ends before the queue is worked through
    await t.cyc();
    assert.deepStrictEqual((await t.rows(b.id)).slice(-1).map(x => [x.state, x.attempts]), [['pending', 0]]);
    await t.engine.stop();
    t.clock += 30 * 3600e3;
    t.engine = await t.mkEngine();
    assert.deepStrictEqual((await t.rows(b.id)).slice(-1).map(x => [x.state, x.attempts]), [['pending', 0]], 'a start sends nothing: the first cycle applies the holds of now first');
    await t.cyc();
    assert.deepStrictEqual((await t.rows(b.id)).slice(-1).map(x => [x.state, x.attempts]), [['sent', 1]], 'sent by the first cycle after the start, 30 hours later');
    await t.green(b);

    // given up after 24 hours, and said so; the alert keeps the outcome
    restore = t.breakSend(t.engine, () => true);
    await t.red(b);
    t.clock += 25 * 3600e3; await t.cyc();
    r = (await t.rows(b.id)).pop();
    assert.strictEqual(r.state, 'failed');
    assert.ok(t.events.some(e => e.event === 'notify_gave_up' && e.kind === 'alert_open'));
    assert.match((await t.alerts(b.id)).pop().last_channel_result, /^failed:/);
    restore();
  } finally { await t.close(); }
});

test('T-OUTBOX: an open that no longer means anything is not sent (acknowledged, held, no channel); two channels, one failing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('outbox_skip');
  try {
    const a = await t.mk('a'); const b = await t.mk('b'); const c = await t.mk('c'); const d = await t.mk('d');
    for (const s of [a, b, c, d]) s.f.setMode('ok');
    await t.cyc(); await t.cyc();
    let restore = t.breakSend(t.engine, () => true);
    await t.red(a); await t.red(b);
    // acknowledged while its notification is waiting
    const A = (await t.alerts(a.id))[0];
    assert.ok(await t.engine.alerts.ack(A.id, 'admin', new Date(t.clock)));
    // its signal held while its notification is waiting
    await t.pool.request().query(`UPDATE signal SET hold_reason = N'planned' WHERE id = ${b.id}`);
    restore();
    t.clock += 700e3; await t.cyc();
    assert.deepStrictEqual((await t.rows(a.id)).map(x => [x.state, x.last_result]), [['skipped', 'obsolete']]);
    assert.deepStrictEqual((await t.rows(b.id)).map(x => [x.state, x.last_result]), [['skipped', 'obsolete']]);
    assert.deepStrictEqual(t.lines(), []);
    assert.match((await t.alerts(a.id))[0].last_channel_result, /^skipped:obsolete/);

    // no channel is switched on: nothing is sent and nothing piles up
    await t.pool.request().query('UPDATE channel SET enabled = 0');
    await t.red(c);
    assert.deepStrictEqual((await t.rows(c.id)).map(x => [x.state, x.last_result]), [['skipped', 'no_channel']]);
    assert.deepStrictEqual((await t.alerts(c.id)).map(x => x.notify_count), [0]);

    // two channels, the second failing: the first has it (counted), the retry goes to the second only; when the alert
    // ends meanwhile, the open stops being retried and the resolved goes to both
    await t.pool.request().query(`UPDATE channel SET enabled = 1; INSERT channel (name, kind, config_json, enabled) VALUES ('second', 'log', '{"file":"second.log"}', 1)`);
    restore = t.breakSend(t.engine, ch => ch.name === 'second');
    await t.red(d);
    let r = (await t.rows(d.id))[0];
    const first = (await one(t.pool, "SELECT id FROM channel WHERE name = 'log'")).id;
    assert.deepStrictEqual([r.state, r.sent_channels, (await t.alerts(d.id))[0].notify_count], ['pending', String(first), 1], 'it has gone out: counted at the first channel');
    t.clock += 31000; await t.cyc();
    assert.strictEqual(t.lines().filter(n => n.signal === 'd').length, 1, 'the channel that has it does not get it again');
    assert.deepStrictEqual((await t.alerts(d.id)).map(x => x.notify_count), [1], 'and the alert is not counted again for the retry');
    restore();
    await t.green(d);
    t.clock += 700e3; await t.cyc();
    assert.deepStrictEqual((await t.rows(d.id)).map(x => [x.kind, x.state]), [['alert_open', 'skipped'], ['alert_resolved', 'sent']]);
    assert.deepStrictEqual(t.lines().filter(n => n.signal === 'd').map(n => n.kind), ['alert_open', 'alert_resolved']);
    assert.deepStrictEqual(t.lines('second.log').map(n => n.kind), ['alert_resolved']);
  } finally { await t.close(); }
});

test('T-OUTBOX: what a dead process left is sent by the next one; a bare open alert is queued once at start; a replaced engine sends nothing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('outbox_next');
  try {
    const a = await t.mk('a'); const b = await t.mk('b');
    await t.green(a); await t.green(b);
    await t.red(a);
    // the resolved is queued but cannot be sent before the process ends
    const restore = t.breakSend(t.engine, (ch, n) => n.kind === 'alert_resolved');
    await t.green(a);
    assert.deepStrictEqual((await t.rows(a.id)).map(x => [x.kind, x.state]), [['alert_open', 'sent'], ['alert_resolved', 'pending']]);
    restore();
    await t.engine.stop();
    // an alert opened without a notification row (its open was held back for a backlog when the process died), and one
    // whose notification ended unsent long ago (its row purged since): only the first is queued
    const bare = (await one(t.pool, `INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) OUTPUT inserted.id VALUES ('bare', ${b.id}, 'open', 'http_5xx', '2026-12-01T00:00:00')`)).id;
    await t.pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, last_channel_result) VALUES ('ended', ${b.id}, 'open', 'http_5xx', '2026-12-01T00:00:00', 'skipped:no_channel')`);
    t.clock += 700e3;
    const next = await t.mkEngine();   // start-up: requeue; the queue is worked through at the end of the first cycle
    assert.deepStrictEqual((await t.rows(a.id)).map(x => x.state), ['sent', 'pending'], 'nothing is sent from the start itself');
    await next.outbox.drain();
    assert.deepStrictEqual((await t.rows(a.id)).map(x => x.state), ['sent', 'sent'], 'the resolved left behind went out');
    const mine = t.lines().filter(n => n.alert_id === String(bare));
    assert.deepStrictEqual(mine.map(n => [n.kind, n.late]), [['alert_open', true]]);
    assert.strictEqual((await q(t.pool, "SELECT 1 AS x FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.dedup_key = 'ended'")).length, 0);
    assert.ok(t.events.some(e => e.event === 'alerts_requeued' && e.count === 1));
    const again = await t.mkEngine();   // a second engine starts on the database while the first still runs
    assert.strictEqual(t.lines().filter(n => n.alert_id === String(bare)).length, 1, 'once');

    // the older engine has been replaced: it finds out before it sends anything
    const lines = t.lines().length;
    await t.pool.request().input('a', sql.BigInt, bare).query("INSERT notify_outbox (alert_id, kind, payload_json) VALUES (@a, 'alert_resolved', '{\"kind\":\"alert_resolved\"}')");
    await next.outbox.drain();
    assert.strictEqual(t.lines().length, lines, 'nothing sent by the engine that no longer owns the database');
    assert.strictEqual(next.superseded, true);
    await again.outbox.drain();
    assert.strictEqual(t.lines().length, lines + 1, JSON.stringify([t.events.slice(-6), await q(t.pool, 'SELECT TOP 3 id, kind, state, last_result FROM notify_outbox ORDER BY id DESC')]));
  } finally { await t.close(); }
});

test('T-OUTBOX: done rows are purged after 30 days, pending ones never; the runtime login can do exactly that', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const sa = await freshDb('outbox_rt');
  const rt = await runtimeLogin('outbox_rt', 'ems_t_outbox_rt');
  const pool = await rt.pool();
  try {
    const sig = (await one(sa, 'SELECT TOP 1 id FROM signal')) || (await one(sa, "INSERT target (name) OUTPUT inserted.id VALUES (N'x')"));
    const al = (await one(pool, `INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES ('k', ${sig.id}, 'open', SYSUTCDATETIME())`)).id;
    const al2 = (await one(pool, `INSERT alert (dedup_key, signal_id, status, opened_utc) OUTPUT inserted.id VALUES ('k2', ${sig.id}, 'open', SYSUTCDATETIME())`)).id;
    await pool.request().query(`INSERT notify_outbox (alert_id, kind, payload_json, state, done_utc) VALUES (${al}, 'alert_open', '{}', 'sent', DATEADD(day, -31, SYSUTCDATETIME()));
      INSERT notify_outbox (alert_id, kind, payload_json, state, done_utc) VALUES (${al}, 'alert_resolved', '{}', 'skipped', DATEADD(day, -29, SYSUTCDATETIME()));
      INSERT notify_outbox (alert_id, kind, payload_json, created_utc) VALUES (${al2}, 'alert_open', '{}', DATEADD(day, -40, SYSUTCDATETIME()));
      UPDATE notify_outbox SET attempts = attempts + 1 WHERE alert_id = ${al2}`);
    // one of each kind per alert
    const dup = await pool.request().query(`INSERT notify_outbox (alert_id, kind, payload_json) VALUES (${al2}, 'alert_open', '{}')`).then(() => null, e => e);
    assert.ok(dup && (dup.number === 2601 || dup.number === 2627), 'a second row of the same kind for one alert is refused');
    const set = Object.fromEntries((await q(pool, 'SELECT [key], value FROM setting')).map(r => [r.key, r.value]));
    const out = await purge(pool, set, new Date());
    assert.strictEqual(out.notify_outbox, 1);
    assert.deepStrictEqual((await q(sa, 'SELECT kind, state FROM notify_outbox ORDER BY id')).map(r => `${r.kind}:${r.state}`), ['alert_resolved:skipped', 'alert_open:pending']);
    // still append-only where it must be
    for (const text of ["UPDATE audit_log SET actor = 'x'", 'DELETE FROM state_transition', 'DELETE FROM alert']) {
      const e = await pool.request().query(text).then(() => null, x => x);
      assert.strictEqual(e && e.number, 229, text);
    }
  } finally { await pool.close(); await sa.close(); }
});

test('T-OUTBOX: a start whose sweep for bare alerts failed tries again; a full batch of retries does not hold up the rows behind it', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('outbox_sweep');
  try {
    const a = await t.mk('a');
    await t.green(a);
    await t.engine.stop();
    const key = (await one(t.pool, `SELECT CONCAT(s.id, ':', s.target_id, ':', s.metric) AS k FROM signal s WHERE s.id = ${a.id}`)).k;
    const bare = (await one(t.pool, `INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) OUTPUT inserted.id VALUES ('${key}', ${a.id}, 'open', 'http_5xx', '2026-12-01T00:00:00')`)).id;
    const query = sql.Request.prototype.query; let hit = 0;
    sql.Request.prototype.query = function (text, ...rest) { if (typeof text === 'string' && /JOIN signal s ON s.id = a.signal_id JOIN target t/.test(text) && !hit) { hit++; return Promise.reject(Object.assign(new Error('deadlocked'), { number: 1205, code: 'EREQUEST' })); } return query.call(this, text, ...rest); };
    try { t.engine = await t.mkEngine(); } finally { sql.Request.prototype.query = query; }
    assert.strictEqual(hit, 1);
    assert.ok(t.events.some(e => e.event === 'alert_requeue_failed'));
    assert.strictEqual((await q(t.pool, `SELECT 1 AS x FROM notify_outbox WHERE alert_id = ${bare}`)).length, 0);
    a.f.setMode('down500');   // the signal stays as it is (two good results so far: one bad one changes nothing)
    await t.cyc();
    assert.ok(t.events.some(e => e.event === 'alerts_requeued' && e.count === 1), 'the sweep was made up for by the first cycle that could');
    assert.deepStrictEqual(t.lines().filter(n => n.alert_id === String(bare)).map(n => [n.kind, n.late]), [['alert_open', true]]);
    await t.engine.stop();

    // 201 notifications due, every send failing: all are tried in one drain (the 201st is not left for the next cycle)
    await t.pool.request().query(`DECLARE @i int = 0; WHILE @i < 201 BEGIN
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) VALUES (CONCAT('many-', @i), ${a.id}, 'open', 'http_5xx', '2026-12-01T00:00:00');
      INSERT notify_outbox (alert_id, kind, payload_json) VALUES (SCOPE_IDENTITY(), 'alert_open', '{"kind":"alert_open"}'); SET @i += 1; END`);
    const e2 = await t.mkEngine();
    const restore = t.breakSend(e2, () => true);
    await e2.outbox.drain();
    restore();
    const left = await q(t.pool, "SELECT o.attempts, COUNT(*) AS n FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.dedup_key LIKE 'many-%' GROUP BY o.attempts");
    assert.deepStrictEqual(left.map(x => [x.attempts, x.n]), [[1, 201]]);
  } finally { await t.close(); }
});
