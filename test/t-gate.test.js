'use strict';
// T-GATE (S-34): at most collect_max adapter calls at a time. A place goes back when the adapter call has really ended;
// a source waiting in line is not started once it is stale or a stop has begun, and is never recorded as a failure for that.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sql, skipNoDb, freshDb, sleep } = require('./helpers');
const { createEngine } = require('../src/server/engine');
const { adapters, register } = require('../src/server/collectors');
const { createGate } = require('../src/server/gate');

const q = async (pool, text) => (await pool.request().query(text)).recordset;
const one = async (pool, text) => (await q(pool, text))[0];

// a test adapter: counts calls and how many run at once; cfg.ms: takes that long; cfg.block: until released (or, unless
// cfg.deaf, cancelled)
const ctl = { active: 0, peak: 0, calls: {}, release: {} };
const T_GATE = {
  type: 't_gate', validate: () => [], readOnly: cfg => (cfg.deny ? 'would change something' : null), denied: 'http_method_denied',
  async collect(cfg, ctx) {
    ctl.calls[cfg.n] = (ctl.calls[cfg.n] || 0) + 1;
    ctl.active++; ctl.peak = Math.max(ctl.peak, ctl.active);
    ctl.allow = ctl.allow || {}; ctl.allow[cfg.n] = ctx.http_allow;
    try {
      if (cfg.ms) await sleep(cfg.ms);
      if (cfg.block) await new Promise(res => { ctl.release[cfg.n] = res; if (!cfg.deaf && ctx.signal) ctx.signal.addEventListener('abort', () => res(), { once: true }); });
      return [{ metric: 'up', value: 1, quality: 'ok' }];
    } finally { ctl.active--; }
  },
};

async function setup(name, opts = {}) {
  const pool = await freshDb(name);
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-gate-'));
  const events = [];
  const engine = createEngine({ pool, log: o => events.push(o), logDir, budgetMs: 3000, graceMs: 300, ...opts });
  await engine.startup();
  const cat = (await one(pool, "SELECT id FROM signal_category WHERE code = 'app'")).id;
  const mk = async (n, cfg = {}, timeout = 2000) => {
    const tid = (await one(pool, `INSERT target (name) OUTPUT inserted.id VALUES (N't-${n}')`)).id;
    const src = (await pool.request().input('c', sql.NVarChar(sql.MAX), JSON.stringify({ n, ...cfg }))
      .query(`INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) OUTPUT inserted.id VALUES ('t_gate', 'agentless', N'${n}', @c, 1, ${timeout}, 100, 1048576)`)).recordset[0].id;
    const id = (await one(pool, `INSERT signal (name, category_id, target_id, metric, source_id) OUTPUT inserted.id VALUES (N'${n}', ${cat}, ${tid}, 'up', ${src})`)).id;
    return { n, id, src };
  };
  const raws = async id => q(pool, `SELECT quality, reason_code FROM sample_raw WHERE signal_id = ${id} ORDER BY ingest_seq`);
  const setMax = v => pool.request().query(`UPDATE setting SET value = '${v}' WHERE [key] = 'collect_max'`);
  return { pool, engine, events, mk, raws, setMax, cyc: () => engine.runCycle({ force: true }), close: async () => { for (const r of Object.values(ctl.release)) r(); await engine.stop(); await pool.close(); } };
}
const reset = () => { ctl.active = 0; ctl.peak = 0; ctl.calls = {}; ctl.release = {}; };

test('gate: first come first served, never over the limit, stale or closed waiters are not started', async () => {
  const g = createGate(2);
  const a = await g.acquire(); const b = await g.acquire();
  assert.deepStrictEqual([g.running, g.queued, g.tryAcquire()], [2, 0, null]);
  const order = [];
  const c = g.acquire().then(r => { order.push('c'); return r; });
  const stale = g.acquire(() => false).then(r => { order.push(r ? 'stale-started' : 'stale-dropped'); return r; });
  const d = g.acquire().then(r => { order.push('d'); return r; });
  assert.strictEqual(g.queued, 3);
  a(); a();   // giving a place back twice counts once
  const rc = await c;
  assert.deepStrictEqual([g.running, g.queued], [2, 2]);
  rc();
  assert.strictEqual(await stale, null);
  const rd = await d;
  assert.deepStrictEqual(order, ['c', 'stale-dropped', 'd']);
  const late = g.acquire();
  g.close();
  assert.strictEqual(await late, null, 'closing ends the line');
  assert.strictEqual(await g.acquire(), null);
  assert.strictEqual(g.tryAcquire(), null);
  const free = createGate(2);
  assert.strictEqual(await free.acquire(() => false), null, 'a caller that is already stale gets no place, even when one is free');
  assert.strictEqual(free.running, 0);
  b(); rd();
  g.open(); g.setMax(1);
  const x = await g.acquire();
  const y = g.acquire();
  g.setMax(3);   // raising the limit wakes those waiting
  (await y)(); x();
  assert.deepStrictEqual([g.running, g.queued, g.max], [0, 0, 3]);
});

test('T-GATE: collect_max calls at a time, everything still collected, each deadline from its own start', { skip: skipNoDb, timeout: 120e3 }, async () => {
  register(T_GATE); reset();
  const t = await setup('gate');
  try {
    await t.setMax(2);
    const five = [];
    for (let i = 0; i < 5; i++) five.push(await t.mk(`s${i}`, { ms: 250 }));
    const r = await t.cyc();
    assert.strictEqual(ctl.peak, 2, 'never more than collect_max at once');
    assert.strictEqual(r.sources_run, 5);
    for (const s of five) assert.deepStrictEqual((await t.raws(s.id)).map(x => x.quality), [0], `${s.n} collected`);
    assert.deepStrictEqual([t.engine.health.gate.max, t.engine.health.gate.running, t.engine.health.gate.queued], [2, 0, 0]);
    // the limit follows the setting
    await t.setMax(3); reset();
    await t.cyc();
    assert.strictEqual(ctl.peak, 3);

    // one at a time, three sources of 400 ms each with a 500 ms timeout (+300 ms grace): the third starts after 800 ms —
    // a deadline counted from the moment it joined the line would have passed by then
    await t.pool.request().query('UPDATE source SET enabled = 0');
    await t.setMax(1);
    const three = [];
    for (let i = 0; i < 3; i++) three.push(await t.mk(`d${i}`, { ms: 400 }, 500));
    await t.cyc();
    for (const s of three) assert.deepStrictEqual((await t.raws(s.id)).map(x => [x.quality, x.reason_code]), [[0, null]], `${s.n}: its deadline started when it did`);
  } finally { await t.close(); adapters.delete('t_gate'); }
});

test('T-GATE: waiting counts as running; a call that never ends keeps its place; a stale or stopped waiter is not started', { skip: skipNoDb, timeout: 120e3 }, async () => {
  register(T_GATE); reset();
  const t = await setup('gate_wait', { budgetMs: 150 });
  try {
    await t.setMax(1);
    const a = await t.mk('a', { block: true }, 20000);
    const b = await t.mk('b', {}, 2000);
    await t.cyc();   // a runs (blocked), b waits in line
    assert.deepStrictEqual([ctl.calls.a, ctl.calls.b, t.engine.health.gate.running, t.engine.health.gate.queued], [1, undefined, 1, 1]);
    assert.strictEqual(t.engine.gateFree, false);
    // a source test does not join the line
    assert.deepStrictEqual(await t.engine.probe({ id: -1, source_type: 't_gate', config_json: '{"n":"p"}', timeout_ms: 1000, max_rows: 1, max_bytes: 1024 }), { busy: true });
    assert.strictEqual(ctl.calls.p, undefined);
    let audited = 0;
    assert.deepStrictEqual(await t.engine.probe({ id: -1, source_type: 't_gate', config_json: '{"n":"p"}', timeout_ms: 1000, max_rows: 1, max_bytes: 1024 }, { before: () => { audited++; } }), { busy: true });
    assert.strictEqual(audited, 0, 'a test that got no place leaves no audit row');
    // due again while it still waits: counted, but no failure sample — no call of it has started
    await t.cyc();
    assert.deepStrictEqual(await t.raws(b.id), []);
    assert.strictEqual(t.engine.sourceStats.get(b.src).queue_skips, 1);
    // (a call in flight that is due again is an overrun, as before)
    assert.deepStrictEqual((await t.raws(a.id)).map(x => x.reason_code), ['plat_skipped_overrun']);
    // its source is changed while it waits (and a cycle has read that): when the place comes, it is not started with the
    // old configuration — no sample for that; the next cycle collects it with the new one
    await t.pool.request().query(`UPDATE source SET config_json = '{"n":"b2"}', updated_utc = DATEADD(second, 1, SYSUTCDATETIME()) WHERE id = ${b.src}`);
    await t.cyc();
    const before = (await t.raws(b.id)).length;
    ctl.release.a();
    await sleep(100);
    assert.deepStrictEqual([ctl.calls.b, ctl.calls.b2], [undefined, undefined], 'the waiting call was dropped, not run with the old configuration');
    await t.pool.request().query(`UPDATE source SET config_json = '{"n":"a2"}' , updated_utc = DATEADD(second, 2, SYSUTCDATETIME()) WHERE id = ${a.src}`);
    await t.cyc();
    assert.strictEqual(ctl.calls.b2, 1, 'collected by the next cycle with what is saved now');
    assert.ok((await t.raws(b.id)).length > before);
    assert.ok((await t.raws(b.id)).every(x => x.quality === 0), 'neither waiting in line nor being dropped from it is a failure');

    // a call that ignores its cancel: the engine stops waiting at the deadline, but the place stays taken — the limit
    // holds — and the log says who is starving whom
    await t.pool.request().query(`UPDATE source SET config_json = '{"n":"deaf","block":true,"deaf":true}', timeout_ms = 200, updated_utc = DATEADD(second, 3, SYSUTCDATETIME()) WHERE id = ${a.src}`);
    await t.cyc();
    await sleep(700);   // past its deadline (200 + 300 ms)
    await t.cyc(); await t.cyc();
    const gate = t.engine.health.gate;
    assert.deepStrictEqual([gate.running, gate.abandoned, ctl.active], [1, 1, 1], 'still one call in flight: the one nobody waits for any more');
    assert.ok(gate.queued >= 1);
    assert.ok(t.events.some(e => e.event === 'collect_gate_starved' && e.abandoned === 1));
    const b2calls = ctl.calls.b2;
    ctl.release.deaf();
    await sleep(100);
    assert.strictEqual(ctl.calls.b2, b2calls + 1, 'the place came back when the call really ended');

    // a source test whose adapter ignores the cancel: it keeps its place too, and that is visible
    const pr = await t.engine.probe({ id: -2, source_type: 't_gate', config_json: '{"n":"pdeaf","block":true,"deaf":true}', timeout_ms: 200, max_rows: 1, max_bytes: 1024 });
    assert.strictEqual(pr.timed_out, true);
    assert.deepStrictEqual([t.engine.health.gate.running, t.engine.health.gate.abandoned, t.engine.gateFree], [1, 1, false]);
    ctl.release.pdeaf();
    await sleep(50);
    assert.deepStrictEqual([t.engine.health.gate.running, t.engine.health.gate.abandoned], [0, 0]);

    // stop: what waits in line is not started and leaves no failure
    await t.pool.request().query(`UPDATE source SET config_json = '{"n":"hold","block":true}', timeout_ms = 20000, updated_utc = DATEADD(second, 4, SYSUTCDATETIME()) WHERE id = ${a.src}`);
    await sleep(300);
    await t.cyc(); await t.cyc();
    assert.strictEqual(ctl.calls.hold, 1);
    const rowsB = (await t.raws(b.id)).length; const callsB = ctl.calls.b2;
    const t0 = Date.now();
    const out = await t.engine.stop();
    assert.ok(Date.now() - t0 < 3000, `stopped in ${Date.now() - t0} ms`);
    assert.strictEqual(ctl.calls.b2, callsB, 'nothing started after the stop began');
    assert.strictEqual((await t.raws(b.id)).length, rowsB);
    assert.strictEqual(out.abandoned, 0, 'the blocked call was cancelled and returned');
  } finally { await t.close(); adapters.delete('t_gate'); }
});

test('A collector that says a configuration would change something is never called with it: by no cycle and no test', { skip: skipNoDb, timeout: 60e3 }, async () => {
  assert.throws(() => register({ ...T_GATE, readOnly: undefined }), /read-only/, 'a collector without the rule cannot be registered');
  assert.throws(() => register({ ...T_GATE, denied: undefined }), /read-only/);
  register(T_GATE); reset();
  const t = await setup('gate_deny');
  try {
    await t.pool.request().query("INSERT failure_class_map (source_type, reason_code, default_class) VALUES ('t_gate', 'http_method_denied', 'collector')");
    const a = await t.mk('a', { deny: true }); await t.mk('b');
    await t.cyc();
    assert.deepStrictEqual([ctl.calls.a, ctl.calls.b], [undefined, 1]);
    assert.deepStrictEqual((await t.raws(a.id)).map(x => x.reason_code), ['http_method_denied'], 'unknown, with the collector\'s own word for it');
    assert.strictEqual((await one(t.pool, `SELECT state FROM signal_state WHERE signal_id = ${a.id}`)).state, 'gray');
    const src = { id: a.src, source_type: 't_gate', config_json: '{"n":"a","deny":true}', timeout_ms: 1000, max_rows: 1, max_bytes: 1024 };
    for (const x of [src, { ...src, id: -1 }]) assert.deepStrictEqual((await t.engine.probe(x)).samples.map(s => s.reason_code), ['http_method_denied']);
    assert.strictEqual(ctl.calls.a, undefined);
  } finally { await t.close(); adapters.delete('t_gate'); }
});

test('T-GATE: a save by an administrator keeps a waiting call from starting on what was read before', { skip: skipNoDb, timeout: 60e3 }, async () => {
  register(T_GATE); reset();
  const t = await setup('gate_epoch', { budgetMs: 150 });
  try {
    await t.setMax(1);
    await t.mk('a', { block: true }, 20000);
    await t.mk('b', {}, 2000);
    await t.cyc();   // a runs (blocked), b waits in line
    t.engine.configChanged();   // what the API does after a source, signal or target was saved — no cycle has read it yet
    ctl.release.a();
    await sleep(100);
    assert.strictEqual(ctl.calls.b, undefined, 'not started on the configuration from before the save');
    await t.cyc();   // a first again (one place), b behind it — on what this cycle read
    ctl.release.a();
    await sleep(100);
    assert.strictEqual(ctl.calls.b, 1, 'collected by the next cycle, which read again');
  } finally { await t.close(); adapters.delete('t_gate'); }
});

test('T-GATE: a call that waited in line runs on the destination policy read last, not the one of the cycle that queued it', { skip: skipNoDb, timeout: 60e3 }, async () => {
  register(T_GATE); reset(); ctl.allow = {};
  const t = await setup('gate_allow', { budgetMs: 150 });
  try {
    await t.setMax(1);
    await t.mk('a', { block: true }, 20000);
    await t.mk('b', {}, 2000);
    await t.cyc();   // a runs, b waits
    assert.deepStrictEqual([ctl.allow.a, ctl.calls.b], ['loopback,private', undefined]);
    await t.pool.request().query("UPDATE setting SET value = '10.9.8.0/24' WHERE [key] = 'http_allow'");
    await t.cyc();   // the change is read while b still waits
    ctl.release.a();
    await sleep(100);
    assert.strictEqual(ctl.calls.b, 1);
    assert.strictEqual(ctl.allow.b, '10.9.8.0/24', 'the policy that was withdrawn meanwhile is not used');
  } finally { await t.close(); adapters.delete('t_gate'); }
});

test('T-GATE: an HTTP source test that cannot read the destination policy dials nothing (never an older policy)', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const { createFakeTarget } = require('../tools/fake-target');
  const t = await setup('gate_policy');
  const f = createFakeTarget(); const port = await f.listen();
  try {
    const row = { id: -1, source_type: 'http_check', config_json: JSON.stringify({ url: `http://127.0.0.1:${port}/health` }), timeout_ms: 1000, max_rows: 1, max_bytes: 65536 };
    await t.cyc();   // the engine has read "loopback,private"
    let audited = 0;
    assert.strictEqual((await t.engine.probe(row, { before: () => { audited++; } })).samples[0].quality, 'ok');
    assert.deepStrictEqual([f.hits, audited], [1, 1]);
    const real = t.pool.request.bind(t.pool);
    t.pool.request = () => { const r = real(); const q = r.query.bind(r); r.query = (text, ...a) => (/FROM setting$/.test(text) ? Promise.reject(Object.assign(new Error('deadlocked'), { number: 1205 })) : q(text, ...a)); return r; };
    let out;
    try { out = await t.engine.probe(row, { before: () => { audited++; } }); } finally { t.pool.request = real; }
    assert.deepStrictEqual(out.samples.map(x => [x.quality, x.reason_code]), [['collector_fail', 'plat_internal']]);
    assert.deepStrictEqual([f.hits, audited, t.engine.probingCount, t.engine.gateFree], [1, 1, 0, true], 'nothing dialled, nothing audited, place given back');
    // the row is gone (a damaged database): nothing is allowed, in a test and in a cycle
    await t.pool.request().query("DELETE setting WHERE [key] = 'http_allow'");
    assert.strictEqual((await t.engine.probe(row)).samples[0].reason_code, 'plat_internal');
    assert.strictEqual(f.hits, 1);
  } finally { await f.close(); await t.close(); }
});
