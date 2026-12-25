'use strict';
// U10c: the settings screen and what the server asks before it saves a setting — a value in its limits, a pair that fits
// (cycle and "the data stands still"), a zone it can calculate with, and a yes to what a lower retention limit takes away.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');
const { settings: stored } = require('../src/server/engine');
const { purge, finalize, createMaintenance, writerLock } = require('../src/server/retention');
const { platformAlive } = require('../src/server/db');
const rules = require('../src/server/settings');

const HOUR = 3600e3; const DAY = 24 * HOUR;
const P = k => `/api/v1/admin/settings/${k}`;
const set = (pool, k, v) => pool.request().input('k', sql.NVarChar(64), k).input('v', sql.NVarChar(400), v).query('UPDATE setting SET value = @v WHERE [key] = @k');
const audited = async pool => (await pool.request().query("SELECT entity_id, before_json, after_json FROM audit_log WHERE entity = 'setting' ORDER BY id")).recordset.map(r => [r.entity_id, JSON.parse(r.before_json).value, JSON.parse(r.after_json).value]);
const refusal = async p => { try { await p; } catch (e) { if (!e.body) throw e; return { status: e.status, ...e.body }; } throw new Error('was saved'); };

test('U10c: how a setting is read and checked', () => {
  // read: brought inside the limits; what is no whole number is the default
  assert.deepStrictEqual(['0', '5', '99999', '', 'x', null, '-1', '1.5'].map(v => rules.whole('raw_days', v)), [1, 5, 3650, 30, 30, 30, 30, 30]);
  // read as before this version: spaces around a number are no reason to keep less than was asked for
  assert.deepStrictEqual([rules.whole('raw_days', ' 365 '), rules.whole('accept_hours', ' 72 '), rules.decreases('buffer_max', ' 20000 ', '10000')], [365, 72, true]);
  assert.deepStrictEqual([['raw_days', '30'], ['raw_days', ' 365 '], ['cycle_s', '7200'], ['ack_expire_h', '0000'], ['display_tz', 'No/Such'], ['http_allow', '']].map(x => rules.used(...x)), [null, '365', '3600', '8', 'Asia/Seoul', null]);
  // a yes covers what it was given to, and as far as the clock alone moved it, one hour at most
  const del = h => ({ kind: 'delete', before_utc: h == null ? null : new Date(h * HOUR).toISOString() }); const at = (h, e) => ({ ...e, at_utc: new Date(h * HOUR).toISOString() }); const close = (a, b) => ({ kind: 'close', from_utc: new Date(a * HOUR).toISOString(), before_utc: new Date(b * HOUR).toISOString() });
  assert.deepStrictEqual([[del(5), del(5)], [del(6), del(5)], [at(20.1, del(6)), at(19.9, del(5))], [at(20.9, del(6)), at(20.1, del(5))], [at(22, del(7)), at(20, del(5))], [at(20.5, del(5.5)), at(20.25, del(5.25))], [at(20.5, del(5.6)), at(20.25, del(5.25))], [del(5), del(null)], [del(null), del(null)], [close(2, 5), close(1, 5)], [close(1, 5), close(2, 5)], [{ kind: 'drop', dropped: 3 }, { kind: 'drop', dropped: 2 }], [del(null), 'decrease'], [del(5), {}], [del(null), close(1, 2)]].map(x => rules.covers(...x)),
    [true, false, true, false, false, true, false, false, true, true, false, false, false, false, false]);
  // an acknowledgement: 0 is "does not end", so a number out of range must not become one of the two ends
  assert.deepStrictEqual(['0', '168', '169', '', 'x', '0000'].map(rules.ackHours), [0, 168, 8, 8, 8, 8]);
  assert.deepStrictEqual(['Asia/Seoul', 'Europe/Berlin', 'No/Such', '', undefined].map(rules.zoneOr), ['Asia/Seoul', 'Europe/Berlin', 'Asia/Seoul', 'Asia/Seoul', 'Asia/Seoul']);
  // saved
  for (const v of ['0', '3651', '007', '1.5', ' 5', '+5', '1e2', '']) assert.strictEqual(rules.checkValue('raw_days', v).length, 1, JSON.stringify(v));
  for (const v of ['1', '3650']) assert.deepStrictEqual(rules.checkValue('raw_days', v), []);
  for (const v of ['UTC', 'Asia/Seoul', 'America/New_York']) assert.deepStrictEqual(rules.checkValue('display_tz', v), [], v);
  for (const v of ['+09:00', 'asia/seoul', 'No/Such', 'Asia/Seoul ']) assert.strictEqual(rules.checkValue('display_tz', v).length, 1, v);
  assert.deepStrictEqual(['asia/seoul', '+09:00', 'No/Such'].map(rules.zoneName), ['Asia/Seoul', null, null]);
  // the defaults themselves fit together, and are what the limits allow
  assert.strictEqual(rules.staleShort(10, 30), 0); assert.strictEqual(rules.staleShort(11, 30), 2);
  assert.strictEqual(rules.LIMITS.self_stale_s[0], rules.staleNeeds(rules.LIMITS.cycle_s[0]));
  assert.deepStrictEqual([rules.decreases('raw_days', '30', '29'), rules.decreases('raw_days', '30', '31'), rules.decreases('cycle_s', '30', '1'), rules.decreases('raw_days', 'x', '29')], [true, false, false, true]);
});

test('U10c: what a save of a setting is asked and told', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10c');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    const list = await c.get('/api/v1/admin/settings'); const row = k => list.find(r => r.key === k);
    assert.deepStrictEqual([row('raw_days'), row('cycle_s'), row('display_tz'), row('engine_generation')].map(r => [r.system, r.min, r.max, r.confirm_decrease]),
      [[false, 1, 3650, true], [false, 1, 3600, false], [false, null, null, false], [true, null, null, false]]);
    assert.deepStrictEqual(list.filter(r => /_utc$|_date$|generation/.test(r.key) && !r.system), [], 'what the platform writes is said to be its own');   // (some are there only once written)

    // the same value again: nothing happened, nothing in the trail
    assert.deepStrictEqual(await c.put(P('raw_days'), { value: '30' }), { key: 'raw_days', value: '30' });
    assert.deepStrictEqual(await audited(pool), []);
    for (const [k, v] of [['raw_days', '0'], ['raw_days', '007'], ['ack_expire_h', '0000'], ['display_tz', '+09:00'], ['self_stale_s', '11']]) assert.strictEqual((await refusal(c.put(P(k), { value: v }))).status, 400, `${k}=${v}`);
    assert.strictEqual((await refusal(c.put(P('display_tz'), { value: 'asia/seoul' }))).suggest, 'Asia/Seoul');

    // --- the pair: below two cycles + 10 s a healthy platform would be called stopped
    let r = await refusal(c.put(P('cycle_s'), { value: '11' }));
    assert.deepStrictEqual([r.status, r.error, r.needs], [400, 'stale_too_short', 32]); assert.match(r.errors[0], /32 for this cycle_s/);
    r = await refusal(c.put(P('self_stale_s'), { value: '29' })); assert.deepStrictEqual([r.status, r.error], [400, 'stale_too_short']);
    await c.put(P('self_stale_s'), { value: '60' }); await c.put(P('cycle_s'), { value: '25' });
    // a pair that does not fit, from before this rule: nearer is let through, no nearer is not; other settings are not held up
    await set(pool, 'cycle_s', '60'); await set(pool, 'self_stale_s', '30');
    assert.strictEqual((await refusal(c.put(P('self_stale_s'), { value: '20' }))).error, 'stale_too_short');
    assert.strictEqual((await refusal(c.put(P('cycle_s'), { value: '61' }))).error, 'stale_too_short');
    await c.put(P('self_stale_s'), { value: '100' }); await c.put(P('cycle_s'), { value: '50' }); await c.put(P('raw_days'), { value: '31' });
    await c.put(P('self_stale_s'), { value: '110' });

    // --- a decrease: asked, with the value it is from; a value somebody else changed is a conflict, not a question
    const n = (await audited(pool)).length;
    r = await refusal(c.put(P('raw_days'), { value: '5' }));
    assert.deepStrictEqual([r.status, r.error, r.key, r.from, r.to, r.effect.kind, r.effect.before_utc], [409, 'confirm_needed', 'raw_days', '31', '5', 'delete', null], 'nothing is that old yet');
    for (const body of [{ confirm: r.effect }, { expected_value: '31' }, { expected_value: '31', confirm: true }, { expected_value: '31', confirm: 'decrease' }]) assert.strictEqual((await refusal(c.put(P('raw_days'), { value: '5', ...body }))).error, 'confirm_needed', JSON.stringify(body));
    r = await refusal(c.put(P('raw_days'), { value: '5', expected_value: '30', confirm: r.effect })); assert.deepStrictEqual([r.status, r.error, r.current], [409, 'conflict', { key: 'raw_days', value: '31' }]);
    assert.strictEqual((await audited(pool)).length, n, 'a question writes nothing'); assert.strictEqual((await stored(pool)).raw_days, '31');
    await c.put(P('raw_days'), { value: '5', expected_value: '31', confirm: (await refusal(c.put(P('raw_days'), { value: '5' }))).effect });
    assert.deepStrictEqual((await audited(pool)).at(-1), ['raw_days', '31', '5']);
    await c.put(P('raw_days'), { value: '40' });   // raising takes nothing away
    for (const [k, v, kind] of [['hourly_days', '700', 'delete'], ['heartbeat_days', '6', 'delete'], ['buffer_max', '100', 'drop']]) { r = await refusal(c.put(P(k), { value: v })); assert.deepStrictEqual([r.error, r.effect.kind], ['confirm_needed', kind], k); }
    await c.put(P('collect_max'), { value: '4' });
  } finally { await app.close(); await pool.close(); }
});

test('U10c: what is announced is what the runs then do', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10ceff');
  const app = await startApp(pool);
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const t = await c.post('/api/v1/admin/targets', { name: 'eff' });
    const s = await c.post('/api/v1/admin/signals', { name: 'eff', category_id: cats.app, target_id: t.id, metric: 'v' });
    const h0 = Math.floor(Date.now() / HOUR) * HOUR;
    const at = h => new Date(h);
    // closed hours: every day of the last 20, and the hours around where five days cut
    const hours = [...Array.from({ length: 18 }, (_, i) => h0 - (i + 3) * DAY), ...[-2, -1, 1].map(i => h0 - 5 * DAY + i * HOUR)];
    for (const h of hours) {
      await pool.request().input('s', sql.Int, s.id).input('h', sql.DateTime2(0), at(h)).query(`INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) VALUES (@s, @h, 1, 1, 0, 0);
        INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, DATEADD(minute, 5, @h), 1, 1, 1, 0);
        INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (DATEADD(minute, 5, @h), 1, 0, 0, 0, @h, 0)`);
    }
    const left = async (table, col) => (await pool.request().query(`SELECT ${col} AS at FROM ${table} ${table === 'sample_raw' ? `WHERE signal_id = ${s.id}` : ''} ORDER BY ${col}`)).recordset.map(r => new Date(r.at).getTime());
    const lower = async (k, to) => { const was = (await stored(pool))[k]; const r = await refusal(c.put(P(k), { value: to })); assert.strictEqual(r.error, 'confirm_needed'); await c.put(P(k), { value: to, expected_value: was, confirm: r.effect }); return r.effect; };

    await set(pool, 'finalized_before_utc', at(h0 - 48 * HOUR).toISOString());
    const raw = await lower('raw_days', '5'); const beat = await lower('heartbeat_days', '4');
    assert.ok(Math.abs(Date.parse(raw.before_utc) - (h0 - 5 * DAY)) <= HOUR && Date.parse(raw.before_utc) % HOUR === 0, raw.before_utc);
    const [r0, b0] = [await left('sample_raw', 'observed_utc'), await left('heartbeat', 'at_utc')];
    await purge(pool, new Date(raw.at_utc));
    const [r1, b1] = [await left('sample_raw', 'observed_utc'), await left('heartbeat', 'at_utc')];
    assert.deepStrictEqual(r1, r0.filter(x => x >= Date.parse(raw.before_utc)), 'the raw samples before the time that was announced, and no other');
    assert.ok(r1.length && r1.length < r0.length && b1.length && b1.length < b0.length, 'both sides of the cut were there');
    // (each answer is of its own moment: less than a second lies between them)
    assert.ok(b1.every(x => x >= Date.parse(beat.before_utc) - 5000) && b0.filter(x => x >= Date.parse(beat.before_utc)).every(x => b1.includes(x)));

    // raw samples of an hour not closed yet are kept, however old: the announced time is not later than the closed boundary
    await c.put(P('raw_days'), { value: '30' }); await set(pool, 'finalized_before_utc', at(h0 - 4 * DAY).toISOString());
    const first = (await refusal(c.put(P('raw_days'), { value: '1' }))).effect;
    assert.ok(Date.parse(first.before_utc) <= h0 - 4 * DAY && Date.parse(first.before_utc) > h0 - 6 * DAY, first.before_utc);
    // a signal whose samples say something for a week: an hour still open is judged by them, so none is announced
    const patience = v => pool.request().query(`UPDATE signal SET stale_after_s = ${v} WHERE id = ${s.id}`);
    await patience(30 * 86400); assert.strictEqual((await refusal(c.put(P('raw_days'), { value: '1' }))).effect.before_utc, null);
    const kept = await left('sample_raw', 'observed_utc'); await set(pool, 'raw_days', '1'); await purge(pool, new Date(first.at_utc)); assert.deepStrictEqual(await left('sample_raw', 'observed_utc'), kept, 'and none goes');
    await patience(300); await set(pool, 'raw_days', '30');

    // --- accept_hours: the hours it closes at once
    await c.put(P('accept_hours'), { value: '72' });
    let r = (await refusal(c.put(P('accept_hours'), { value: '24' }))).effect;
    assert.strictEqual(r.kind, 'close'); assert.strictEqual(r.from_utc, at(h0 - 4 * DAY).toISOString());
    await c.put(P('accept_hours'), { value: '24', expected_value: '72', confirm: r });
    await finalize(pool, { maxHours: 200, now: new Date(r.at_utc) });
    assert.strictEqual(new Date((await stored(pool)).finalized_before_utc).toISOString(), r.before_utc, 'closed up to what was announced');
    await c.put(P('accept_hours'), { value: '48' }); await set(pool, 'finalized_before_utc', at(h0 - 10 * HOUR).toISOString());
    r = (await refusal(c.put(P('accept_hours'), { value: '24' }))).effect; assert.deepStrictEqual([r.from_utc, r.before_utc], [null, null], 'already closed further than that');
    // nothing was ever closed: it begins with the first hour there is anything of
    await set(pool, 'finalized_before_utc', ''); await pool.request().query('DELETE state_transition'); const least = (await pool.request().query('SELECT MIN(hour_utc) AS h FROM bucket_state')).recordset[0].h;
    r = (await refusal(c.put(P('accept_hours'), { value: '24' }))).effect; assert.strictEqual(r.from_utc, least.toISOString());
  } finally { await app.close(); await pool.close(); }
});

test('U10c: a limit that was raised holds for the run that is going on', { skip: skipNoDb, timeout: 120e3 }, async () => {
  const pool = await freshDb('u10crun');
  const app = await startApp(pool); const query = sql.Request.prototype.query;
  // `act` runs once, right after the first statement that matches: what the run read there is already old
  const after = (re, act) => { let done = false; sql.Request.prototype.query = async function (text, ...x) { const out = await query.call(this, text, ...x); if (!done && re.test(text)) { done = true; await act(); } return out; }; };
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const t = await c.post('/api/v1/admin/targets', { name: 'run' }); const s = await c.post('/api/v1/admin/signals', { name: 'run', category_id: cats.app, target_id: t.id, metric: 'v' });
    const h0 = Math.floor(Date.now() / HOUR) * HOUR; const count = async table => (await query.call(pool.request(), `SELECT COUNT(*) AS n FROM ${table} WHERE signal_id = ${s.id}`)).recordset[0].n;
    for (const back of [60, 61, 62]) await pool.request().input('s', sql.Int, s.id).input('h', sql.DateTime2(0), new Date(h0 - back * HOUR)).query(`INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) VALUES (@s, @h, 1, 1, 0, 0);
      INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, DATEADD(minute, 5, @h), 1, 1, 1, 0);
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, is_final) VALUES (@s, @h, 1, 1, 0, 0, 1)`);
    await set(pool, 'finalized_before_utc', new Date(h0 - 30 * HOUR).toISOString());

    await set(pool, 'raw_days', '1'); after(/ix_bucket_state_work/, () => c.put(P('raw_days'), { value: '30' }));
    await purge(pool); assert.strictEqual(await count('sample_raw'), 3, 'raw samples: saved between the choice and the deletion');
    // how long the signal's samples hold, raised there too: an hour still open is judged by them
    await set(pool, 'raw_days', '1'); after(/ix_bucket_state_work/, () => query.call(pool.request(), `UPDATE signal SET stale_after_s = 604800 WHERE id = ${s.id}`));
    await purge(pool); assert.strictEqual(await count('sample_raw'), 3, 'a longer stale rule');
    await query.call(pool.request(), `UPDATE signal SET stale_after_s = 300 WHERE id = ${s.id}`);
    // many that stay, all of one hour (here: late samples not summarized yet): passed once, not again and again
    await query.call(pool.request(), `INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) SELECT TOP (120) ${s.id}, '${new Date(h0 - 63 * HOUR).toISOString().slice(0, 19)}', 100 + ROW_NUMBER() OVER (ORDER BY object_id), 1, 1, 0 FROM sys.all_objects`);
    let looks = 0; sql.Request.prototype.query = function (text, ...x) { if (/ix_bucket_state_work/.test(text)) looks++; return query.call(this, text, ...x); };
    await purge(pool); assert.ok(looks <= 4, `${looks} looks`); assert.deepStrictEqual([await count('sample_raw'), await count('bucket_state')], [0, 120], 'and what is due behind them goes');
    await query.call(pool.request(), 'DELETE bucket_state WHERE config_version > 1');
    await set(pool, 'raw_days', '30');
    await query.call(pool.request(), `INSERT bucket_state (signal_id, hour_utc, config_version, is_final, dirty, max_seq) SELECT signal_id, hour_utc, 1, 1, 0, 0 FROM sample_hourly WHERE signal_id = ${s.id}`);
    await set(pool, 'hourly_days', '1'); after(/hourly_purged_before_utc|SELECT id FROM signal$/, () => c.put(P('hourly_days'), { value: '730' }));
    await purge(pool); assert.strictEqual(await count('sample_hourly'), 3, 'hourly rows');
    assert.ok(!(await stored(pool)).hourly_purged_before_utc, 'and no report says that some went');

    // the closing: raised after the first of six hours
    sql.Request.prototype.query = query; await set(pool, 'accept_hours', '24'); await finalize(pool, { maxHours: 1 });
    assert.strictEqual((await stored(pool)).finalized_before_utc, new Date(h0 - 29 * HOUR).toISOString());
    // (between the look at what is due and the lock it is closed under)
    { let done = false; sql.Request.prototype.query = async function (text, ...x) { if (!done && /mmp_storage_writer/.test(text)) { done = true; await c.put(P('accept_hours'), { value: '72' }); } return query.call(this, text, ...x); }; }
    assert.strictEqual((await finalize(pool, { maxHours: 24 })).hours, 0); sql.Request.prototype.query = query;
    assert.strictEqual((await stored(pool)).finalized_before_utc, new Date(h0 - 29 * HOUR).toISOString());

    // the yes was to nothing being lost; an hour has been closed since: asked again, with what goes now
    await set(pool, 'finalized_before_utc', new Date(h0 - 90 * HOUR).toISOString());
    const was = (await stored(pool)).raw_days; const said = await refusal(c.put(P('raw_days'), { value: '1' })); assert.strictEqual(said.effect.before_utc, null);
    await set(pool, 'finalized_before_utc', new Date(h0 - 30 * HOUR).toISOString());
    const again = await refusal(c.put(P('raw_days'), { value: '1', expected_value: was, confirm: said.effect }));
    assert.deepStrictEqual([again.error, again.effect.before_utc, (await stored(pool)).raw_days], ['confirm_needed', new Date(h0 - 59 * HOUR).toISOString(), was]);

    // a save waits for the step that is deleting or closing right now
    const tx = new sql.Transaction(pool); await tx.begin(); await writerLock(() => new sql.Request(tx));
    try { assert.strictEqual((await refusal(c.put(P('raw_days'), { value: '40' }))).status, 503); } finally { await tx.rollback(); }
    await c.put(P('raw_days'), { value: '40' });

    // a stored cycle no int can double: the question whether another platform is alive is answered all the same
    await set(pool, 'cycle_s', '2147483647'); assert.strictEqual(typeof await platformAlive(() => pool.request(), 120), 'boolean');
  } finally { sql.Request.prototype.query = query; await app.close(); await pool.close(); }
});

test('U10c: a zone that is none, stored around the API, stops nothing', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u10ctz');
  const app = await startApp(pool);
  try {
    const c = await client(app.base);
    await set(pool, 'display_tz', 'No/Such'); await set(pool, 'self_stale_s', 'soon'); await set(pool, 'retention_hour_local', '0'); await set(pool, 'last_purge_local_date', '');
    const p = (await c.get('/api/v1/summary')).platform; assert.deepStrictEqual([p.display_tz, p.self_stale_s], ['Asia/Seoul', 30]);
    const logs = []; await createMaintenance({ pool, log: e => logs.push(e) })(await stored(pool));
    assert.ok(logs.some(e => e.event === 'purge') && !logs.some(e => /failed/.test(e.event)), JSON.stringify(logs));
    assert.notStrictEqual((await stored(pool)).last_purge_local_date, '', 'the daily purge ran');
    assert.strictEqual((await c.get('/api/v1/reports/monthly?month=2026-11')).display_tz, 'Asia/Seoul');
  } finally { await app.close(); await pool.close(); }
});

test('U10c: the settings screen', { skip: skipNoDb || skipNoBrowser, timeout: 120e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10cweb');
  const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    let asked = 0; page.on('dialog', d => { asked++; d.accept(); });
    await page.goto(`${app.base}/#/admin/settings`);
    const root = page.locator('[data-testid=admin-settings]'); await root.waitFor({ timeout: 10000 });
    const cell = k => root.locator(`tr[data-key="${k}"] td`).nth(1); const form = page.locator('[data-testid=setting-form]');
    const open = async k => { await root.locator(`button[data-key="${k}"]`).click(); await form.waitFor(); };
    const save = () => form.locator('button[type=submit]').click();
    const saved = () => root.locator('[role=status] .ok');
    const val = async k => (await stored(pool))[k];
    assert.deepStrictEqual([await root.locator('tr[data-key="engine_generation"]').count(), await page.locator('[data-testid=settings-system] tr').count()], [0, (await c.get('/api/v1/admin/settings')).filter(r => r.system).length], 'what the platform writes is not offered for change');
    // every setting a person may change has words
    for (const tr of await root.locator('tbody tr[data-key]').all()) { const k = await tr.getAttribute('data-key'); assert.ok(!(await tr.locator('td').first().innerText()).startsWith(k), `${k} has a name`); }

    // a number out of range is said here, at the field, and not sent
    await open('collect_max'); assert.strictEqual(await page.evaluate(() => document.activeElement.id), 'fld-setting');
    await page.fill('#fld-setting', '65'); await save(); await form.locator('#set-err').waitFor();
    assert.strictEqual(await page.getAttribute('#fld-setting', 'aria-invalid'), 'true'); assert.strictEqual(await val('collect_max'), '8');
    await page.fill('#fld-setting', '4'); await save(); await saved().waitFor();
    assert.strictEqual(await val('collect_max'), '4'); await page.waitForFunction(() => /^4/.test(document.querySelector('tr[data-key="collect_max"] td:nth-child(2)').textContent));
    assert.strictEqual(await page.evaluate(() => document.activeElement.dataset.key), 'collect_max', 'back at the row it was opened from');

    // the pair, with the number it needs
    await open('cycle_s'); await page.fill('#fld-setting', '20'); await save(); await form.locator('#set-err').waitFor(); assert.match(await form.locator('#set-err').innerText(), /50초/);
    // (the cycle was changed by somebody else since the list was read: the number is of now)
    await set(pool, 'cycle_s', '15'); await open('self_stale_s'); asked = 0; await page.fill('#fld-setting', '29'); await save(); await form.locator('#set-err').waitFor(); assert.match(await form.locator('#set-err').innerText(), /40초/); await set(pool, 'cycle_s', '10');
    // leaving a change asks; opening another row then starts from that row's value
    await open('raw_days'); assert.strictEqual(asked, 1); assert.strictEqual(await page.inputValue('#fld-setting'), '30');

    // somebody else changed it: said with the value of now, kept what was typed; saving again is of that value
    await c.put(P('raw_days'), { value: '60' });
    await page.fill('#fld-setting', '90'); await save(); await page.locator('[data-testid=set-conflict]').waitFor();
    assert.match(await page.locator('[data-testid=set-conflict]').innerText(), /60일/); assert.deepStrictEqual([await page.inputValue('#fld-setting'), await val('raw_days')], ['90', '60']);
    await save(); await saved().waitFor(); assert.strictEqual(await val('raw_days'), '90');

    // a decrease is asked with what it takes; back keeps what was typed, and typing again takes the question away
    await open('raw_days'); await page.fill('#fld-setting', '10'); await save(); const ask = page.locator('[data-testid=set-confirm]'); await ask.waitFor();
    assert.match(await ask.innerText(), /90일에서 10일/); assert.strictEqual(await val('raw_days'), '90');
    await ask.locator('button:text-is("돌아가기")').click(); assert.strictEqual(await ask.count(), 0); assert.strictEqual(await page.inputValue('#fld-setting'), '10');
    await save(); await ask.waitFor(); await page.fill('#fld-setting', '11'); assert.strictEqual(await ask.count(), 0, 'the yes would be to another number');
    await save(); await ask.waitFor(); await ask.locator('button.primary').click(); await saved().waitFor(); assert.strictEqual(await val('raw_days'), '11');

    // where HTTP may connect: both lists, then the yes; empty is a value
    await open('http_allow'); await page.fill('#fld-setting', ''); await save(); await ask.waitFor();
    assert.match(await ask.innerText(), /loopback,private/); assert.match(await ask.innerText(), /비어 있음/); assert.strictEqual(await val('http_allow'), 'loopback,private');
    await ask.locator('button.primary').click(); await saved().waitFor(); assert.strictEqual(await val('http_allow'), '');
    await open('http_allow'); await page.fill('#fld-setting', 'example.com'); await save(); await ask.waitFor(); await ask.locator('button.primary').click(); await form.locator('#set-err').waitFor();
    assert.strictEqual(await val('http_allow'), ''); await page.fill('#fld-setting', '');

    // the zone: by its name, spelled as the browsers know it
    await open('display_tz'); await page.fill('#fld-setting', 'asia/seoul'); await save(); await form.locator('#set-err').waitFor(); assert.match(await form.locator('#set-err').innerText(), /Asia\/Seoul/);
    await page.fill('#fld-setting', 'Asia/Seoul');

    // the trail names the setting as the screen does, and leads back to it
    await form.locator('[data-testid=history-link]').click(); await page.waitForFunction(() => location.hash.startsWith('#/admin/audit'));
    await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/audit?entity=setting`);
    const first = page.locator('li[data-id]', { hasText: '원자료 보관' }).first(); await first.waitFor({ timeout: 10000 }); await first.locator('summary').click();
    await first.locator('a').click(); await root.waitFor(); assert.strictEqual(new URL(page.url()).hash, '#/admin/settings');
    // a stored value that is not used as it stands is shown with the one that is
    await set(pool, 'cycle_s', '7200'); await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/settings`); await root.waitFor(); assert.match(await cell('cycle_s').innerText(), /7200초[^]*3600초/); await set(pool, 'cycle_s', '10');
    // on a phone the page itself does not scroll sideways
    await page.setViewportSize({ width: 390, height: 800 }); await open('http_allow');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll');
    assert.deepStrictEqual(errors, []);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
