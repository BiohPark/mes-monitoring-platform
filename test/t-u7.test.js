'use strict';
// U7: the time the platform was not there (switched off, or the machine asleep) is "unknown" in the history, not the state
// it left behind: a weekend switched off used to be a Green weekend in the monthly report.
const test = require('node:test');
const assert = require('node:assert');
const sql = require('mssql');
const reads = require('../src/server/reads');
const { finalize, createMaintenance } = require('../src/server/retention');
const { settings } = require('../src/server/engine');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const MIN = 60e3; const HOUR = 60 * MIN;

async function setup(name, ageH = 33, over = {}) {
  const pool = await freshDb(name); const fake = createFakeTarget(); const port = await fake.listen();
  const t = { pool, fake, clock: Math.floor(Date.now() / HOUR) * HOUR - ageH * HOUR, logs: () => t.app.logLines.map(x => JSON.parse(x)) };
  t.T0 = t.clock;
  const opt = { now: () => new Date(t.clock), ...over };
  t.app = await startApp(pool, opt);
  const c = t.c = await client(t.app.base); const cats = await catIds(c);
  t.source = async (over = {}) => (await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'src', interval_s: 60, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` }, ...over })).id;
  t.signal = async (source_id, name, over = {}) => {
    const target_id = (await c.post('/api/v1/admin/targets', { name: `t-${name}` })).id;
    const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id, metric: 'up', source_id, ...over });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0 });
    return s.id;
  };
  t.run = async (n, step = MIN) => { for (let i = 0; i < n; i++) { await t.app.engine.runCycle(); t.clock += step; } };
  t.restart = async () => { await t.app.close(); t.app = await startApp(pool, opt); };
  t.shown = async id => (await t.q(`SELECT at_utc, from_state, to_state, reason_code FROM state_transition WHERE signal_id = ${id} AND kind = 'shown' ORDER BY at_utc, id`)).map(x => [(+new Date(x.at_utc) - t.T0) / 1000, x.from_state, x.to_state, x.reason_code]);
  t.self = async () => (await pool.request().query("SELECT st.state FROM signal_state st JOIN signal s ON s.id = st.signal_id JOIN signal_category c ON c.id = s.category_id WHERE c.code = 'platform' ORDER BY s.id")).recordset.map(x => x.state);
  t.q = async text => (await pool.request().query(text)).recordset;
  t.alerts = async id => (await t.q(`SELECT severity, status, resolved_reason FROM alert WHERE signal_id = ${id} ORDER BY id`)).map(x => Object.values(x).filter(Boolean).join(':'));
  t.close = async () => { await t.app.close(); await fake.close(); await pool.close(); };
  return t;
}

for (const how of ['restarted', 'asleep']) {
  test(`${how}: from the last sample's limit to the return the state is unknown, in the report before and after the hours are closed`, { skip: skipNoDb, timeout: 180e3 }, async () => {
    const t = await setup(`u7${how[0]}`);
    try {
      const sig = await t.signal(await t.source(), 's'); const off0 = await t.signal(await t.source({ name: 'src2' }), 'norule', { stale_after_s: 0 });
      await t.run(11);                                  // samples at 0..600 s
      const green = (await t.shown(sig)).find(x => x[2] === 'green')[0];
      t.clock = t.T0 + 31.5 * HOUR;
      if (how === 'restarted') await t.restart();
      const back = (t.clock - t.T0) / 1000; await t.run(11);
      const stale = 600 + 60 + 300;
      for (const id of [sig, off0]) {                   // without a stale rule: the patience of the hourly seconds
        const h = (await t.shown(id)).filter(x => x[0] > green);
        assert.deepStrictEqual(h.map(x => x.slice(1)), [['green', 'gray', 'stale'], ['gray', 'green', null]], `signal ${id}`);
        assert.ok(Math.abs(h[0][0] - stale) < 2, `unknown from the limit on (${h[0][0]})`);
        assert.ok(h[1][0] >= back && h[1][0] <= back + 120, `and Green again after exit_n samples (${h[1][0]})`);
      }
      assert.deepStrictEqual(t.logs().filter(e => e.event === 'absence_recorded').map(e => e.count), [2]);
      // all of it lies in the month of T0, or the two months are added
      const months = [...new Set([t.T0, t.clock].map(x => new Date(x + 9 * HOUR).toISOString().slice(0, 7)))];
      const greenS = async () => { let n = 0; for (const m of months) n += ((await reads.monthly(t.pool, m)).signals.find(x => x.id === sig || x.signal_id === sig) || { seconds: {} }).seconds.green || 0; return n; };
      const before = await greenS(); await finalize(t.pool, { maxHours: 100 }); const after = await greenS();
      // (the last sample's hour counts to its end; the hour after it, before the real clock's now, has none — E1: an hour
      // not closed yet is read by the rule that closes it)
      const want = (stale - green) + (Math.ceil(t.clock / HOUR) * HOUR - t.T0) / 1000 - (await t.shown(sig)).pop()[0];
      for (const [w, n] of [['before', before], ['after', after]]) assert.ok(Math.abs(n - want) < 20, `${w} the hours are closed: ${n} s Green, not ${want}`);
      const first = (await t.q(`SELECT TOP (1) green_s, unknown_s FROM sample_hourly WHERE signal_id = ${sig} AND is_final = 1 ORDER BY hour_utc`))[0];
      assert.ok(first && Math.abs(first.green_s - (stale - green)) <= 2, `the hour it was switched off in: ${JSON.stringify(first)}`);
    } finally { await t.close(); }
  });
}

test('no absence: a short stop, ten minutes on an hourly source, heartbeats purged', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7n');
  try {
    const src = await t.source(); const sig = await t.signal(src, 's'); const quiet = await t.signal(await t.source({ name: 'hourly', interval_s: 3600 }), 'h', { stale_after_s: 0 });
    await t.run(5); const n = (await t.shown(sig)).length;
    t.clock += 5 * MIN; await t.restart(); await t.run(3);     // the last sample was not old yet
    assert.strictEqual((await t.shown(sig)).length, n);
    // ten minutes away, an hourly source: it is as it was
    t.clock += 10 * MIN; await t.run(3);
    assert.ok(!(await t.shown(quiet)).some(x => x[3] === 'stale'), 'an hourly signal misses nothing in ten minutes');
    // nothing answers for days while the engine looks on, no stale rule: heartbeats are there, and later purged
    await t.run(60);
    await t.pool.request().query(`UPDATE signal SET stale_after_s = 0; UPDATE source SET enabled = 1, interval_s = 86400 WHERE id = ${src}`);
    const k = (await t.shown(sig)).length;
    await t.pool.request().query(`UPDATE signal_state SET last_sample_utc = DATEADD(DAY, -9, last_sample_utc) WHERE signal_id = ${sig}`);
    await t.run(2);
    assert.strictEqual((await t.shown(sig)).length, k, 'no heartbeat is left from then: nothing is said');
  } finally { await t.close(); }
});

test('an hourly source after a weekend: the platform stays Green while the signal waits for its second sample; unknown before the absence keeps its time', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7e', 80);
  try {
    const sig = await t.signal(await t.source({ name: 'hourly', interval_s: 3600 }), 'h');
    await t.run(25, 5 * MIN);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    t.clock += 60 * HOUR; await t.run(1, 5 * MIN);
    assert.deepStrictEqual([(await stateOf(t.pool, sig)).state, (await stateOf(t.pool, sig)).last_reason_code], ['gray', 'awaiting_samples']);
    for (let i = 0; i < 11; i++) { if (i === 4) await t.restart(); await t.run(1, 5 * MIN); assert.ok(!(await t.self()).includes('red'), `the platform ${5 * (i + 1)} min after the return`); }
    await t.run(3, 5 * MIN);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    // unknown for too long before the absence: still so at once after it
    t.fake.setMode('auth'); await t.pool.request().query('UPDATE source SET interval_s = 300');
    await t.run(12, 5 * MIN); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open'], 'blind for an hour');
    t.clock += 5 * HOUR; await t.run(2, MIN); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open'], 'and still, five hours later: the same alert');
    // (nobody has been told by an alert yet: it is opened at once, not a quarter of an hour after the return)
    await t.q('DELETE notify_outbox; DELETE alert; SELECT 1 AS x'); await t.run(1, MIN); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open']);
    // the heartbeats from before it are purged one day, and MMP was there all the time since: then nothing says when it began
    // to be looked at, and it keeps its time
    await t.q("DELETE heartbeat; UPDATE setting SET value = '1' WHERE [key] = 'heartbeat_days'; SELECT 1 AS x"); t.clock += 30 * HOUR;
    await t.pool.request().input('f', sql.DateTime2(3), new Date(t.clock - 24 * HOUR + MIN)).input('l', sql.DateTime2(3), new Date(t.clock - MIN))
      .query('INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count) VALUES (@f, 1, 0, 0, 0, 0, @f, 1), (@l, 1, 0, 0, 0, 0, @f, 1)');
    await t.q('DELETE notify_outbox; DELETE alert; SELECT 1 AS x');
    await t.restart(); await t.run(2, MIN); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open'], 'and with those heartbeats purged');
    assert.ok(!(await t.self()).includes('red'));
  } finally { await t.close(); }
});

test('nothing kept while the database was away (buffer_max 0) and a second restart before a signal was judged: the gap is found all the same', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7b');
  try {
    const sig = await t.signal(await t.source(), 's');
    await t.run(11);
    // two hours without a heartbeat; then one start that wrote a heartbeat and never judged the signal
    t.clock += 2 * HOUR; const back = (t.clock - t.T0) / 1000;
    await t.pool.request().input('a', sql.DateTime2(3), new Date(t.clock)).query('INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count) VALUES (@a, 1, 0, 0, 0, 0, @a, 1)');
    t.clock += MIN; await t.run(3);
    const h = (await t.shown(sig)).slice(-2);
    assert.deepStrictEqual(h.map(x => x.slice(1)), [['green', 'gray', 'stale'], ['gray', 'green', null]]);
    assert.ok(Math.abs(h[0][0] - 960) < 2 && h[1][0] > back, JSON.stringify(h));
  } finally { await t.close(); }
});

test('without a stale rule, a last collection that failed and ran out before the platform left: unknown from its leaving', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7l', 80);
  try {
    const sig = await t.signal(await t.source({ interval_s: 3600 }), 's', { stale_after_s: 0 });
    await t.run(130); t.fake.setMode('auth'); await t.run(65); t.fake.setMode('ok');     // Green; then one failure, still Green
    const s = await stateOf(t.pool, sig); assert.deepStrictEqual([s.state, s.last_quality], ['green', 'collector_fail']);
    const k = (await t.shown(sig)).length;
    t.clock += 3 * MIN; await t.run(1); assert.strictEqual((await t.shown(sig)).length, k, 'a slow cycle is no absence');
    const left = (t.clock - t.T0) / 1000 - 60; await t.pool.request().query('UPDATE source SET interval_s = 1800');
    t.fake.setMode('auth'); t.clock += 60 * HOUR; await t.restart();
    await t.run(10); assert.deepStrictEqual(await t.alerts(sig), [], 'unknown for too long counts from the return');
    await t.run(8); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open'], 'and does count');
    const h = (await t.shown(sig)).slice(k);
    assert.deepStrictEqual(h.map(x => x.slice(1)), [['green', 'gray', 'stale']]); assert.ok(Math.abs(h[0][0] - left) < 2, `${h[0][0]}, not ${left}`);
  } finally { await t.close(); }
});

test('the last heartbeat before the absence cannot be read at the return: that cycle judges nothing, the next one says it', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7q', 80);
  try {
    const sig = await t.signal(await t.source({ interval_s: 3600 }), 's', { stale_after_s: 0 });
    await t.run(130); t.fake.setMode('auth'); await t.run(65); t.fake.setMode('ok');
    const k = (await t.shown(sig)).length; const beats = async () => (await t.q('SELECT COUNT(*) AS n FROM heartbeat'))[0].n;
    t.clock += 60 * HOUR; await t.restart(); const n = await beats();
    const request = t.pool.request; let failed = 0;
    t.pool.request = function () { const r = request.call(this); const query = r.query; r.query = function (q) { if (typeof q === 'string' && /^SELECT TOP \(1\) at_utc AS at FROM heartbeat/.test(q) && !failed++) return Promise.reject(new Error('no')); return query.apply(this, arguments); }; return r; };
    try { await t.app.engine.runCycle().catch(() => {}); } finally { t.pool.request = request; }
    assert.strictEqual(failed, 1); assert.strictEqual(await beats(), n);
    t.clock += MIN; await t.run(1);
    assert.deepStrictEqual((await t.shown(sig)).slice(k).map(x => x.slice(1)), [['green', 'gray', 'stale']]);
  } finally { await t.close(); }
});

test('a maintenance that is on at the return: the absence is shown before the hold, without an alert', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7h');
  try {
    const sig = await t.signal(await t.source(), 's');
    await t.run(11); const k = (await t.shown(sig)).length;
    t.clock = t.T0 + 20 * HOUR;
    await t.pool.request().input('s', sql.DateTime2(3), new Date(t.clock - HOUR)).input('e', sql.DateTime2(3), new Date(t.clock + HOUR)).input('i', sql.Int, sig)
      .query("INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, created_by) VALUES ('work', 'signal', @i, 'once', @s, @e, 'test')");
    await t.run(2);
    const h = (await t.shown(sig)).slice(k);
    assert.deepStrictEqual(h.map(x => [x[1], x[2]]), [['green', 'gray'], ['gray', 'gray']], JSON.stringify(h));
    assert.strictEqual(h[0][3], 'stale'); assert.ok(Math.abs(h[0][0] - 960) < 2);
    assert.strictEqual((await stateOf(t.pool, sig)).gray_kind, 'hold');
    assert.deepStrictEqual(await t.q(`SELECT id FROM alert WHERE signal_id = ${sig}`), []);
  } finally { await t.close(); }
});

test('a Red that a late answer brings as a maintenance starts is not shown without an alert', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7m', 33, { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 5000 }), 's');
    await t.pool.request().query('UPDATE rag_policy SET enter_n = 1');
    await t.run(3); await sleep(200); await t.run(1); const k = (await t.shown(sig)).length;
    t.fake.setMode('slow500'); await t.run(1); await sleep(900);   // it answers after the cycle, before the next one
    await t.pool.request().input('s', sql.DateTime2(3), new Date(t.clock)).input('e', sql.DateTime2(3), new Date(t.clock + HOUR)).input('i', sql.Int, sig)
      .query("INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, created_by) VALUES ('work', 'signal', @i, 'once', @s, @e, 'test')");
    t.clock += MIN; await t.run(1);
    assert.strictEqual((await stateOf(t.pool, sig)).raw_state, 'red');
    assert.deepStrictEqual((await t.shown(sig)).slice(k).map(x => [x[1], x[2]]), [['green', 'gray']]);
    assert.deepStrictEqual(await t.q(`SELECT id FROM alert WHERE signal_id = ${sig}`), []);
  } finally { await t.close(); }
});

test('a Red skipped like that hides nothing of the absence after it', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7o', 33, { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 5000 }), 's');
    await t.pool.request().query('UPDATE rag_policy SET enter_n = 1');
    await t.run(3); await sleep(200); await t.run(1); const k = (await t.shown(sig)).length;
    t.fake.setMode('slow500'); await t.run(1); await sleep(900); const red = (t.clock - t.T0) / 1000;
    t.clock += 20 * HOUR;
    await t.pool.request().input('s', sql.DateTime2(3), new Date(t.clock - HOUR)).input('e', sql.DateTime2(3), new Date(t.clock + HOUR)).input('i', sql.Int, sig)
      .query("INSERT maintenance_window (name, scope, scope_id, kind, start_utc, end_utc, created_by) VALUES ('work', 'signal', @i, 'once', @s, @e, 'test')");
    await t.run(1);
    const h = (await t.shown(sig)).slice(k);
    assert.deepStrictEqual(h.map(x => x.slice(1, 3)), [['green', 'gray'], ['gray', 'gray']], JSON.stringify(h));
    assert.strictEqual(h[0][3], 'stale'); assert.ok(Math.abs(h[0][0] - red - 360) < 2, `${h[0][0]}`);
  } finally { await t.close(); }
});

test('a clock behind the closed hours: judged from now on, nothing before now, no sample in them', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7k');
  try {
    const sig = await t.signal(await t.source(), 's', { stale_after_s: 0 });
    await t.run(11); const k = (await t.shown(sig)).length;
    t.clock += 5 * HOUR;
    await t.pool.request().input('v', new Date(t.clock + HOUR).toISOString()).query("UPDATE setting SET value = @v WHERE [key] = 'finalized_before_utc'; IF @@ROWCOUNT = 0 INSERT setting ([key], value) VALUES ('finalized_before_utc', @v)");
    const from = (t.clock - t.T0) / 1000; const raw = async () => (await t.q('SELECT COUNT(*) AS n FROM sample_raw'))[0].n; const n = await raw();
    await t.run(3);
    const h = (await t.shown(sig)).slice(k);
    assert.deepStrictEqual(h.map(x => x.slice(1, 3)), [['green', 'gray'], ['gray', 'green']]);
    assert.ok(h.every(x => x[0] >= from), 'the silence is said when it is found, not where it began');
    assert.deepStrictEqual([await raw(), (await t.q(`SELECT COUNT(*) AS n FROM late_samples WHERE signal_id = ${sig}`))[0].n], [n, 3]);
  } finally { await t.close(); }
});

test('hours may be closed once every signal has been written after a start or an absence, and only while the engine is cycling', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7g');
  try {
    const { engine } = t.app; const sig = await t.signal(await t.source(), 's');
    const block = on => t.pool.request().query(on ? `ALTER TABLE signal_state WITH NOCHECK ADD CONSTRAINT ck_no CHECK (signal_id <> ${sig} OR last_sample_utc IS NULL)` : 'ALTER TABLE signal_state DROP CONSTRAINT ck_no');
    assert.strictEqual(engine.settled(), false, 'before the first cycle');
    await block(true); await t.run(2); assert.strictEqual(engine.settled(), false, 'a signal could not be written');
    await block(false); await t.run(1); assert.strictEqual(engine.settled(), true);
    assert.strictEqual(engine.settled(Date.now() + 130e3), false, 'no cycle for two minutes');
    await block(true); await t.run(1); assert.strictEqual(engine.settled(), true, 'a failed write without an absence');
    engine.health.lastCycleMs -= 31 * HOUR; await t.run(1); assert.strictEqual(engine.settled(), false, 'back from an absence, not written yet');
    const at = Date.now() + 61 * MIN; engine.health.lastCycleMs = at; assert.strictEqual(engine.settled(at), true, 'not held up for good');
    engine.health.lastCycleMs = Date.now(); await block(false); await t.run(1); assert.strictEqual(engine.settled(), true);
  } finally { await t.close(); }
});

test('hours are closed only while the engine is cycling', { skip: skipNoDb }, async () => {
  const t = await setup('u7c');
  try {
    let ready = false; const tick = createMaintenance({ pool: t.pool, everyMs: 0, ready: () => ready });
    assert.deepStrictEqual(await tick(await settings(t.pool)), { skipped: 'no_cycle' });
    let n = 0; const slept = createMaintenance({ pool: t.pool, everyMs: 0, ready: () => n++ === 0 });
    assert.deepStrictEqual(await slept(await settings(t.pool)), { skipped: 'no_cycle' }, 'asleep between the two steps');
    await t.signal(await t.source(), 's'); await t.run(3);
    n = 0; assert.strictEqual((await finalize(t.pool, { ready: () => n++ < 2 })).hours, 2, 'asleep between two hours');
    ready = true; assert.notStrictEqual(((await tick(await settings(t.pool))) || {}).skipped, 'no_cycle');
  } finally { await t.close(); }
});

test('a folder is not a page: GET // and GET /assets/ answer the first page', { skip: skipNoDb }, async () => {
  const t = await setup('u7a');
  try {
    const first = await (await fetch(`${t.app.base}/`)).text();
    for (const p of ['//', '/assets/', '/vendor/']) { const r = await fetch(t.app.base + p); assert.deepStrictEqual([r.status, await r.text()], [200, first], p); }
  } finally { await t.close(); }
});

test('Red before and after the absence: one alert, unknown in between', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7r');
  try {
    t.fake.setMode('down500'); const sig = await t.signal(await t.source(), 's');
    await t.run(11);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    const alerts = () => t.q(`SELECT id, status, opened_utc FROM alert WHERE signal_id = ${sig}`);
    const before = await alerts(); assert.strictEqual(before.length, 1);
    t.clock = t.T0 + 20 * HOUR; await t.run(6);
    assert.deepStrictEqual((await t.shown(sig)).slice(-2).map(x => [x[1], x[2]]), [['red', 'gray'], ['gray', 'red']]);
    assert.deepStrictEqual(await alerts(), before);
  } finally { await t.close(); }
});

test('the first cycle back says it, also while the source has not answered yet', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u7w', 33, { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 5000 }), 's');
    await t.run(11); await sleep(200); await t.run(1); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    t.fake.setMode('slow'); t.clock = t.T0 + 20 * HOUR; await t.run(1);
    const last = (await t.shown(sig)).pop();
    assert.deepStrictEqual(last.slice(1), ['green', 'gray', 'stale']); assert.ok(last[0] > 900 && last[0] < 1200, `at ${last[0]} s`);
  } finally { await t.close(); }
});
