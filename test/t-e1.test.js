'use strict';
// E1: the machine's clock is set back (a wrong clock corrected), a second engine takes the database, a channel hangs —
// what is shown, reported and sent afterwards is still right.
const test = require('node:test');
const assert = require('node:assert');
const sql = require('mssql');
const reads = require('../src/server/reads');
const { roll, finalize, purge, daily, inForce, liveSeconds, createMaintenance } = require('../src/server/retention');
const { platformAlive, markStopped } = require('../src/server/db');
const { settings, createEngine } = require('../src/server/engine');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, sleep, purgeWith } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');

const MIN = 60e3; const HOUR = 60 * MIN;
const floorH = ms => Math.floor(ms / HOUR) * HOUR;

async function setup(name, { ageH = 33, ...over } = {}) {
  const pool = await freshDb(name); const fake = createFakeTarget(); const port = await fake.listen();
  const t = { pool, fake, clock: floorH(Date.now()) - ageH * HOUR };
  t.T0 = t.clock;
  t.app = await startApp(pool, { now: () => new Date(t.clock), ...over });
  t.logs = () => t.app.logLines.map(x => JSON.parse(x));
  const c = t.c = await client(t.app.base); const cats = await catIds(c);
  t.source = async (o = {}) => (await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'src', interval_s: 60, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` }, ...o })).id;
  t.signal = async (source_id, n, o = {}) => {
    const target_id = (await c.post('/api/v1/admin/targets', { name: `t-${n}` })).id;
    const s = await c.post('/api/v1/admin/signals', { name: n, category_id: cats.app, target_id, metric: 'up', source_id, ...o });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0, ...(t.policy || {}) });
    return s.id;
  };
  t.run = async (n, step = MIN) => { for (let i = 0; i < n; i++) { await t.app.engine.runCycle(); t.clock += step; } };
  t.q = async text => (await pool.request().query(text)).recordset;
  t.set = (key, v) => pool.request().input('k', key).input('v', v).query('UPDATE setting SET value = @v WHERE [key] = @k; IF @@ROWCOUNT = 0 INSERT setting ([key], value) VALUES (@k, @v)');
  t.get = async key => ((await pool.request().input('k', key).query('SELECT value FROM setting WHERE [key] = @k')).recordset[0] || {}).value;
  t.self = async () => stateOf(pool, t.app.engine.selfSignalId);
  t.alerts = async id => (await t.q(`SELECT severity, status FROM alert WHERE signal_id = ${id} ORDER BY id`)).map(x => `${x.severity}:${x.status}`);
  t.rows = async (table, where = '1 = 1') => (await t.q(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0].n;
  // the state through a time, as the API answers it: [minutes after T0, state]
  t.states = async (id, from, to) => { const r = await reads.states(pool, id, { from: new Date(from).toISOString(), to: new Date(to).toISOString() }); return { start: r.start && r.start.key, changes: r.changes.map(x => [Math.round((Date.parse(new Date(x.at_utc).toISOString()) - t.T0) / MIN), x.key]) }; };
  t.close = async () => { fake.setMode('ok'); await t.app.close(); await fake.close(); await pool.close(); };
  return t;
}

// the store is away: not even a question gets an answer, so nothing is evaluated and the results wait as they came
const gone = () => Promise.reject(Object.assign(new Error('gone'), { code: 'ESOCKET' }));
async function away(run) {
  const T = sql.Transaction.prototype; const R = sql.Request.prototype; const was = [T.begin, R.query, R.batch]; T.begin = gone; R.query = gone; R.batch = gone;
  try { await run(); } finally { [T.begin, R.query, R.batch] = was; }
}

test('inForce: a change written later for an earlier time ends what claims to come after it', () => {
  const r = (id, at, s) => ({ id: String(id), at_utc: new Date(at * MIN), s });
  const names = x => x.map(y => y.s);
  assert.deepStrictEqual(names(inForce([r(1, 0, 'g'), r(2, 5, 'r'), r(3, 9, 'g')])), ['g', 'r', 'g']);
  // two changes of the wrong clock are both gone, and the one after them stands alone
  assert.deepStrictEqual(names(inForce([r(1, 0, 'g'), r(2, 60, 'r'), r(3, 90, 'a'), r(4, 10, 'off')])), ['g', 'off']);
  assert.deepStrictEqual(names(inForce([r(1, 5, 'g'), r(2, 5, 'r')])), ['g', 'r'], 'the same moment: both, in order');
  // what holds at the beginning is the last written before it; rows written before that one no longer count
  assert.deepStrictEqual(names(inForce([r(9, 60, 'old'), r(12, 70, 'new')], { id: '10' })), ['new']);
  assert.deepStrictEqual(names(inForce([r(9, 60, 'x')], { id: '11' })), []);
});

test('the clock is set back an hour: collection goes on at once, the hours to come are not haunted by what was written for them', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1a');
  try {
    const sig = await t.signal(await t.source(), 's');
    await t.run(10);                                   // 0..9: Green
    t.clock = t.T0 + 90 * MIN; await t.run(1);         // the clock jumps ahead: 90 min
    t.fake.setMode('down500'); await t.run(4);         // Red around 93, an alert
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    t.fake.setMode('ok'); t.clock = t.T0 + 12 * MIN;   // corrected
    const n = await t.rows('sample_raw', `signal_id = ${sig}`);
    await t.run(1);
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig}`), n + 1, 'collected in the first cycle after it, not when the clock has caught up');
    assert.deepStrictEqual(t.logs().filter(e => e.event === 'clock_set_back').map(e => e.seconds), [(94 - 12) * 60]);
    await t.run(3);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    await t.run(110);                                  // through the time that was written ahead
    const st = await t.states(sig, t.T0, t.T0 + 125 * MIN);
    assert.deepStrictEqual(st.changes.map(x => x[1]).slice(-1), ['green'], JSON.stringify(st));
    assert.ok(st.changes.every(x => x[0] < 20), `nothing is left of the hour that did not happen: ${JSON.stringify(st)}`);
    // the alert opened by the wrong clock is over; its length is never negative
    const a = (await t.q(`SELECT status, resolved_reason FROM alert WHERE signal_id = ${sig}`)); assert.deepStrictEqual(a, [{ status: 'resolved', resolved_reason: 'recovered' }]);
    const months = [...new Set([t.T0, t.clock].map(x => new Date(x + 9 * HOUR).toISOString().slice(0, 7)))];
    for (const m of months) for (const x of (await reads.monthly(t.pool, m)).signals) assert.ok(x.mttr_s == null || x.mttr_s >= 0, JSON.stringify(x));
    // closed or not, the hours say the same
    const live = (await liveSeconds(t.pool, new Date(t.T0), new Date(t.T0 + 2 * HOUR), sig)).get(sig).map(x => ({ green: 0, red: 0, unknown: 0, ...x.secs }));
    await roll(t.pool); await finalize(t.pool, { maxHours: 3 });
    const final = await t.q(`SELECT TOP (2) green_s AS green, red_s AS red, unknown_s AS unknown FROM sample_hourly WHERE signal_id = ${sig} AND is_final = 1 ORDER BY hour_utc`);
    assert.deepStrictEqual(final, live); assert.deepStrictEqual(final[1], { green: 3600, red: 0, unknown: 0 });
  } finally { await t.close(); }
});

test('what the wrong clock saw end, ends at the correction: a state that begins later than now holds from now on', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1n');
  try {
    const src = await t.source(); const sig = await t.signal(src, 's'); const held = await t.signal(src, 'h'); const off = await t.signal(src, 'o'); const self = t.app.engine.selfSignalId;
    const put = async (id, x) => t.c.put(`/api/v1/admin/signals/${id}`, { ...(await t.c.get('/api/v1/admin/signals')).find(y => y.id === id), ...x });
    t.fake.setMode('down500'); await t.run(6);                     // Red from the beginning
    t.clock = t.T0 + 3 * HOUR; t.fake.setMode('ok'); await t.run(4);      // the wrong clock sees it recover at 3:00,
    await put(held, { hold_reason: 'work' }); await put(off, { enabled: false }); await t.run(2);   // a hold and a switch-off
    t.clock = t.T0 + 10 * MIN; await t.run(30);                    // corrected: still Green, still held, still off
    const alerts = await t.rows('alert'); const now = new Date(t.clock).getTime();
    for (const [id, key] of [[sig, 'green'], [held, 'hold'], [off, 'disabled']]) {
      const st = await t.states(id, t.T0, t.T0 + 6 * HOUR);
      assert.deepStrictEqual(st.changes[st.changes.length - 1], [10, key], JSON.stringify(st));
      assert.strictEqual((await t.q(`SELECT COUNT(*) AS n FROM state_transition WHERE signal_id = ${id} AND kind = 'shown' AND from_state = to_state AND at_utc < DATEADD(hour, 2, '${new Date(t.T0).toISOString().slice(0, 23)}') AND at_utc > '${new Date(t.T0 + 9 * MIN).toISOString().slice(0, 23)}'`))[0].n, 1, 'once');
      const s = await stateOf(t.pool, id); assert.ok(+s.since_utc <= now && +s.raw_since_utc <= now);
    }
    assert.ok(+(await t.self()).since_utc <= now); assert.ok(self); assert.strictEqual(alerts, 3);
    assert.strictEqual(await t.rows('alert', "status <> 'resolved'"), 0);
    const live = (await liveSeconds(t.pool, new Date(t.T0), new Date(t.T0 + HOUR), sig)).get(sig)[0].secs; assert.strictEqual(live.green, 3000);
  } finally { await t.close(); }
});

test('the clock behind the closed hours: judged and alerted all the same, the platform\'s own signal says why nothing is summarized', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1b');
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(4);
    assert.strictEqual((await t.self()).state, 'green');
    await t.set('finalized_before_utc', new Date(t.T0 + 2 * HOUR).toISOString());
    t.fake.setMode('down500'); await t.run(4);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    assert.deepStrictEqual((await t.q(`SELECT status FROM alert WHERE signal_id = ${sig}`)).map(x => x.status), ['open']);
    const self = await t.self(); assert.deepStrictEqual([self.state, self.last_reason_code], ['red', 'plat_clock']);
    assert.ok(await t.rows('late_samples', `signal_id = ${sig}`) >= 4, 'kept, not summarized');
    t.fake.setMode('ok'); await t.run(4);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    assert.deepStrictEqual((await t.q(`SELECT status FROM alert WHERE signal_id = ${sig}`)).map(x => x.status), ['resolved']);
    t.clock = t.T0 + 2 * HOUR; const n = await t.rows('sample_raw', `signal_id = ${sig}`); await t.run(4);   // caught up
    assert.strictEqual((await t.self()).state, 'green'); assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig}`), n + 4);
  } finally { await t.close(); }
});

test('unknown for too long counts from the correction of the clock, not from a time still to come', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1c'); t.policy = { gray_escalate_s: 1800 };
  try {
    t.fake.setMode('auth'); const sig = await t.signal(await t.source(), 's');
    t.clock = t.T0 + 6 * HOUR; await t.run(3);
    t.clock = t.T0 + HOUR; await t.run(20); assert.deepStrictEqual(await t.alerts(sig), []);
    await t.run(16); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open']);
    const cap = (await t.q("SELECT st.since_utc, st.raw_since_utc FROM signal_state st JOIN signal s ON s.id = st.signal_id JOIN target g ON g.id = s.target_id WHERE s.metric = 'capacity_pct'"))[0];
    assert.ok(cap && +cap.since_utc <= t.T0 + HOUR && +cap.raw_since_utc <= t.T0 + HOUR, `the capacity signal holds from the correction too: ${JSON.stringify(cap)}`);
  } finally { await t.close(); }
});

test('switched off and on again across a correction of the clock: it starts over, and nothing it brings is dropped', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1d');
  try {
    const src = await t.source(); const sig = await t.signal(src, 's');
    const put = async on => { const x = (await t.c.get('/api/v1/admin/signals')).find(y => y.id === sig); await t.c.put(`/api/v1/admin/signals/${sig}`, { ...x, enabled: on }); };
    t.clock = t.T0 + 3 * HOUR; t.fake.setMode('down500'); await t.run(4); assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    // the reset of the cycle that saw it off never commits
    await t.pool.request().query(`ALTER TABLE signal_state WITH NOCHECK ADD CONSTRAINT ck_no CHECK (signal_id <> ${sig} OR state = 'red')`);
    await put(false); await t.run(1); await put(true); t.fake.setMode('ok'); t.clock = t.T0 + HOUR;
    await t.pool.request().query('ALTER TABLE signal_state DROP CONSTRAINT ck_no');
    const n = await t.rows('sample_raw', `signal_id = ${sig}`); await t.run(1);
    const s = await stateOf(t.pool, sig); assert.strictEqual(s.state, 'gray', 'not Red from before it was switched off');
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig}`), n + 1);
    assert.deepStrictEqual((await t.q(`SELECT status, resolved_reason FROM alert WHERE signal_id = ${sig}`)), [{ status: 'resolved', resolved_reason: 'signal_disabled' }]);
    await t.run(3); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
  } finally { await t.close(); }
});

test('heartbeats a wrong clock left for today do not hide that the platform was off', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1m');
  try {
    const sig = await t.signal(await t.source(), 's');
    t.clock = t.T0 + 2 * HOUR; await t.run(20);            // written ahead: 2:00 .. 2:19
    t.clock = t.T0 + HOUR; await t.run(30);                // corrected, then switched off at 1:30
    const app = t.app; await app.close();
    t.clock = t.T0 + 5 * HOUR; t.app = await startApp(t.pool, { now: () => new Date(t.clock) }); await t.run(4);
    const st = await t.states(sig, t.T0 + HOUR, t.T0 + 5 * HOUR);
    assert.deepStrictEqual(st.changes[0], [60, 'green'], 'Green from the correction on'); const off = st.changes.find(x => x[0] >= 90); assert.ok(off && off[1] === 'unknown' && off[0] <= 100, `unknown from soon after it went: ${JSON.stringify(st)}`);
    assert.strictEqual(st.changes[st.changes.length - 1], off, 'and nothing after it until it is back');
  } finally { await t.close(); }
});

test('nobody was there from the last heartbeat on, not from one a wrong clock wrote', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1v', { budgetMs: 100 });
  try {
    // its call does not end while the platform is there (nothing is said about it), then the platform goes
    const sig = await t.signal(await t.source({ timeout_ms: 30000, interval_s: 600 }), 's');
    t.clock = t.T0 + 2 * HOUR; await t.run(32);
    t.clock = t.T0 + HOUR; await t.run(5); t.fake.setMode('hang'); await t.run(14); const app = t.app; await app.close();
    t.clock = t.T0 + 5 * HOUR; t.app = await startApp(t.pool, { now: () => new Date(t.clock) }); await t.run(1);
    const c = (await t.states(sig, t.T0 + HOUR, t.T0 + 5 * HOUR)).changes; assert.deepStrictEqual(c[c.length - 1], [78, 'unknown'], JSON.stringify(c));
  } finally { await t.close(); }
});

test('results kept through a correction of the clock are judged in the order they came: nothing ahead of now, no alert that ends before it began', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1o', { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 30000 }), 's'); await t.run(6);
    await away(async () => {
      t.clock = t.T0 + 90 * MIN; t.fake.setMode('down500'); await t.run(4);
      t.clock = t.T0 + 10 * MIN; t.fake.setMode('ok'); await t.run(4);
    });
    await t.run(1); const now = t.clock;
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig}`), 6 + 9, 'all of them');
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig} AND observed_utc > DATEADD(minute, 20, '${new Date(t.T0).toISOString().slice(0, 23)}')`), 0);
    const tr = (await t.q(`SELECT to_state, at_utc FROM state_transition WHERE signal_id = ${sig} AND kind = 'shown' ORDER BY id`));
    assert.deepStrictEqual(tr.slice(-2).map(x => x.to_state), ['red', 'green']); for (let i = 1; i < tr.length; i++) assert.ok(+tr[i].at_utc >= +tr[i - 1].at_utc && +tr[i].at_utc <= now, JSON.stringify(tr));
    const a = await t.q(`SELECT opened_utc, resolved_utc FROM alert WHERE signal_id = ${sig}`); assert.strictEqual(a.length, 1); assert.ok(+a[0].resolved_utc >= +a[0].opened_utc, JSON.stringify(a));
    // once more, and this time nothing comes after them: still nothing is written ahead of now
    await away(async () => { t.clock = t.T0 + 180 * MIN; t.fake.setMode('down500'); await t.run(4); });
    t.fake.setMode('hang'); t.clock = t.T0 + 30 * MIN; await t.run(1);
    const e = await stateOf(t.pool, sig); assert.deepStrictEqual([e.state, +e.since_utc, +e.last_sample_utc], ['red', t.T0 + 30 * MIN, t.T0 + 30 * MIN]);
  } finally { await t.close(); }
});

test('switched off while the store was away, on again after a correction of the clock: its old alert is over', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1w');
  try {
    const sig = await t.signal(await t.source(), 's'); t.clock = t.T0 + 90 * MIN; t.fake.setMode('down500'); await t.run(6);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    await t.q(`UPDATE signal SET enabled = 0 WHERE id = ${sig}`);
    const begin = sql.Transaction.prototype.begin; sql.Transaction.prototype.begin = gone;   // the switch-off is seen, and cannot be written
    try { await t.run(1); } finally { sql.Transaction.prototype.begin = begin; }
    await t.q(`UPDATE signal SET enabled = 1 WHERE id = ${sig}`); t.clock = t.T0 + 10 * MIN; await t.run(1);
    // (its last sample is of a time still to come: no sample taken since it is on again)
    assert.deepStrictEqual(await t.q(`SELECT status, resolved_reason FROM alert WHERE signal_id = ${sig}`), [{ status: 'resolved', resolved_reason: 'signal_disabled' }]);
    const e = await stateOf(t.pool, sig); assert.deepStrictEqual([e.state, e.last_reason_code === 'stale'], ['gray', false]);
  } finally { await t.close(); }
});

test('a source switched off and on: what it brought, or still brings, from before that is not judged', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1x', { budgetMs: 100 });
  try {
    const src = await t.source(); const sig = await t.signal(src, 's'); await t.run(6);
    const begin = sql.Transaction.prototype.begin; sql.Transaction.prototype.begin = gone;   // the settings are read, nothing is written
    try {
      t.fake.setMode('down500'); await t.run(4);
      await t.q(`UPDATE source SET enabled = 0 WHERE id = ${src}`); await t.run(1);
      await t.q(`UPDATE source SET enabled = 1 WHERE id = ${src}`); t.fake.setMode('ok'); await t.run(1);
    } finally { sql.Transaction.prototype.begin = begin; }
    await t.run(1);
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig}`), 6 + 2, 'the two since it is on again');
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig} AND quality <> 0`), 0); assert.strictEqual(await t.rows('alert', `signal_id = ${sig}`), 0);
    // nor what a call from before it still brings afterwards (here: its time limit)
    t.fake.setMode('hang'); await t.run(1);
    await t.q(`UPDATE source SET enabled = 0 WHERE id = ${src}`); await t.run(1);
    await t.q(`UPDATE source SET enabled = 1 WHERE id = ${src}`); t.fake.setMode('ok'); await t.run(1); await sleep(1300); await t.run(2);
    assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig} AND quality <> 0`), 0);
    assert.ok(await t.rows('sample_raw', `signal_id = ${sig}`) >= 6 + 2 + 2); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
  } finally { await t.close(); }
});

test('a signal whose samples were written ahead and stopped goes stale in its own time', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1p', { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 30000 }), 's', { stale_after_s: 300 });
    t.clock = t.T0 + 5 * HOUR; await t.run(5); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    t.fake.setMode('hang'); t.clock = t.T0 + HOUR; await t.run(1); const s = await stateOf(t.pool, sig);
    assert.deepStrictEqual([+s.last_sample_utc, +s.last_ok_utc], [t.T0 + HOUR, t.T0 + HOUR], 'its age counts from the correction');
    const app = t.app; await app.close();   // nothing more came, and nobody was there: stale ten minutes later, not when the clock is at 5:00 again
    t.clock = t.T0 + HOUR + 12 * MIN; t.app = await startApp(t.pool, { now: () => new Date(t.clock), budgetMs: 100 }); await t.run(1);
    const e = await stateOf(t.pool, sig); assert.deepStrictEqual([e.state, e.last_reason_code, +e.since_utc], ['gray', 'stale', t.T0 + HOUR + 6 * MIN]);
  } finally { await t.close(); }
});

test('started after a correction of the clock: how long nobody was there is said all the same', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1q');
  try {
    await t.run(5); t.clock = t.T0 + 6 * HOUR; await t.run(3); const app = t.app; await app.close();
    const count = (await t.q('SELECT MAX(restart_count) AS n FROM heartbeat'))[0].n;
    t.clock = t.T0 + 2 * HOUR; t.app = await startApp(t.pool, { now: () => new Date(t.clock) }); const self = await t.self();
    assert.deepStrictEqual([self.state, self.last_reason_code, self.last_value], ['red', 'plat_heartbeat_gap', 2 * 3600 - 4 * 60]);
    await t.run(1); assert.strictEqual((await t.q('SELECT TOP (1) restart_count AS n FROM heartbeat ORDER BY id DESC'))[0].n, count + 1);
  } finally { await t.close(); }
});

test('started twice, the first time with a clock that was ahead: Red from now on, also in the history', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1q2');
  try {
    await t.run(5);
    for (const h of [6, 2]) {
      const app = t.app; await app.close(); t.clock = t.T0 + h * HOUR; t.app = await startApp(t.pool, { now: () => new Date(t.clock) });
      if (h === 6) await t.q(`UPDATE signal_state SET last_sample_utc = since_utc, last_ok_utc = since_utc WHERE signal_id = ${t.app.engine.selfSignalId}; SELECT 1 AS x`);
    }
    const self = await t.self(); assert.strictEqual(self.state, 'red');
    assert.deepStrictEqual([self.since_utc, self.last_sample_utc, self.last_ok_utc].map(x => +x - t.T0), [2 * HOUR, 2 * HOUR, 2 * HOUR], 'no time of it still to come');
    assert.strictEqual((await t.states(t.app.engine.selfSignalId, t.T0 + 3 * HOUR, t.T0 + 4 * HOUR)).start, 'red');
  } finally { await t.close(); }
});

test('a result finished before the last change was written counts from that change: the history stays in order', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1e', { budgetMs: 100 });
  try {
    const sig = await t.signal(await t.source({ timeout_ms: 5000 }), 's'); await t.run(6); await sleep(150); await t.run(1);
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    await t.q(`UPDATE signal_state SET pending_state = 'red', pending_count = 99 WHERE signal_id = ${sig}; SELECT 1 AS x`);
    t.fake.setMode('slow500'); const asked = t.clock; await t.app.engine.runCycle();   // still being called when this cycle ends
    t.clock = asked + 20e3; await sleep(4000);                                          // answers now: the result's time
    const since = asked + 40e3; await t.pool.request().input('t', sql.DateTime2(3), new Date(since)).query(`UPDATE signal_state SET since_utc = @t WHERE signal_id = ${sig};
      INSERT state_transition (signal_id, from_state, to_state, at_utc, reason_code, kind) VALUES (${sig}, 'gray', 'green', @t, 'hold_released', 'shown')`);
    t.clock = asked + 50e3; await t.app.engine.runCycle();
    const last = (await t.q(`SELECT TOP (1) to_state, at_utc FROM state_transition WHERE signal_id = ${sig} ORDER BY id DESC`))[0];
    assert.deepStrictEqual([last.to_state, +last.at_utc], ['red', since]);
  } finally { await t.close(); }
});

test('a heartbeat of a wrong clock does not make the platform look alive for hours; an ordinary difference still counts', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('e1f');
  try {
    const beat = min => pool.request().query(`INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (DATEADD(second, ${min * 60}, SYSUTCDATETIME()), 1, 0, 0, 0, SYSUTCDATETIME(), 0)`);
    const alive = () => platformAlive(() => pool.request());
    await beat(180); assert.strictEqual(await alive(), false, 'three hours ahead: says nothing about now');
    await beat(1); assert.strictEqual(await alive(), true, 'one minute ahead: running');
    await markStopped(pool); assert.strictEqual(await alive(), false, 'stopped cleanly, although its last heartbeat lies after the stop');
    // started again on a corrected clock while that time is still to come: running, as far as its heartbeats say
    const e = createEngine({ pool }); await e.startup(); await e.runCycle({ force: true });
    assert.strictEqual(await alive(), true, 'the stop of the one before is over'); await e.stop();
    await pool.request().query('DELETE heartbeat'); await markStopped(pool); assert.strictEqual(await alive(), false);
  } finally { await pool.close(); }
});

test('the reports say the same while an hour is being closed as after it', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1g');
  try {
    const src = await t.source(); const a = await t.signal(src, 'a'); await t.signal(src, 'b');
    await t.run(200);
    const month = new Date(t.T0 + 9 * HOUR).toISOString().slice(0, 7);
    const unknown = [];   // grows with the real clock: compared with a minute to spare
    const view = async () => { const m = await reads.monthly(t.pool, month); unknown.push(m.signals[0].seconds.unknown); return JSON.stringify([m.signals.map(x => [x.signal_id, x.seconds.green, x.seconds.red]), (await daily(t.pool, a)).map(d => [d.local_date, ...['green_s', 'red_s', 'unknown_s'].map(k => d[k] || 0)])]); };
    await roll(t.pool); await finalize(t.pool, { maxHours: 1 }); const want = await view();
    // stopped in the middle: the boundary has moved, one signal of the hour is not done
    await t.set('finalized_before_utc', new Date(t.T0 + 2 * HOUR).toISOString()); await t.set('finalize_pending_utc', new Date(t.T0 + HOUR).toISOString());
    assert.strictEqual(await view(), want, 'half closed');
    const r = await finalize(t.pool, { maxHours: 0 }); assert.strictEqual(r.resumed, true); assert.strictEqual(await t.get('finalize_pending_utc'), '');
    assert.strictEqual(await view(), want, 'closed');
    assert.ok(Math.max(...unknown) - Math.min(...unknown) < 60, unknown.join(' '));
  } finally { await t.close(); }
});

test('hours close by the earlier of the two clocks', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1h');
  try {
    await t.signal(await t.source(), 's'); await t.run(3);
    assert.strictEqual((await finalize(t.pool, { now: new Date(t.T0 + 26 * HOUR) })).boundary, new Date(t.T0 + 2 * HOUR).toISOString(), 'the machine is behind the database');
    const to = (await finalize(t.pool, { now: new Date(Date.now() + 400 * HOUR), maxHours: 1000 })).boundary;
    assert.ok(Date.parse(to) <= Date.now() - 24 * HOUR, `the machine is ahead: ${to}`);
  } finally { await t.close(); }
});

test('the hourly work: both clocks are asked, and one that was set back does not stop it', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1r');
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(3); let clock = t.T0 + 26 * HOUR; const s = { ...(await settings(t.pool)), retention_hour_local: '0' };
    const tick = createMaintenance({ pool: t.pool, now: () => new Date(clock) });
    await tick(s); assert.strictEqual(await t.get('finalized_before_utc'), new Date(t.T0 + 2 * HOUR).toISOString(), 'the machine is behind the database');
    const did = tick.last.finalize; await tick(s); assert.strictEqual(tick.last.finalize, did, 'once a minute');
    clock -= 3 * HOUR; await tick(s); assert.notStrictEqual(tick.last.finalize, did, 'not only when the clock has caught up');
    // forty days ahead: what was received yesterday stays
    await t.q(`INSERT late_samples (signal_id, observed_utc, received_utc, generation, config_version, value, quality) VALUES (${sig}, '2020-01-01', DATEADD(day, -1, SYSUTCDATETIME()), 1, 1, 1, 0); SELECT 1 AS x`);
    clock = Date.now() + 40 * 24 * HOUR; await tick(s); assert.ok(tick.last.purge); assert.strictEqual(await t.rows('late_samples'), 1);
  } finally { await t.close(); }
});

test('a purge goes past what it keeps for one signal, once, and takes the rest', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1pg'); const query = sql.Request.prototype.query;
  try {
    const src = await t.source(); const slow = await t.signal(src, 'slow', { stale_after_s: 7 * 86400 }); const other = await t.signal(src, 'other', { stale_after_s: 300 });
    const b = new Date(Date.now() - 26 * HOUR); b.setUTCMinutes(0, 0, 0); await t.set('finalized_before_utc', b.toISOString());
    // the slow one's are the oldest that are there: 120 of them stand before the first of the other's 120
    for (const [id, back] of [[slow, 144], [other, 124]]) await t.q(`WITH h AS (SELECT TOP (120) ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns)
      INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq, applied_seq) SELECT ${id}, DATEADD(hour, i - ${back}, '${b.toISOString().slice(0, 19)}'), 1, 1, 0, 1, 1 FROM h; SELECT 1 AS x`);
    let rounds = 0; sql.Request.prototype.query = function (q, ...x) { if (/ix_bucket_state_work/.test(q) && /TOP \(50\)/.test(q)) rounds++; return query.call(this, q, ...x); };
    await purgeWith(t.pool, { raw_days: '1' });
    const left = Object.fromEntries((await t.q('SELECT signal_id, COUNT(*) AS n FROM bucket_state WHERE is_final = 1 GROUP BY signal_id')).map(r => [r.signal_id, r.n]));
    assert.deepStrictEqual([left[slow], left[other] || 0], [120, 0]); assert.ok(rounds <= 5, `${rounds} rounds`);
  } finally { sql.Request.prototype.query = query; await t.close(); }
});

test('a sample that an open hour is still judged by is kept, however short raw_days is', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1s', { ageH: 60 });
  try {
    // every two hours; hours stay open for 50: the last sample before the first open hour is older than raw_days
    const sig = await t.signal(await t.source({ interval_s: 7200 }), 's'); await t.set('accept_hours', '50');
    await t.signal(await t.source({ name: 'src2' }), 'slow', { stale_after_s: 7 * 86400, enabled: false });   // its patience is its own: it keeps nobody else's samples
    await t.run(1, 2 * HOUR); await t.run(1, 2 * HOUR); await t.run(1, 2 * HOUR); await t.run(1, 2 * HOUR);   // 0, 2, 4, 6
    await t.pool.request().input('t', sql.DateTime2(3), new Date(t.T0)).input('s', sql.Int, sig).query("UPDATE state_transition SET to_state = 'green', gray_kind = NULL WHERE signal_id = @s AND at_utc = @t");
    await roll(t.pool); await finalize(t.pool, { maxHours: 3 });   // closed up to 3:00
    const secs = async () => (await liveSeconds(t.pool, new Date(t.T0 + 3 * HOUR), new Date(t.T0 + 4 * HOUR), sig)).get(sig)[0].secs;
    const want = await secs(); assert.ok(want.green >= 3600, JSON.stringify(want));
    await purgeWith(t.pool, { raw_days: '1' });
    assert.deepStrictEqual(await secs(), want); assert.strictEqual(await t.rows('sample_raw', `signal_id = ${sig} AND observed_utc < DATEADD(hour, 3, '${new Date(t.T0).toISOString().slice(0, 23)}')`) >= 1, true);
    await purgeWith(t.pool, { raw_days: '1' }, new Date()); await finalize(t.pool, { maxHours: 5 }); await purgeWith(t.pool, { raw_days: '1' });
    assert.ok(await t.rows('sample_raw', `signal_id = ${sig}`) < 4, 'and goes when it is not needed any more');
  } finally { await t.close(); }
});

test('changes a wrong clock wrote ahead are not counted as changes of today', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1t');
  try {
    const sig = await t.signal(await t.source(), 's'); const n = async () => (await t.c.get('/api/v1/summary')).transitions_today;
    const was = await n(); assert.strictEqual(typeof was, 'number');
    const add = sec => t.q(`INSERT state_transition (signal_id, from_state, to_state, at_utc, reason_code, kind) VALUES (${sig}, 'gray', 'green', DATEADD(second, ${sec}, SYSUTCDATETIME()), NULL, 'shown'); SELECT 1 AS x`);
    await add(1800); assert.strictEqual(await n(), was); await add(60); assert.strictEqual(await n(), was + 1);
  } finally { await t.close(); }
});

test('an engine that has been replaced closes, sums and deletes nothing', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1i');
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(3);
    await t.q(`INSERT late_samples (signal_id, observed_utc, received_utc, generation, config_version, value, quality) VALUES (${sig}, '2020-01-01', '2020-01-01', 1, 1, 1, 0); SELECT 1 AS x`);
    const mine = t.app.engine.generation; const generation = () => mine;
    const next = createEngine({ pool: t.pool, now: () => new Date(t.clock) }); await next.startup();
    const refused = { code: 'ESUPERSEDED' };
    await assert.rejects(roll(t.pool, { generation }), refused);
    await assert.rejects(finalize(t.pool, { generation }), refused);
    await assert.rejects(purge(t.pool, new Date(), { generation }), refused);
    await assert.rejects(createMaintenance({ pool: t.pool, generation })(await settings(t.pool)), refused);
    assert.deepStrictEqual([await t.get('finalized_before_utc') || null, await t.rows('late_samples'), await t.rows('bucket_state', 'dirty = 0')], [null, 1, 0]);
    assert.ok(await roll(t.pool, { generation: () => next.generation }) > 0, 'the one that took over does');
  } finally { await t.close(); }
});

test('a month that lost hours says so, also when hourly_days is raised again', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1j', { ageH: 60 });
  try {
    await t.signal(await t.source(), 's'); await t.run(3); await roll(t.pool); await finalize(t.pool, { maxHours: 100 });
    assert.strictEqual(await t.get('hourly_purged_before_utc') || null, null);
    await purgeWith(t.pool, { hourly_days: '730' }); assert.strictEqual(await t.get('hourly_purged_before_utc') || null, null, 'nothing to delete: nothing written down');
    // it is written down with the rows that go: a purge cut short before any of them went has taken nothing from a report
    const query = sql.Request.prototype.query;
    sql.Request.prototype.query = function (text, ...r) { if (/DELETE TOP \(@n\) FROM sample_hourly/.test(text)) return Promise.reject(Object.assign(new Error('gone'), { code: 'ESOCKET' })); return query.call(this, text, ...r); };
    try { await assert.rejects(purgeWith(t.pool, { hourly_days: '1' }), { code: 'ESOCKET' }); } finally { sql.Request.prototype.query = query; }
    assert.strictEqual(await t.get('hourly_purged_before_utc') || null, null);
    const last = +(await t.q('SELECT MAX(hour_utc) AS h FROM sample_hourly WHERE is_final = 1 AND hour_utc < DATEADD(hour, -24, SYSUTCDATETIME())'))[0].h;
    await purgeWith(t.pool, { hourly_days: '1' }); assert.ok(await t.rows('sample_hourly') < 60);
    const gone = await t.get('hourly_purged_before_utc'); assert.strictEqual(Date.parse(gone) % HOUR, 0); assert.ok(Date.now() - Date.parse(gone) < 26 * HOUR);
    assert.strictEqual(Date.parse(gone), last + HOUR, 'the last hour that went');
    const month = new Date(Date.parse(gone) - HOUR + 9 * HOUR).toISOString().slice(0, 7);
    const m = await reads.monthly(t.pool, month); assert.strictEqual(m.kept_from_utc, gone); assert.notStrictEqual(m.history, 'complete');
    await assert.rejects(t.c.put('/api/v1/admin/settings/hourly_purged_before_utc', { value: '2020-01-01T00:00:00.000Z' }), e => e.status === 400);
  } finally { await t.close(); }
});

test('results kept while the store was away and the clock was corrected are judged at their own times', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1h2');
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(3);
    t.clock = t.T0 + 90 * MIN; t.fake.setMode('down500'); await t.run(4); assert.strictEqual((await stateOf(t.pool, sig)).state, 'red');
    await away(async () => {
      t.fake.setMode('ok'); t.clock = t.T0 + 10 * MIN; await t.run(5);
      t.clock = t.T0 + 30 * MIN; await t.run(1);
    });
    t.clock = t.T0 + 34 * MIN; await t.run(1);
    const tr = (await t.q(`SELECT to_state, at_utc, reason_code FROM state_transition WHERE signal_id = ${sig} AND kind = 'shown' ORDER BY id`)).map(x => [x.to_state, (+x.at_utc - t.T0) / MIN, x.reason_code]);
    const from = tr.findIndex(x => x[2] === 'clock_set_back'); assert.deepStrictEqual(tr.slice(from), [['red', 10, 'clock_set_back'], ['green', 11, null], ['gray', 20, 'stale'], ['green', 34, null]]);
    assert.deepStrictEqual((await t.q(`SELECT resolved_utc FROM alert WHERE signal_id = ${sig}`)).map(x => (+x.resolved_utc - t.T0) / MIN), [11]);
  } finally { await t.close(); }
});

for (const [db, n, want, why] of [['e1h3', 4, 125, 'all of them of a closed hour: from now'], ['e1h4', 8, 121, 'from the first that is judged']])
  test(`... but a result of a closed hour is not judged, and nothing is restated from it: ${why}`, { skip: skipNoDb, timeout: 180e3 }, async () => {
    const t = await setup(db);
    try {
      const sig = await t.signal(await t.source(), 's'); await t.run(3); t.clock = t.T0 + 5 * HOUR; await t.run(2);
      await t.set('finalized_before_utc', new Date(t.T0 + 121 * MIN).toISOString());
      await away(async () => { t.clock = t.T0 + 115 * MIN; await t.run(n); });
      t.clock = t.T0 + 125 * MIN; await t.run(1);
      assert.deepStrictEqual((await t.q(`SELECT at_utc FROM state_transition WHERE signal_id = ${sig} AND reason_code = 'clock_set_back'`)).map(x => (+x.at_utc - t.T0) / MIN), [want]);
    } finally { await t.close(); }
  });

test('back from an absence after a wrong clock was corrected: "unknown for too long" counts from the return, not from what was written ahead', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1x2'); t.policy = { gray_escalate_s: 1800 };
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(5);
    t.clock = t.T0 + 30 * MIN; await t.run(1); t.clock = t.T0 + 5 * MIN; await t.run(5);
    t.fake.setMode('auth'); t.clock = t.T0 + 120 * MIN; await t.run(2);
    assert.deepStrictEqual(await t.alerts(sig), []);
    await t.run(31); assert.deepStrictEqual(await t.alerts(sig), ['unknown:open']);
  } finally { await t.close(); }
});

test('switched off: its times do not stay ahead of now', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('e1x3');
  try {
    const sig = await t.signal(await t.source(), 's'); await t.run(3); t.clock = t.T0 + 90 * MIN; await t.run(1);
    await t.q(`UPDATE signal SET enabled = 0 WHERE id = ${sig}`); t.clock = t.T0 + 5 * MIN; await t.run(1);
    await t.pool.request().input('t', sql.DateTime2(3), new Date(t.T0 + 90 * MIN)).query(`UPDATE signal_state SET last_sample_utc = @t, last_ok_utc = @t WHERE signal_id = ${sig}`);
    await t.run(1); const e = await stateOf(t.pool, sig); assert.ok(+e.last_sample_utc <= t.clock && +e.last_ok_utc <= t.clock, JSON.stringify(e));
  } finally { await t.close(); }
});

// --- notifications beside the cycles
async function channels(t, ...names) {
  await t.q("UPDATE channel SET enabled = 0; SELECT 1 AS x");
  for (const n of names) await t.q(`INSERT channel (name, kind, config_json, enabled) VALUES (N'${n}', 'log', N'{}', 1); SELECT 1 AS x`);
}
const until = async (what, f, ms = 15000) => { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`); await sleep(50); } };

test('a channel that hangs does not hold up the collection; a stop leaves the other channels due at once', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1k');
  let let1;
  try {
    const sig = await t.signal(await t.source({ interval_s: 10 }), 's'); await channels(t, 'one', 'two'); await t.set('cycle_s', '5');
    const sent = []; const hang = new Promise(r => { let1 = r; });
    t.app.engine.alerts.send = async (ch, n) => { sent.push([ch.name, n.kind]); await hang; };
    t.fake.setMode('down500');
    const tick = setInterval(() => { t.clock += 2000; }, 50);   // the engine's own loop, a fake clock running beside it
    try {
      t.app.engine.start();
      await until('the first send', () => sent.length, 60000);
      const beats = await t.rows('heartbeat');
      await until('cycles while it hangs', async () => await t.rows('heartbeat') >= beats + 2, 30000);
      assert.deepStrictEqual(sent, [['one', 'alert_open']], 'one at a time');
      const stopping = t.app.engine.stop(); let1(); await stopping;
    } finally { clearInterval(tick); }
    assert.strictEqual(sent.length, 1, 'no new send once a stop has begun');
    const row = (await t.q(`SELECT o.state, o.attempts, o.last_result, o.next_try_utc, o.tried_utc, a.notify_count FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.signal_id = ${sig}`))[0];
    assert.deepStrictEqual([row.state, row.attempts, row.last_result, row.tried_utc, row.notify_count], ['pending', 1, 'one:ok,interrupted', null, 1]);
    assert.ok(+row.next_try_utc <= t.clock, 'due at once');
  } finally { if (let1) let1(); await t.close(); }
});

test('acknowledged while the row before it was being sent: its open is not sent; a retry time of the wrong clock is not waited for', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1l');
  try {
    const a = await t.signal(await t.source(), 'a'); const b = await t.signal(await t.source({ name: 'src2' }), 'b'); await channels(t, 'one');
    const sent = []; let hook = null;
    t.app.engine.alerts.send = async (ch, n) => { sent.push([n.signal, n.kind]); if (hook) { const h = hook; hook = null; await h(n); } };
    const engineTx = sql.Transaction.prototype.begin;
    // b is acknowledged after the queue has read its alert and before the attempt is written down
    let seenB = false; const query = sql.Request.prototype.query;
    sql.Request.prototype.query = async function (text, ...r) {
      const out = await query.call(this, text, ...r);
      if (!seenB && sent.length === 1 && /^SELECT a\.status, a\.severity, a\.first_ack_utc, a\.notify_count/.test(text)) { seenB = true; await query.call(t.pool.request(), "UPDATE alert SET status = 'ack', first_ack_utc = SYSUTCDATETIME() WHERE status = 'open' AND notify_count = 0"); }
      return out;
    };
    try { t.fake.setMode('down500'); await t.run(3); await t.run(1); } finally { sql.Request.prototype.query = query; sql.Transaction.prototype.begin = engineTx; }
    assert.ok(seenB); assert.strictEqual(sent.length, 1, JSON.stringify(sent));
    const st = await t.q('SELECT state, last_result FROM notify_outbox ORDER BY id'); assert.deepStrictEqual(st.map(x => x.state), ['sent', 'skipped']);
    // a's row again, waiting for a time hours ahead
    await t.pool.request().input('n', sql.DateTime2(3), new Date(t.clock + 3 * HOUR)).query("UPDATE notify_outbox SET state = 'pending', sent_channels = NULL, next_try_utc = @n, done_utc = NULL WHERE state = 'sent'");
    await t.run(1); assert.strictEqual(sent.length, 2);
    await t.pool.request().input('n', sql.DateTime2(3), new Date(t.clock + 9 * MIN)).query("UPDATE notify_outbox SET state = 'pending', sent_channels = NULL, next_try_utc = @n, done_utc = NULL WHERE state = 'sent'");
    await t.run(1); assert.strictEqual(sent.length, 2, 'an ordinary back-off is waited for');
    void a; void b;
  } finally { await t.close(); }
});

test('taken, or replaced by another engine, while the first channel was being sent: the other channels get nothing from here', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1u');
  try {
    const a = await t.signal(await t.source(), 'a'); await channels(t, 'one', 'two');
    const sent = []; let hook = () => t.q("UPDATE alert SET status = 'ack' WHERE status = 'open'; SELECT 1 AS x");
    t.app.engine.alerts.send = async (ch, n) => { sent.push([ch.name, n.kind]); if (hook) { const h = hook; hook = null; await h(); } };
    t.fake.setMode('down500'); await t.run(4);
    assert.deepStrictEqual(sent, [['one', 'alert_open']]);
    const row = (await t.q(`SELECT o.state, o.last_result, a.notify_count FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE a.signal_id = ${a}`))[0];
    assert.deepStrictEqual([row.state, row.last_result, row.notify_count], ['sent', 'one:ok,obsolete', 1]);
    // recovered (both channels are told), down again: another engine takes the database during the first send
    t.fake.setMode('ok'); await t.run(4); assert.deepStrictEqual(sent.slice(1), [['one', 'alert_resolved'], ['two', 'alert_resolved']]);
    const next = createEngine({ pool: t.pool, now: () => new Date(t.clock) }); hook = () => next.startup();
    t.fake.setMode('down500'); for (let i = 0; i < 4 && sent.length < 4; i++) { await t.app.engine.runCycle(); t.clock += MIN; }
    assert.deepStrictEqual(sent.slice(3), [['one', 'alert_open']]);
  } finally { await t.close(); }
});

test('an attempt whose outcome nobody knows stays one: failed again, or acknowledged between two channels, its resolved still follows', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1y');
  try {
    await t.signal(await t.source(), 's'); await channels(t, 'one', 'two');
    const sent = []; let broken = true; let hook = null;
    t.app.engine.alerts.send = async (ch, n) => { if (hook) { const h = hook; hook = null; await h(); } if (broken) throw Object.assign(new Error('x'), { code: 'EPIPE' }); sent.push([ch.name, n.kind]); };
    const row = async () => (await t.q("SELECT TOP (1) o.id, o.state, o.last_result, o.tried_utc, a.notify_count FROM notify_outbox o JOIN alert a ON a.id = o.alert_id WHERE o.kind = 'alert_open' ORDER BY o.id DESC"))[0];
    const lost = async () => t.pool.request().input('a', sql.DateTime2(3), new Date(t.clock)).query("UPDATE notify_outbox SET tried_utc = @a, next_try_utc = NULL WHERE state = 'pending'");   // as a process that died between the send and its record leaves it
    const known = async () => { t.fake.setMode('down500'); await t.run(3); const r = await row(); assert.deepStrictEqual([r.state, r.tried_utc], ['pending', null], 'an attempt that is known to have failed'); };
    await known(); await lost();
    await t.run(1); assert.ok((await row()).tried_utc, 'failed again: what became of the earlier one is still not known');
    t.fake.setMode('ok'); await t.run(2); broken = false; await t.run(20);   // over before it was tried again
    let r = await row(); assert.deepStrictEqual([r.state, r.last_result, r.notify_count], ['sent', 'unconfirmed', 1]);
    assert.deepStrictEqual(sent, [['one', 'alert_resolved'], ['two', 'alert_resolved']], 'who got the open is not known: both are told');
    broken = true; await known(); await lost();
    hook = () => t.q("UPDATE alert SET status = 'ack' WHERE status = 'open'; SELECT 1 AS x");
    await t.run(1); r = await row(); assert.deepStrictEqual([r.state, r.last_result, r.notify_count], ['sent', 'one:failed:EPIPE,unconfirmed', 1]);
    broken = false; t.fake.setMode('ok'); await t.run(3); assert.deepStrictEqual(sent.slice(2), [['one', 'alert_resolved'], ['two', 'alert_resolved']]);
  } finally { await t.close(); }
});

test('a stop that begins while the next channel is being asked about sends nothing more; after a failed channel the back-off stands', { skip: skipNoDb, timeout: 180e3 }, async () => {
  for (const fails of [false, true]) {
    const t = await setup(`e1z${fails ? 2 : 1}`); const query = sql.Request.prototype.query;
    try {
      await t.signal(await t.source(), 's'); await channels(t, 'one', 'two');
      const sent = []; let stopping = null;
      t.app.engine.alerts.send = async ch => { sent.push(ch.name); if (fails) throw Object.assign(new Error('x'), { code: 'EPIPE' }); };
      sql.Request.prototype.query = async function (text, ...r) {
        const out = await query.call(this, text, ...r);
        if (!stopping && sent.length === 1 && /^SELECT a\.status, a\.first_ack_utc, a\.signal_id/.test(text)) stopping = t.app.engine.stop();
        return out;
      };
      t.fake.setMode('down500'); await t.run(3); await stopping;
      assert.ok(stopping); assert.deepStrictEqual(sent, ['one']);
      const row = (await t.q('SELECT state, last_result, next_try_utc FROM notify_outbox'))[0];
      assert.deepStrictEqual([row.state, row.last_result], ['pending', fails ? 'one:failed:EPIPE,interrupted' : 'one:ok,interrupted']);
      assert.strictEqual(+row.next_try_utc > t.clock - MIN, fails, 'due at once, unless a channel failed');
    } finally { sql.Request.prototype.query = query; await t.close(); }
  }
});

test('the clock is set back while the capacity is being asked: its answer is not dated ahead', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('e1cap'); const query = sql.Request.prototype.query;
  try {
    let back = false;
    sql.Request.prototype.query = async function (text, ...r) { const out = await query.call(this, text, ...r); if (!back && /sys\.database_files/.test(text)) { back = true; t.clock = t.T0 - 2 * HOUR; } return out; };
    await t.app.engine.runCycle();
    let cap; await until('the capacity state', async () => (cap = (await t.q("SELECT st.since_utc, st.last_sample_utc FROM signal_state st JOIN signal s ON s.id = st.signal_id WHERE s.metric = 'capacity_pct'"))[0]));
    assert.ok(back); assert.ok(+cap.since_utc <= t.T0 - 2 * HOUR && +cap.last_sample_utc <= t.T0 - 2 * HOUR, JSON.stringify(cap));
  } finally { sql.Request.prototype.query = query; await t.close(); }
});
