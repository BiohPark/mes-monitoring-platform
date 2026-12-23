'use strict';
// U6: a signal is judged by its source's own rhythm. A source collected every hour becomes Green, and stays it; stale is
// interval_s + stale_after_s; unknown Gray escalates from when the next sample was due while samples do arrive, and as
// before when they do not; a new or changed signal is collected in the next cycle; a type without a collector is not called.
const test = require('node:test');
const assert = require('node:assert');
const sql = require('mssql');
const rag = require('../src/server/rag');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, transitionsOf, sleep } = require('./helpers');
const { createFakeTarget } = require('../tools/fake-target');
const { collect, shareText } = require('../src/server/diagnostics');

const MIN = 60e3; const HOUR = 60 * MIN;

async function setup(name, { budgetMs } = {}) {
  const pool = await freshDb(name); const fake = createFakeTarget(); const port = await fake.listen();
  const t = { pool, fake, clock: Date.parse('2026-12-01T00:00:00Z') };
  t.app = await startApp(pool, { now: () => new Date(t.clock), budgetMs });
  const c = t.c = await client(t.app.base); const cats = await catIds(c);
  t.source = async (over = {}) => (await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'hourly', interval_s: 3600, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` }, ...over })).id;
  t.signal = async (source_id, name, over = {}) => {
    const target_id = (await c.post('/api/v1/admin/targets', { name: `t-${name}` })).id;
    const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id, metric: 'up', source_id, ...over });
    await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0 });
    return s.id;
  };
  t.self = async () => (await pool.request().query("SELECT st.state FROM signal_state st JOIN signal s ON s.id = st.signal_id JOIN signal_category c ON c.id = s.category_id WHERE c.code = 'platform' ORDER BY s.id")).recordset.map(x => x.state);
  t.cyc = () => t.app.engine.runCycle();
  t.close = async () => { await t.app.close(); await fake.close(); await pool.close(); };
  return t;
}

test('stale and "unknown for too long" count from when the next sample was due', () => {
  assert.strictEqual(rag.staleAfterMs(300, 3600), 3900e3);
  assert.strictEqual(rag.staleAfterMs(0, 3600), 0, 'no rule stays no rule');
  const p = { enter_n: 3, exit_n: 2 }; const T0 = Date.parse('2026-12-01T00:00:00Z'); const at = ms => new Date(T0 + ms);
  const from = (st, i = 3600) => rag.escalateFromMs(p, { since_utc: at(0), last_sample_utc: null, last_ok_utc: null, ...st }, i) - T0;
  assert.strictEqual(from({}), 0, 'nothing ever came');
  assert.strictEqual(from({ last_sample_utc: at(-3900e3), last_quality: 'ok' }), 0, 'Gray because they stopped');
  assert.strictEqual(from({ last_sample_utc: at(-10 * MIN), last_quality: 'ok' }), 50 * MIN, 'the one before a maintenance that just ended: the next is still not due');
  assert.strictEqual(from({ last_sample_utc: at(0), last_quality: 'ok', last_reason_code: 'source_unsupported' }), 0, 'nothing is due from a source without a collector');
  assert.deepStrictEqual([['green', 'ok'], ['green', 'collector_fail'], ['red', 'target_fail'], ['gray', 'collector_fail']].map(([state, last_quality]) => rag.staleLimitMs({ state, last_quality }, 300, 3600)), [3900e3, 300e3, 3900e3, 3900e3]);
  assert.strictEqual(rag.staleLimitMs({ state: 'green', last_quality: 'collector_fail' }, 0, 3600), 0);
  assert.strictEqual(from({ last_sample_utc: at(0), last_quality: 'ok' }), HOUR, 'the next one is due in an hour');
  assert.strictEqual(from({ last_sample_utc: at(HOUR), last_quality: 'target_fail' }), 2 * HOUR);
  assert.strictEqual(from({ last_sample_utc: at(9 * HOUR), last_quality: 'ok' }), 0, 'no longer than the count can take (the larger of the two)');
  assert.strictEqual(from({ last_sample_utc: at(2 * HOUR), last_quality: 'ok' }), 3 * HOUR);
  assert.strictEqual(from({ last_sample_utc: at(-MIN), last_ok_utc: at(-10 * MIN), last_quality: 'collector_fail' }), 0, 'a good sample from before the Gray does not outweigh the failure after it');
  assert.strictEqual(from({ last_sample_utc: at(HOUR), last_quality: 'collector_fail' }), 0, 'a failed collection buys no time');
  assert.strictEqual(from({ last_sample_utc: at(HOUR), last_ok_utc: at(0), last_quality: 'collector_fail' }), HOUR, 'nor takes away what the good sample before it gave');
  assert.strictEqual(from({ last_sample_utc: at(0), last_quality: 'ok' }, null), 0);
});

test('an hourly source with the default rules: Green after two samples and for good, the platform never Red', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u6');
  try {
    const sig = await t.signal(await t.source(), 'h');
    const T0 = t.clock;
    for (; t.clock - T0 <= 5 * HOUR; t.clock += 2 * MIN) {
      await t.cyc();
      const m = (t.clock - T0) / MIN; const s = await stateOf(t.pool, sig);
      assert.deepStrictEqual([s.state, s.last_reason_code], m < 60 ? ['gray', 'awaiting_samples'] : ['green', null], `minute ${m}`);
      assert.ok(!(await t.self()).includes('red'), `the platform at minute ${m}`);
    }
    assert.strictEqual(t.fake.hits, 6, 'once at the start and once an hour');
    assert.strictEqual((await t.c.get(`/api/v1/signals/${sig}/series?from=${new Date(T0).toISOString()}&to=${new Date(t.clock).toISOString()}`)).meta.signal.gap_after_s, 3900, 'the chart goes by the same rule');
    // the hourly chart ends a silence as the hourly seconds do, also without a stale rule; a raw one has no gaps then
    await t.pool.request().query(`UPDATE signal SET stale_after_s = 0 WHERE id = ${sig}`);
    const gap = async step => (await t.c.get(`/api/v1/signals/${sig}/series?step=${step}&from=${new Date(T0).toISOString()}&to=${new Date(t.clock).toISOString()}`)).meta.signal.gap_after_s;
    assert.deepStrictEqual([await gap('raw'), await gap('hour')], [0, 3900]);
    await t.pool.request().query(`UPDATE signal SET stale_after_s = 300 WHERE id = ${sig}`);
    // the limit to the millisecond
    const last = async ms => { await t.pool.request().query(`UPDATE signal_state SET last_sample_utc = '${new Date(t.clock - ms).toISOString().slice(0, 23)}' WHERE signal_id = ${sig}`); await t.cyc(); return (await stateOf(t.pool, sig)).last_reason_code; };
    assert.strictEqual(await last(3900e3), null, 'exactly interval + patience: still fresh');
    assert.strictEqual(await last(3900e3 + 1), 'stale');
    assert.ok(!(await transitionsOf(t.pool, sig)).slice(0, -1).some(x => x.reason_code === 'stale'));
  } finally { await t.close(); }
});

test('an hourly source that only fails escalates after gray_escalate_s and stays escalated', { skip: skipNoDb, timeout: 180e3 }, async () => {
  const t = await setup('u6_fail');
  try {
    t.fake.setMode('auth');
    const sig = await t.signal(await t.source(), 'f');
    const T0 = t.clock; const seen = [];
    for (; t.clock - T0 <= 3 * HOUR; t.clock += 5 * MIN) { const r = await t.cyc(); seen.push(r.escalated); }
    const s = await t.pool.request().query(`SELECT ISNULL((SELECT gray_escalate_s FROM rag_policy WHERE signal_id = ${sig}), 0) AS g`);
    const n = s.recordset[0].g / 300;
    assert.ok(n > 0 && n < 12, 'the default is shorter than the interval');
    assert.deepStrictEqual(seen, seen.map((_, i) => (i >= n ? 1 : 0)), 'once, and no coming and going while its reason alternates');
    assert.ok((await stateOf(t.pool, sig)).state === 'gray');
  } finally { await t.close(); }
});

test('an hourly source that can no longer be read is unknown minutes after the failure, not hours', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_lost');
  try {
    const sig = await t.signal(await t.source(), 'l'); const T0 = t.clock;
    await t.cyc(); t.clock = T0 + HOUR; await t.cyc();
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    t.fake.setMode('auth'); t.clock = T0 + 2 * HOUR; await t.cyc();
    const at = async ms => { t.clock = T0 + 2 * HOUR + ms; const r = await t.cyc(); const s = await stateOf(t.pool, sig); return [s.state, s.last_reason_code, r.escalated]; };
    assert.strictEqual((await at(300e3))[0], 'green', 'one failure gets the patience');
    assert.deepStrictEqual(await at(300e3 + 1), ['gray', 'stale', 0]);
    assert.deepStrictEqual(await at(HOUR - 1), ['gray', 'stale', 1], 'and the platform says that it cannot see');
    // the next failure keeps its own reason: an unknown state is not made "stale" between two failures
    assert.strictEqual((await at(HOUR))[1], 'http_auth'); assert.strictEqual((await at(HOUR + 30 * MIN))[1], 'http_auth');
    // read again after hours: the platform stays Red until the signal is known, without a Green in between
    await at(2 * HOUR); t.fake.setMode('ok');
    assert.deepStrictEqual(await at(3 * HOUR), ['gray', 'awaiting_samples', 1]);
    assert.deepStrictEqual(await at(3 * HOUR + 50 * MIN), ['gray', 'awaiting_samples', 1]);
    assert.deepStrictEqual(await at(4 * HOUR), ['green', null, 0]);
  } finally { await t.close(); }
});

test('a maintenance that ends, and a signal switched on again, wait for the next sample without an alarm', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_back', { budgetMs: 100 });
  try {
    const src = await t.source(); const sig = await t.signal(src, 'm', { hold_reason: 'work' }); const T0 = t.clock;
    const q = s => t.pool.request().query(s);
    await t.cyc(); assert.strictEqual((await stateOf(t.pool, sig)).gray_kind, 'hold');
    t.clock = T0 + 10 * MIN; await q(`UPDATE signal SET hold_reason = NULL WHERE id = ${sig}`); await t.cyc();
    const s = await stateOf(t.pool, sig); assert.deepStrictEqual([s.state, s.gray_kind, s.since_utc.getTime()], ['gray', 'unknown', t.clock]);
    for (const m of [26, 59]) { t.clock = T0 + m * MIN; assert.strictEqual((await t.cyc()).escalated, 0, `minute ${m}`); }
    t.clock = T0 + HOUR; await t.cyc(); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    // off for longer than the stale rule, and the first collection after it is slow
    await q(`UPDATE signal SET enabled = 0 WHERE id = ${sig}`); t.clock += 10e3; await t.cyc();
    t.clock += 3 * HOUR; t.fake.setMode('slow'); await q(`UPDATE signal SET enabled = 1 WHERE id = ${sig}; UPDATE source SET timeout_ms = 8000 WHERE id = ${src}`);
    await t.cyc();
    // (a test from diagnostics that holds the source would be the same: it is not being called, and still not stale)
    const b = await stateOf(t.pool, sig); assert.deepStrictEqual([b.state, b.last_reason_code, b.last_sample_utc, b.since_utc.getTime()], ['gray', 'switched_on', null, t.clock]);
    await sleep(3300);
  } finally { await t.close(); }
});

test('switched on again after an unsaved switch-off: the first sample is not wiped by the retry of a commit whose answer was lost', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_again', { budgetMs: 300 });
  const commit = sql.Transaction.prototype.commit;
  try {
    const sig = await t.signal(await t.source(), 'r'); const q = s => t.pool.request().query(s);
    await t.cyc(); t.clock += HOUR; await t.cyc(); assert.strictEqual((await stateOf(t.pool, sig)).state, 'green');
    await q(`UPDATE signal SET enabled = 0 WHERE id = ${sig}`); t.clock += 10e3; let n = 0;
    sql.Transaction.prototype.commit = async function () { if (n++ < 1) { await this.rollback(); throw Object.assign(new Error('constraint'), { number: 547, code: 'EREQUEST' }); } return commit.call(this); };
    await t.cyc(); sql.Transaction.prototype.commit = commit;
    assert.strictEqual((await stateOf(t.pool, sig)).state, 'green', 'the switch-off was not saved');
    await q(`UPDATE signal SET enabled = 1 WHERE id = ${sig}`); t.clock += 10e3; let lost = false;
    sql.Transaction.prototype.commit = async function () { const r = await commit.call(this); if (!lost) { lost = true; throw Object.assign(new Error('gone'), { code: 'ESOCKET' }); } return r; };
    await t.cyc(); sql.Transaction.prototype.commit = commit;
    const s = await stateOf(t.pool, sig); assert.ok(lost);
    assert.deepStrictEqual([s.state, s.last_reason_code, s.pending_count, !!s.last_sample_utc, s.last_value != null], ['gray', 'awaiting_samples', 1, true, true]);
  } finally { sql.Transaction.prototype.commit = commit; await t.close(); }
});

test('a first collection that is slow is not stale; one that never comes escalates also without a stale rule', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_first', { budgetMs: 100 });
  try {
    t.fake.setMode('hang');
    const src = await t.source({ timeout_ms: 3000 });
    const a = await t.signal(src, 'rule'); const b = await t.signal(src, 'never', { stale_after_s: 0 });
    const T0 = t.clock;
    // (a test from diagnostics that hangs keeps the source from being collected at all)
    const testing = t.app.engine.probe((await t.pool.request().query(`SELECT * FROM source WHERE id = ${src}`)).recordset[0]);
    await t.cyc();
    for (const id of [a, b]) { const s = await stateOf(t.pool, id); assert.deepStrictEqual([s.state, s.last_reason_code, s.since_utc.getTime(), s.last_sample_utc], ['gray', 'no_data', T0, null]); }
    t.clock = T0 + 3900e3; assert.strictEqual((await t.cyc()).escalated, 2, 'both are unknown for too long');
    assert.strictEqual((await stateOf(t.pool, a)).last_reason_code, 'no_data');
    t.clock += 1; await t.cyc();
    assert.deepStrictEqual([(await stateOf(t.pool, a)).last_reason_code, (await stateOf(t.pool, b)).last_reason_code], ['stale', 'no_data']);
    assert.strictEqual((await stateOf(t.pool, a)).since_utc.getTime(), T0, 'the same Gray goes on');
    await testing;
  } finally { await t.close(); }
});

test('an answer that is on its way in time is not "too old": a stale rule shorter than a cycle still reaches Green', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_slow', { budgetMs: 100 });
  try {
    t.fake.setMode('slow');   // answers after 3 s
    const sig = await t.signal(await t.source({ timeout_ms: 8000 }), 's', { stale_after_s: 1 }); const T0 = t.clock;
    const state = async () => { await t.cyc(); const s = await stateOf(t.pool, sig); return [s.state, s.last_reason_code, s.pending_count]; };
    await t.cyc(); t.clock = T0 + 6e3; await sleep(3300);
    assert.deepStrictEqual(await state(), ['gray', 'awaiting_samples', 1]);
    t.clock = T0 + HOUR + 9e3;   // its turn came between two cycles: the sample is 3603 s old when the call starts
    assert.deepStrictEqual(await state(), ['gray', 'awaiting_samples', 1], 'called, not answered yet');
    t.clock += 6e3; await sleep(3300);
    assert.strictEqual((await state())[0], 'green');
    t.clock += HOUR - 12e3; assert.strictEqual((await state())[0], 'green', 'not due yet, not old yet');
  } finally { await t.close(); }
});

test('a new, changed or switched-on signal is collected in the next cycle, once', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_now', { budgetMs: 300 });
  try {
    const src = await t.source();
    const next = async () => { const before = t.fake.hits; t.clock += 10e3; await t.cyc(); t.clock += 10e3; await t.cyc(); return t.fake.hits - before; };
    const a = await t.signal(src, 'a');
    assert.strictEqual(await next(), 1, 'the first');
    const b = await t.signal(src, 'b'); const c = await t.signal(src, 'c');
    assert.strictEqual(await next(), 1, 'two more on a source whose turn is an hour away: one collection for both');
    assert.ok((await stateOf(t.pool, b)).last_sample_utc && (await stateOf(t.pool, c)).last_sample_utc);
    assert.strictEqual((await stateOf(t.pool, a)).state, 'green', 'the other signal of the source gets that sample too');
    const q = s => t.pool.request().query(s);
    await q(`UPDATE signal SET name = N'a2', stale_after_s = 400 WHERE id = ${a}`);
    assert.strictEqual(await next(), 0, 'a change that leaves the meaning alone');
    await q(`UPDATE signal SET enabled = 0 WHERE id = ${b}`);
    assert.strictEqual(await next(), 0, 'switched off');
    await q(`UPDATE signal SET config_version = config_version + 1 WHERE id = ${b}`);
    assert.strictEqual(await next(), 0, 'changed while off');
    await q(`UPDATE signal SET enabled = 1 WHERE id = ${b}`);
    assert.strictEqual(await next(), 1, 'switched on');
    await q(`UPDATE signal SET metric = 'latency_ms', config_version = config_version + 1 WHERE id = ${c}`);
    assert.strictEqual(await next(), 1, 'another meaning');
    await q(`UPDATE source SET timeout_ms = 1500 WHERE id = ${src}`);
    assert.strictEqual(await next(), 1, 'another limit of the source: one collection for its signals');
    await q(`UPDATE source SET timeout_ms = 1000 WHERE id = ${src}`); assert.strictEqual(await next(), 1);
    await q(`UPDATE source SET enabled = 0 WHERE id = ${src}`); assert.strictEqual(await next(), 0);
    await q(`UPDATE source SET enabled = 1 WHERE id = ${src}`); assert.strictEqual(await next(), 1, 'its source switched on');

    // asked for while the source is being collected or tested: afterwards, and the wait is no failure
    t.fake.setMode('hang'); t.clock += HOUR; await t.cyc();
    const d = await t.signal(src, 'd'); const during = t.fake.hits;
    t.clock += 10e3; await t.cyc();
    assert.strictEqual(t.fake.hits, during, 'not a second call beside the first');
    await sleep(1300); t.fake.setMode('ok');
    assert.strictEqual(await next(), 1);
    assert.strictEqual((await stateOf(t.pool, d)).last_quality, 'ok');
    t.fake.setMode('hang');
    const row = (await q(`SELECT * FROM source WHERE id = ${src}`)).recordset[0];
    const testing = t.app.engine.probe(row); await sleep(100);
    const e = await t.signal(src, 'e'); const h = t.fake.hits;
    t.clock += 10e3; await t.cyc(); assert.strictEqual(t.fake.hits, h, 'a test holds the source');
    t.fake.setMode('ok'); await testing;
    assert.strictEqual(await next(), 1);
    assert.strictEqual((await stateOf(t.pool, e)).last_quality, 'ok');
    assert.strictEqual((await q("SELECT COUNT(*) AS n FROM sample_raw WHERE reason_code = 'plat_skipped_overrun'")).recordset[0].n, 0);
  } finally { await t.close(); }
});

test('a source type without a collector: not called, said once, named in diagnostics', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const t = await setup('u6_type');
  try {
    const src = await t.source(); const sig = await t.signal(src, 'u');
    await t.pool.request().query(`UPDATE source SET source_type = 'gone_type' WHERE id = ${src}`);
    for (let i = 0; i < 3; i++) { const r = await t.cyc(); assert.deepStrictEqual([r.due, r.collector_fail], [0, 0]); t.clock += 2 * HOUR; }
    assert.strictEqual((await stateOf(t.pool, sig)).last_reason_code, 'source_unsupported');
    assert.strictEqual((await t.pool.request().query(`SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = ${sig}`)).recordset[0].n, 0, 'no made-up sample');
    const said = t.app.logLines.map(l => JSON.parse(l)).filter(e => e.event === 'source_unsupported');
    assert.deepStrictEqual(said, [{ event: 'source_unsupported', source_id: src }]);
    const row = (await t.pool.request().query(`SELECT * FROM source WHERE id = ${src}`)).recordset[0];
    assert.strictEqual((await t.app.engine.probe(row)).samples[0].reason_code, 'source_unsupported');
    const d = await collect({ pool: t.pool, engine: t.app.engine });
    assert.strictEqual(d.sources.find(s => s.id === src).unsupported, true);
    assert.match(shareText(d), new RegExp(`^source#${src}: \\S+ source_unsupported `, 'm'));
    assert.match(shareText({ ...d, events: [{ at: new Date(t.clock).toISOString(), ...said[0] }] }), new RegExp(`event=source_unsupported source_id=${src}$`, 'm'));
  } finally { await t.close(); }
});
