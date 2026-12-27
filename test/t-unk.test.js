'use strict';
// T-UNK: a signal nothing could be found out about for longer than its rule allows has an alert of its own ('unknown'),
// apart from the alert for a Red: when it opens, what ends it, what a hold does with it, and that a notification which
// had to wait (results kept through an outage, a hold) is told once, or never when it is history by then.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sql, skipNoDb, freshDb, startApp, client, catIds, dbEnv, sleep } = require('./helpers');
const { dbConfig, connect, migrate, migrationFiles } = require('../src/server/db');
const { endedBy } = require('../src/server/alerts');
const { collect: diagnose } = require('../src/server/diagnostics');
const reads = require('../src/server/reads');
const { createFakeTarget } = require('../tools/fake-target');

const MIN = 60e3; const HOUR = 60 * MIN;

// an application on a clock of the test's own (a day ago at first), signals on fake targets, a cycle a minute
async function setup(name, over = {}) {
  const pool = await freshDb(name); const fakes = []; const dirs = [];
  const t = { pool, clock: Math.floor(Date.now() / HOUR) * HOUR - 24 * HOUR };
  const opt = { now: () => new Date(t.clock), ...over };
  const start = async () => { t.app = await startApp(pool, opt); dirs.push(t.app.logDir); };
  await start();
  let c = t.c = await client(t.app.base); const cats = await catIds(c);
  t.q = async text => (await pool.request().query(text)).recordset;
  // a signal on a source and a target of its own; one failed collection makes it unknown. high: its value `queue` is judged
  // (Amber from 10, Red from 20)
  t.signal = async (label, { high = false, rule = {}, source = {}, ...more } = {}) => {
    const f = createFakeTarget(); const port = await f.listen(); fakes.push(f);
    const src = (await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: label, interval_s: 60, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health`, values: { queue: 'body.queue' } }, ...source })).id;
    const target_id = (await c.post('/api/v1/admin/targets', { name: `t-${label}` })).id;
    const { id } = await c.post('/api/v1/admin/signals', { name: label, category_id: cats.app, target_id, metric: high ? 'queue' : 'up', source_id: src, ...more });
    await c.post('/api/v1/admin/policies', { signal_id: id, ...(high ? { direction: 'high', amber_on: 10, red_on: 20 } : { direction: 'low', red_on: 0 }), enter_n: 1, ...rule });
    return { id, f, src, target_id, name: label };
  };
  t.run = async (n = 1, step = MIN) => { for (let i = 0; i < n; i++) { t.last = await t.app.engine.runCycle(); t.clock += step; } };
  t.restart = async () => { await t.app.close(); await start(); c = t.c = await client(t.app.base); };
  t.state = async s => (await t.q(`SELECT state FROM signal_state WHERE signal_id = ${s.id}`))[0].state;
  t.alerts = async s => (await t.q(`SELECT severity, status, resolved_reason, notify_held FROM alert WHERE signal_id = ${s.id} ORDER BY id`)).map(x => [x.severity, x.status, x.resolved_reason, x.notify_held && 'held'].filter(Boolean).join(':'));
  // what the channel was told, all starts together
  t.told = s => dirs.flatMap(d => { const f = path.join(d, 'alerts.log'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []; }).filter(n => !s || n.signal === s.name);
  t.words = s => t.told(s).map(n => [n.kind === 'alert_open' ? 'open' : 'end', n.severity, n.resolved_reason, n.late && 'late'].filter(Boolean).join(':'));
  t.self = async () => (await t.q("SELECT st.state FROM signal_state st JOIN signal s ON s.id = st.signal_id JOIN signal_category k ON k.id = s.category_id WHERE k.code = 'platform' ORDER BY s.id"))[0].state;
  t.hold = (s, why) => c.put(`/api/v1/admin/signals/${s.id}`, { hold_reason: why });
  // an alert whose opening nobody has been told of (what an engine that stopped in the middle of a backlog leaves)
  t.untell = s => t.q(`DELETE o FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.signal_id = ${s.id} AND a.status = 'open'; UPDATE alert SET notify_held = 1, notify_count = 0, last_channel_result = NULL WHERE signal_id = ${s.id} AND status = 'open'`);
  t.close = async () => { await t.app.close(); for (const f of fakes) await f.close(); await pool.close(); };
  return t;
}

test('endedBy: the table of what ends an alert', () => {
  const row = sev => ['green', 'amber', 'red', 'gray'].map(to => endedBy(sev, to));
  assert.deepStrictEqual(row('red'), ['recovered', null, null, null]);
  assert.deepStrictEqual(row('unknown'), ['observed_again', 'observed_again', 'turned_red', null]);
});

test('T-UNK: one alert per signal once its time is over, to the cycle; nothing for a signal nobody measures, without the rule, or switched off; the platform stays what it is', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk');
  try {
    const a = await t.signal('a'); const b = await t.signal('b', { rule: { gray_escalate_s: 300 } }); const never = await t.signal('never', { rule: { gray_escalate_s: 0 } });
    const none = await t.signal('none', { source_id: null }); const off = await t.signal('off');
    await t.run(3); assert.deepStrictEqual(await Promise.all([a, b, never, off].map(t.state)), ['green', 'green', 'green', 'green']);
    for (const s of [a, b, never, off]) s.f.setMode('auth');
    const since = t.clock; await t.run(1); assert.strictEqual(await t.state(a), 'gray');
    await t.run(4); assert.deepStrictEqual([await t.alerts(a), await t.alerts(b)], [[], []], '240 s');
    await t.run(1); assert.deepStrictEqual([await t.alerts(a), await t.alerts(b)], [[], ['unknown:open']], '300 s: each by its own rule');
    await t.c.put(`/api/v1/admin/signals/${off.id}`, { enabled: false });
    await t.run(9); assert.deepStrictEqual(await t.alerts(a), [], '840 s');
    assert.strictEqual(t.last.escalated, 1);
    const at = t.clock; await t.run(1); assert.strictEqual(at - since, 900e3);
    assert.deepStrictEqual(await t.alerts(a), ['unknown:open'], '900 s');
    assert.strictEqual(t.last.escalated, 2);
    await t.run(20);
    assert.deepStrictEqual(await Promise.all([a, b, never, none, off].map(t.alerts)), [['unknown:open'], ['unknown:open'], [], [], []], 'one each, however long it lasts');
    assert.strictEqual(await t.self(), 'green', 'that a target cannot be asked is not a failure of the platform');
    // what is told, and what the screens read
    assert.deepStrictEqual(t.words(), ['open:unknown', 'open:unknown']);
    const n = t.told(a)[0];
    assert.deepStrictEqual([n.state, n.reason_code, n.value, n.last_value, n.at_utc, n.since_utc, n.last_ok_utc], ['gray', 'http_auth', null, 1, new Date(at).toISOString(), new Date(since).toISOString(), new Date(since - MIN).toISOString()]);
    assert.deepStrictEqual([n.target, n.rule.gray_escalate_s, n.rule.red_on], ['t-a', 900, 0]);
    const row = (await t.c.get('/api/v1/alerts?status=active')).find(x => x.signal_id === a.id);
    assert.deepStrictEqual([row.severity, row.status, row.reason_code, 'opened_json' in row], ['unknown', 'open', 'http_auth', false]);
    const one = await t.c.get(`/api/v1/alerts/${row.id}`);
    assert.deepStrictEqual([one.opened.since_utc, one.opened.last_value, one.opened.value, one.opened.rule.gray_escalate_s, one.previous], [new Date(since).toISOString(), 1, null, 900, null]);
    assert.strictEqual((await t.c.get('/api/v1/signals')).find(x => x.id === a.id).alert.severity, 'unknown');
    // a name that is changed later does not change what the alert said, nor what is told of its end
    await t.c.put(`/api/v1/admin/signals/${a.id}`, { name: 'a2' });
    assert.strictEqual((await t.c.get(`/api/v1/alerts/${row.id}`)).opened.signal, 'a');
    await t.c.put(`/api/v1/admin/signals/${a.id}`, { enabled: false }); await t.run(1);
    const end = t.told(a)[1]; assert.deepStrictEqual([end.kind, end.resolved_reason, end.target, 'value' in end], ['alert_resolved', 'signal_disabled', 't-a', false]);
  } finally { await t.close(); }
});

test('T-UNK: what ends it — Green, Amber, Red (an alert of its own that names it); a Red alert goes on when nothing is known any more; the report counts Red alerts only', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_end');
  try {
    const mk = x => t.signal(x, { high: true, rule: { enter_n: 3 } }); const g = await mk('g'); const m = await mk('m'); const r = await mk('r'); const all = [g, m, r];
    await t.run(3); for (const s of all) s.f.setMode('auth');
    await t.run(18); assert.deepStrictEqual(await Promise.all(all.map(t.alerts)), [['unknown:open'], ['unknown:open'], ['unknown:open']]);
    const [{ id: was }] = await t.q(`SELECT id FROM alert WHERE signal_id = ${r.id}`);
    await t.c.post(`/api/v1/alerts/${was}/take`, {});
    g.f.setMode('ok', 5); m.f.setMode('ok', 15); r.f.setMode('ok', 25);
    await t.run(1); assert.deepStrictEqual(await Promise.all(all.map(t.state)), ['gray', 'gray', 'gray'], 'one sample decides nothing');
    await t.run(3);
    assert.deepStrictEqual(await Promise.all(all.map(t.state)), ['green', 'amber', 'red']);
    assert.deepStrictEqual(await Promise.all(all.map(t.alerts)), [['unknown:resolved:observed_again'], ['unknown:resolved:observed_again'], ['unknown:resolved:turned_red', 'red:open']]);
    assert.deepStrictEqual(t.words(g), ['open:unknown', 'end:unknown:observed_again']);
    assert.deepStrictEqual(t.words(r), ['open:unknown', 'end:unknown:turned_red', 'open:red']);
    const end = t.told(m)[1]; const red = t.told(r)[2];
    assert.deepStrictEqual([end.state, end.value, end.opened_utc], ['amber', 15, t.told(m)[0].at_utc]);
    assert.deepStrictEqual([red.state, red.value], ['red', 25]);
    const one = await t.c.get(`/api/v1/alerts/${red.alert_id}`);
    assert.deepStrictEqual([one.assignee, one.previous.id, one.previous.severity, one.previous.assignee, one.previous.resolved_reason], [null, was, 'unknown', 'admin', 'turned_red'], 'the Red is not taken by whoever had the unknown; who it was is there');
    // Red, and then nothing is known: the trouble is not known to be over, and there is one alert for it already
    r.f.setMode('auth'); await t.run(20);
    assert.deepStrictEqual([await t.state(r), await t.alerts(r)], ['gray', ['unknown:resolved:turned_red', 'red:open']]);
    r.f.setMode('ok', 5); await t.run(2);
    assert.deepStrictEqual((await t.alerts(r))[1], 'red:resolved:recovered');
    // the month's report: alerts are Red alerts, as before
    const months = [...new Set([t.clock - 2 * HOUR, t.clock].map(x => new Date(x + 9 * HOUR).toISOString().slice(0, 7)))];
    const sum = { new_alerts: 0, recovered_alerts: 0, ended_other: 0 };
    for (const mo of months) for (const s of (await reads.monthly(t.pool, mo)).signals) if (all.some(x => x.id === (s.signal_id ?? s.id))) for (const k of Object.keys(sum)) sum[k] += s[k];
    assert.deepStrictEqual(sum, { new_alerts: 1, recovered_alerts: 1, ended_other: 0 });
  } finally { await t.close(); }
});

test('T-UNK: under a hold nothing is told; at its end a Red is told at once, an unknown when its time is over again', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('unk_hold');
  try {
    const mk = x => t.signal(x, { high: true });
    // unknown with an alert when the hold begins; what it becomes meanwhile: Green, Amber, Red, still unknown
    const g = await mk('g'); const m = await mk('m'); const r = await mk('r'); const u = await mk('u'); const all = [g, m, r, u];
    // and one whose time was not over yet when the hold began
    const young = await mk('young');
    // and one that is Red under the hold because its target answers with a failure
    const fails = await mk('fails'); fails.f.setMode('ok', 5);
    await t.run(3); for (const s of all) s.f.setMode('auth');
    await t.run(17); young.f.setMode('auth'); await t.run(5);
    for (const s of [...all, young, fails]) await t.hold(s, 'work');
    fails.f.setMode('down500');
    await t.run(2);
    g.f.setMode('ok', 5); m.f.setMode('ok', 15); r.f.setMode('ok', 25);
    await t.run(20);
    assert.deepStrictEqual(await Promise.all([...all, young].map(t.alerts)),
      [['unknown:resolved:observed_again'], ['unknown:resolved:observed_again'], ['unknown:resolved:observed_again'], ['unknown:open'], []], 'closed by what it became, also under the hold; nothing opens under it');
    for (const s of [...all, young, fails]) await t.hold(s, null);
    await t.run(1);
    const failed = t.told(fails)[0]; assert.deepStrictEqual([failed.state, failed.reason_code, failed.value, failed.last_value], ['red', 'http_5xx', null, 5], 'the value read last is not what it is Red for');
    assert.deepStrictEqual(await Promise.all([...all, young].map(t.alerts)),
      [['unknown:resolved:observed_again'], ['unknown:resolved:observed_again'], ['unknown:resolved:observed_again', 'red:open'], ['unknown:resolved:hold_ended'], []]);
    await t.run(14); assert.deepStrictEqual([(await t.alerts(u)).length, await t.alerts(young)], [1, []], 'counted from the end of the hold');
    await t.run(1); assert.deepStrictEqual([(await t.alerts(u))[1], await t.alerts(young)], ['unknown:open', ['unknown:open']]);
    assert.deepStrictEqual(await Promise.all([...all, young].map(s => t.words(s))),
      [['open:unknown'], ['open:unknown'], ['open:unknown', 'open:red'], ['open:unknown', 'open:unknown'], ['open:unknown']], 'the ends under the hold are not told');
  } finally { await t.close(); }
});

test('T-UNK: a hold, a switch-off, another meaning or the rule taken off, saved while the cycle is collecting: nothing opens in that cycle', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_mid');
  try {
    const held = await t.signal('held'); const off = await t.signal('off'); const other = await t.signal('other'); const plain = await t.signal('plain'); const never = await t.signal('never');
    const rule = (await t.c.get('/api/v1/admin/policies')).find(p => p.signal_id === never.id);
    const slow = await t.signal('slow');
    await t.run(3); for (const s of [held, off, other, plain, never]) s.f.setMode('auth');
    await t.run(15); assert.deepStrictEqual(await Promise.all([held, off, other, plain, never].map(t.alerts)), [[], [], [], [], []]);
    slow.f.setMode('hang');   // the cycle waits a second for this one
    const cycle = t.run(1); await sleep(400);
    await t.hold(held, 'work'); await t.c.put(`/api/v1/admin/signals/${off.id}`, { enabled: false }); await t.c.put(`/api/v1/admin/signals/${other.id}`, { metric: 'status_ok' }); await t.c.put(`/api/v1/admin/policies/${rule.id}`, { gray_escalate_s: 0 });
    await cycle;
    assert.deepStrictEqual(await Promise.all([held, off, other, never, plain].map(t.alerts)), [[], [], [], [], ['unknown:open']]);
    assert.strictEqual(t.last.save_failed, 0);
    await t.run(2);
    assert.deepStrictEqual(await Promise.all([held, off, other, never].map(t.alerts)), [[], [], [], []]);
  } finally { await t.close(); }
});

test('T-UNK: 120 signals lost at once, and the answer to a commit with them: 120 alerts, told once each', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('unk_many');
  try {
    const a = await t.signal('a');
    await t.q(`DECLARE @i int = 1; WHILE @i < 120 BEGIN
      INSERT target (name) VALUES (CONCAT(N'x', @i)); DECLARE @t int = SCOPE_IDENTITY();
      INSERT signal (name, category_id, target_id, metric, source_id) SELECT CONCAT(N'x', @i), category_id, @t, metric, source_id FROM signal WHERE id = ${a.id};
      SET @i += 1; END`);
    await t.run(3); a.f.setMode('auth'); await t.run(15);
    const n = async () => (await t.q("SELECT COUNT(*) AS n, COUNT(DISTINCT signal_id) AS s FROM alert WHERE severity = 'unknown'"))[0];
    assert.deepStrictEqual(await n(), { n: 0, s: 0 });
    // of the first commits of the cycle that opens them, three are done and their answer is lost
    const commit = sql.Transaction.prototype.commit; let lost = 0;
    sql.Transaction.prototype.commit = async function (...x) { await commit.apply(this, x); if (lost < 3) { lost++; throw Object.assign(new Error('socket hang up'), { code: 'ESOCKET' }); } };
    try { await t.run(1); } finally { sql.Transaction.prototype.commit = commit; }
    assert.ok(lost > 0);
    await t.run(2);
    assert.deepStrictEqual(await n(), { n: 120, s: 120 });
    assert.strictEqual(t.told().length, 120); assert.strictEqual(new Set(t.told().map(x => x.signal)).size, 120);
    a.f.setMode('ok'); await t.run(2);
    assert.strictEqual((await t.q("SELECT COUNT(*) AS n FROM alert WHERE resolved_reason = 'observed_again'"))[0].n, 120);
  } finally { await t.close(); }
});

test('T-UNK: an opening that was kept back is told by the next result that does not lead to Green, and never when the alert ends before that', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_late');
  try {
    const stays = await t.signal('stays', { rule: { gray_escalate_s: 0 } }); const back = await t.signal('back'); const both = [stays, back];
    await t.run(3); for (const s of both) s.f.setMode('down500');
    await t.run(3); assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open'], ['red:open']]);
    for (const s of both) await t.untell(s);
    const before = t.told().length;
    back.f.setMode('ok'); await t.run(1);
    assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open'], ['red:open:held']], 'one good sample: the next one decides');
    assert.deepStrictEqual(t.words(stays).slice(1), ['open:red:late']);
    await t.run(1); assert.deepStrictEqual(await t.alerts(back), ['red:resolved:recovered:held']);
    await t.run(3);
    assert.strictEqual(t.told().length, before + 1, 'opened and over before anybody was told: history');
    assert.deepStrictEqual(await t.q(`SELECT o.kind FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.signal_id = ${back.id}`), [], 'nor is there anything in the queue about it');
    const late = t.told(stays)[1]; const first = t.told(stays)[0];
    assert.deepStrictEqual([late.at_utc, late.signal, late.reason_code, late.value], [first.at_utc, 'stays', first.reason_code, first.value], 'as of when it opened');
  } finally { await t.close(); }
});

test('T-UNK: kept back over a restart: a call that does not come back tells it when the next one is due; where nothing is asked at all, the time does', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_quiet', { budgetMs: 100 });
  try {
    const more = { source: { timeout_ms: 30000 }, rule: { gray_escalate_s: 0 } }; const hangs = await t.signal('hangs', more); const s = await t.signal('s', more); const both = [hangs, s];
    await t.run(3); for (const x of both) x.f.setMode('down500');
    await t.run(3); assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open'], ['red:open']]);
    for (const x of both) await t.untell(x);
    hangs.f.setMode('hang'); await t.q(`UPDATE source SET source_type = 'of_a_later_version' WHERE id = ${s.src}`);
    await t.restart(); await t.run(1);
    assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open:held'], ['red:open:held']], 'nothing is known yet');
    await t.run(1); assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open'], ['red:open:held']]);
    await t.run(5); assert.deepStrictEqual(await t.alerts(s), ['red:open:held'], '300 s + the interval, from the start on');
    await t.run(1); assert.deepStrictEqual(await t.alerts(s), ['red:open']);
    await t.run(5); assert.deepStrictEqual(both.map(x => t.words(x)), [['open:red', 'open:red:late'], ['open:red', 'open:red:late']]);
  } finally { await t.close(); }
});

test('T-UNK: an opening that waits in the queue when a hold is saved goes out after it, not under it, and is not called stuck', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_queue');
  try {
    const s = await t.signal('s'); await t.run(3);
    const send = t.app.engine.alerts.send; const broken = on => { t.app.engine.alerts.send = on ? () => Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' })) : send; };
    s.f.setMode('down500'); broken(true); await t.run(3);
    assert.deepStrictEqual([await t.alerts(s), t.told().length], [['red:open'], 0]);
    const inQueue = async () => (await t.q("SELECT state, attempts FROM notify_outbox WHERE kind = 'alert_open'")).map(x => [x.state, x.attempts]);
    const waiting = await inQueue(); assert.deepStrictEqual(waiting.map(x => x[0]), ['pending']);
    broken(false); await t.hold(s, 'work');
    // the hold is saved and the engine has not had a cycle since: the queue is worked through all the same
    assert.strictEqual((await t.q(`SELECT hold_kind FROM signal_state WHERE signal_id = ${s.id}`))[0].hold_kind, null);
    t.clock += MIN; await t.app.engine.outbox.drain();
    assert.deepStrictEqual([t.told().length, await inQueue()], [0, waiting], 'the hold counts from when it is saved');
    s.f.setMode('auth'); await t.run(40);
    assert.deepStrictEqual([t.told().length, await inQueue()], [0, waiting], 'not an attempt either: it is as young as it was');
    // (days old: it is given up by how often it was tried, not by its age. And tried by a process that ended before it
    // could write down what came of it: under the hold that is not settled either)
    await t.q('UPDATE notify_outbox SET created_utc = DATEADD(hour, -72, SYSUTCDATETIME()), tried_utc = DATEADD(hour, -71, SYSUTCDATETIME())'); await t.run(1);
    assert.deepStrictEqual([t.told().length, await inQueue()], [0, waiting]);
    const d = await diagnose({ pool: t.pool, engine: t.app.engine });
    assert.deepStrictEqual([d.perf_db.outbox.pending, d.perf_db.outbox.held, d.perf_db.outbox.oldest_pending_s], [0, 1, null]);
    assert.ok(!JSON.stringify(d.verdict).includes('notify_stuck'), JSON.stringify(d.verdict));
    // it ends with the signal unknown: the Red alert goes on, and somebody has to hear of it
    await t.hold(s, null); await t.run(2);
    assert.deepStrictEqual([await t.alerts(s), t.words(s)], [['red:open'], ['open:red']]);
    // more of them than are read in one go: they do not stand in the way of the one behind them
    await t.q(`DECLARE @i int = 1; WHILE @i <= 201 BEGIN
      INSERT target (name) VALUES (CONCAT(N'h', @i)); DECLARE @t int = SCOPE_IDENTITY();
      INSERT signal (name, category_id, target_id, metric, hold_reason) SELECT CONCAT(N'h', IIF(@i = 201, 'last', CAST(@i AS varchar(4)))), category_id, @t, metric, IIF(@i = 201, NULL, N'work') FROM signal WHERE id = ${s.id}; DECLARE @s int = SCOPE_IDENTITY();
      INSERT signal_state (signal_id, state, gray_kind, since_utc, hold_kind) SELECT @s, IIF(@i = 201, 'red', 'gray'), IIF(@i = 201, NULL, 'hold'), SYSUTCDATETIME(), IIF(@i = 201, NULL, 'hold');
      INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES (CONCAT(@s, ':', @t, ':up'), @s, 'open', SYSUTCDATETIME()); DECLARE @a bigint = SCOPE_IDENTITY();
      INSERT notify_outbox (alert_id, kind, payload_json) SELECT @a, 'alert_open', CONCAT(N'{"kind":"alert_open","severity":"red","signal":"', name, N'"}') FROM signal WHERE id = @s;
      SET @i += 1; END`);
    const n = t.told().length; await t.app.engine.outbox.drain();
    assert.deepStrictEqual(t.told().slice(n).map(x => x.signal), ['hlast']);
  } finally { await t.close(); }
});

test('T-UNK: an upgrade marks what the stopped program was keeping back; it is told after the first cycle that has a result', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const name = 'mmp_t_unk_up';
  const m = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: 'master' }), { retries: 1 });
  await m.request().batch(`IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}] END; CREATE DATABASE [${name}]`);
  await m.close();
  const pool = await connect(dbConfig({ ...dbEnv(), MMP_DB_NAME: name }), { retries: 1 }); let app = null;
  const q = async text => (await pool.request().query(text)).recordset;
  try {
    const files = migrationFiles();
    await migrate(pool, { files: files.filter(f => Number(f.name.slice(0, 3)) <= 4), grants: false });
    // four Red signals with an open alert each: never told; told; in the queue; acknowledged once and open again
    await pool.request().batch(`
      INSERT target (name) VALUES (N'bare'), (N'told'), (N'queued'), (N'seen');
      INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) VALUES ('http_check', 'agentless', N'dead', N'{"url":"http://127.0.0.1:1/health"}', 1, 2000, 100, 1048576);
      INSERT signal (name, category_id, target_id, metric, source_id) SELECT name, (SELECT id FROM signal_category WHERE code = 'app'), id, 'up', (SELECT id FROM source) FROM target WHERE name IN (N'bare', N'told', N'queued', N'seen');
      INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, notify_count) SELECT CONCAT(id, ':', target_id, ':', metric), id, 'open', 'http_conn_refused', DATEADD(minute, -30, SYSUTCDATETIME()), IIF(name = N'told', 1, 0) FROM signal WHERE source_id IS NOT NULL;
      INSERT notify_outbox (alert_id, kind, payload_json, state) SELECT a.id, 'alert_open', N'{"kind":"alert_open","signal":"queued"}', 'pending' FROM alert a JOIN signal s ON s.id = a.signal_id WHERE s.name = N'queued';
      INSERT audit_log (actor, action, entity, entity_id) SELECT N'admin', 'ack', 'alert', CAST(a.id AS nvarchar(64)) FROM alert a JOIN signal s ON s.id = a.signal_id WHERE s.name = N'seen';
      INSERT signal_state (signal_id, state, since_utc, eval_key, last_quality) SELECT id, 'red', DATEADD(minute, -30, SYSUTCDATETIME()), CONCAT(id, ':', target_id, ':', metric, '#v', config_version), 'target_fail' FROM signal WHERE source_id IS NOT NULL;`);
    await migrate(pool, { files });
    const marks = async () => Object.fromEntries((await q('SELECT s.name, a.notify_held, a.severity, a.status, a.opened_json FROM alert a JOIN signal s ON s.id = a.signal_id WHERE s.source_id IS NOT NULL')).map(x => [x.name, [x.severity, x.status, x.notify_held, x.opened_json]]));
    assert.deepStrictEqual(await marks(), { bare: ['red', 'open', true, null], told: ['red', 'open', false, null], queued: ['red', 'open', false, null], seen: ['red', 'open', false, null] });
    app = await startApp(pool); await app.engine.runCycle({ force: true });
    const told = fs.readFileSync(path.join(app.logDir, 'alerts.log'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.deepStrictEqual(told.map(n => [n.kind, n.signal, n.severity, !!n.late]).sort((x, y) => (x[1] < y[1] ? -1 : 1)), [['alert_open', 'bare', 'red', true], ['alert_open', 'queued', 'red', false]]);
    assert.deepStrictEqual((await q('SELECT s.name FROM alert a JOIN signal s ON s.id = a.signal_id WHERE a.first_ack_utc IS NOT NULL')).map(x => x.name), ['seen']);
    assert.strictEqual((await marks()).bare[2], false);
    // an alert from before its facts were kept: the screens say what there is
    const one = await reads.alertOne(pool, (await q("SELECT a.id FROM alert a JOIN signal s ON s.id = a.signal_id WHERE s.name = N'told'"))[0].id); assert.deepStrictEqual([one.severity, one.opened, one.previous], ['red', null, null]);
  } finally { if (app) await app.close(); await pool.close(); }
});

test('T-UNK: what somebody has acknowledged once is not told as opened any more, also after the acknowledgement was taken back', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_seen');
  try {
    const queued = await t.signal('queued', { rule: { exit_n: 1 } }); const kept = await t.signal('kept'); const both = [queued, kept]; await t.run(3);
    const send = t.app.engine.alerts.send; t.app.engine.alerts.send = () => Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    for (const s of both) s.f.setMode('down500');
    await t.run(3); await t.untell(kept); t.app.engine.alerts.send = send;
    for (const s of both) {
      const [a] = await t.q(`SELECT id FROM alert WHERE signal_id = ${s.id}`);
      await t.c.post(`/api/v1/alerts/${a.id}/ack`, {}); const { ack_utc } = await t.c.get(`/api/v1/alerts/${a.id}`); await t.c.post(`/api/v1/alerts/${a.id}/unack`, { ack_utc });
    }
    assert.deepStrictEqual(await Promise.all(both.map(t.alerts)), [['red:open'], ['red:open:held']]);
    await t.run(5);
    assert.deepStrictEqual([t.told(), await t.q('SELECT state, last_result FROM notify_outbox')], [[], [{ state: 'skipped', last_result: 'obsolete' }]]);
    for (const s of both) s.f.setMode('ok');
    await t.run(4); assert.deepStrictEqual([await Promise.all(both.map(t.state)), t.told()], [['green', 'green'], []], 'nor its end');
  } finally { await t.close(); }
});

test('T-UNK: an opening waits while the engine has not caught up with what is saved: another meaning, or a result that could not be stored yet', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_behind', { budgetMs: 1000 });
  const query = sql.Request.prototype.query;
  try {
    const other = await t.signal('other'); const back = await t.signal('back', { rule: { exit_n: 1 }, source: { timeout_ms: 30000 } }); const both = [other, back];
    const old = await t.signal('old'); const asks = await t.signal('asks'); const near = await t.signal('near', { source_id: back.src, rule: { gray_escalate_s: 0, enter_n: 9 } }); await t.run(3);
    const send = t.app.engine.alerts.send; t.app.engine.alerts.send = () => Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    for (const s of [...both, old, asks]) s.f.setMode('down500');
    await t.run(3); t.app.engine.alerts.send = send;
    assert.deepStrictEqual([await Promise.all(both.map(t.alerts)), t.told()], [[['red:open'], ['red:open']], []]);
    // its meaning is changed, and the queue is worked through before the next cycle
    await t.c.put(`/api/v1/admin/signals/${other.id}`, { metric: 'status_ok' }); await t.hold(back, 'work');
    // (the state of one was written by a version that did not note what it was judged by: its alert's key says it)
    await t.q(`UPDATE signal_state SET eval_key = NULL WHERE signal_id = ${old.id}; SELECT 1 AS x`); await t.c.put(`/api/v1/admin/signals/${old.id}`, { metric: 'status_ok' });
    // (the source of another asks something else now: the same key, and still another meaning)
    const { config_json } = (await t.q(`SELECT config_json FROM source WHERE id = ${asks.src}`))[0]; const asked = JSON.parse(config_json);
    await t.c.put(`/api/v1/admin/sources/${asks.src}`, { config_json: { ...asked, url: `${asked.url}?of=another` } });
    t.clock += MIN; await t.app.engine.outbox.drain(); assert.deepStrictEqual(t.told(), []); await t.hold(back, null);
    // the good result of the other one cannot be stored in this cycle: it is kept, and may be what ends the alert
    back.f.setMode('ok'); t.clock += MIN;   // (what was found held is asked again after 30 seconds: it is due)
    sql.Request.prototype.query = function (text, ...x) { if (/^MERGE signal_state/.test(text) && this.parameters.id.value === back.id) return Promise.reject(Object.assign(new Error('lock'), { number: 1222, code: 'EREQUEST' })); return query.call(this, text, ...x); };
    const near1 = on => t.c.put(`/api/v1/admin/signals/${near.id}`, { enabled: on });
    try {
      await near1(false); await t.run(1, 10e3);
      assert.deepStrictEqual([t.last.save_failed, t.last.held, await t.alerts(back), t.told(back)], [1, 1, ['red:open'], []]);
      // another signal of the same source, switched off and on since, and the call for it does not come back: the kept result
      // is none of its own, and it does not wait for that
      back.f.setMode('hang'); await near1(true); await t.run(1, 10e3); assert.strictEqual(t.last.held, 1);
      await t.q(`INSERT alert (dedup_key, signal_id, status, opened_utc) VALUES ('${near.id}:${near.target_id}:up', ${near.id}, 'open', SYSUTCDATETIME()); INSERT notify_outbox (alert_id, kind, payload_json) VALUES (SCOPE_IDENTITY(), 'alert_open', N'{"kind":"alert_open","signal":"near"}'); SELECT 1 AS x`);
      await t.app.engine.outbox.drain(); assert.deepStrictEqual([t.words(near), t.told(back)], [['open:red'], []]);
    } finally { sql.Request.prototype.query = query; }
    await t.run(1);
    assert.deepStrictEqual([await t.alerts(back), (await t.alerts(other))[0], (await t.alerts(old))[0], (await t.alerts(asks))[0]], [['red:resolved:recovered'], 'red:resolved:key_changed', 'red:resolved:key_changed', 'red:resolved:config_changed']);
    assert.deepStrictEqual(t.told().filter(n => n.signal === 'back' || (['other', 'old'].includes(n.signal) && n.metric !== 'status_ok')), [], 'over before anybody was told');
    assert.deepStrictEqual(t.words(asks), ['open:red'], 'the one of now');
  } finally { sql.Request.prototype.query = query; await t.close(); }
});

test('T-UNK: from when it is counted: the return after an absence, also after a first cycle that wrote no heartbeat; with heartbeats that cannot be written, or are purged, it is not put off', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('unk_from');
  const query = sql.Request.prototype.query;
  try {
    // the platform ended between its first save of the signal and its first heartbeat, and was away for hours
    const a = await t.signal('a'); a.f.setMode('auth'); await t.run(1); assert.strictEqual(await t.state(a), 'gray');
    await t.q('DELETE FROM heartbeat'); t.clock += 10 * HOUR; await t.restart();
    await t.run(15); assert.deepStrictEqual(await t.alerts(a), []);
    await t.run(1); assert.deepStrictEqual(await t.alerts(a), ['unknown:open'], '900 s after the return');
    // heartbeats stop being written, with everything else going on: asked at 900 s, and from then on
    const b = await t.signal('b'); await t.run(3);
    sql.Request.prototype.query = function (text, ...x) { if (/INSERT heartbeat/.test(text)) return Promise.reject(Object.assign(new Error('full'), { number: 1105, code: 'EREQUEST' })); return query.call(this, text, ...x); };
    try { await t.run(12); b.f.setMode('auth'); await t.run(31); } finally { sql.Request.prototype.query = query; }
    assert.deepStrictEqual(await t.alerts(b), ['unknown:open']);
    // kept for a day, and a rule of two: that there is none from before it says nothing about an absence
    const c = await t.signal('c', { rule: { gray_escalate_s: 2 * 86400 } }); await t.run(3); c.f.setMode('auth'); const since = t.clock; await t.run(1);
    await t.q("UPDATE setting SET value = '1' WHERE [key] = 'heartbeat_days'; DELETE FROM heartbeat"); t.clock = since + 48 * HOUR;
    await t.pool.request().input('t', sql.DateTime2(3), new Date(since + 24 * HOUR - 20e3)).input('u', sql.DateTime2(3), new Date(since + 48 * HOUR - 10 * MIN))
      .query('INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (@t, 1, 1, 0, 0, @t, 1), (@u, 1, 1, 0, 0, @u, 1)');
    await t.restart(); await t.run(1); assert.deepStrictEqual(await t.alerts(c), ['unknown:open']);
    // the platform's own alert about that gap says by which rule it is one
    const own = (await t.q("SELECT TOP (1) reason_code, opened_json FROM alert WHERE reason_code = 'plat_heartbeat_gap' ORDER BY id DESC"))[0];
    assert.strictEqual(JSON.parse(own.opened_json).rule.red_on, 1);
  } finally { sql.Request.prototype.query = query; await t.close(); }
});

test('The queue lists trouble before what is not known, and the handover folds the two apart', async () => {
  const { sortActive, foldClosed } = await import('../src/web/alerts.mjs');
  const a = (id, severity, status, min, more = {}) => ({ id: String(id), severity, status, opened_utc: new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString(), ...more });
  const rows = [a(1, 'unknown', 'open', 0), a(2, 'red', 'ack', 1), a(3, 'red', 'open', 5), a(4, 'unknown', 'ack', 0), a(5, 'red', 'open', 3), a(6, 'unknown', 'open', 9)];
  assert.deepStrictEqual(sortActive(rows).map(x => x.id), ['5', '3', '1', '6', '2', '4'], 'not acknowledged first; in each the Red ones, the oldest first');
  const shut = (id, severity, min, why) => a(id, severity, 'resolved', min, { dedup_key: '1:1:up', resolved_utc: new Date(Date.UTC(2026, 0, 1, 0, min + 2)).toISOString(), resolved_reason: why, note_count: 0 });
  const out = foldClosed([shut(1, 'red', 0, 'recovered'), shut(2, 'unknown', 10, 'observed_again'), shut(3, 'red', 20, 'recovered'), shut(4, 'unknown', 30, 'observed_again'), shut(5, 'red', 40, 'recovered'), shut(6, 'unknown', 50, 'turned_red'), shut(7, 'unknown', 60, 'observed_again')]);
  assert.deepStrictEqual(out.map(e => (e.one ? e.one.id : e.many.map(x => x.id))), [['7', '4', '2'], '6', ['5', '3', '1']]);
});
