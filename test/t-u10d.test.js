'use strict';
// U10d: a signal's past — closed alerts of one signal and of a stretch of time, the moment read on a chart, the change
// history in full, and the administration tables that say what a row is about.
const test = require('node:test');
const assert = require('node:assert');
const { sql, skipNoDb, freshDb, startApp, client, catIds, sleep, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const MIN = 60e3; const HOUR = 60 * MIN;
const rowsOf = async (pool, q) => (await pool.request().query(q)).recordset;
// closed alerts of one signal, ended so many hours ago, in the order given
async function closed(pool, id, ends, reason = 'recovered') {
  for (const h of ends) await pool.request().input('s', sql.Int, id).input('e', sql.DateTime2(3), new Date(Date.now() - h * HOUR)).input('r', sql.NVarChar(32), reason)
    .query("INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, resolved_utc, resolved_reason) VALUES (CONCAT('d', NEWID()), @s, 'resolved', 'x', DATEADD(minute, -10, @e), @e, @r)");
}
async function plant(c) {
  const cats = await catIds(c);
  const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h', interval_s: 60, timeout_ms: 2000, config_json: { url: 'http://127.0.0.1:9/health' } });
  const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
  const sig = {}; for (const [name, metric] of [['oil', 'up'], ['belt', 'latency_ms']]) sig[name] = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric, source_id: src.id });
  return { cats, src, tg, sig };
}

test('U10d: the closed alerts of one signal', { skip: skipNoDb, timeout: 60e3 }, async () => {
  const pool = await freshDb('u10d'); const app = await startApp(pool);
  try {
    const c = await client(app.base); const { sig } = await plant(c);
    await closed(pool, sig.oil.id, [30, 5, 1]); await closed(pool, sig.belt.id, [4]);
    const list = async q => (await c.get(`/api/v1/alerts?status=resolved&${q}`)).map(a => a.signal_name);
    assert.deepStrictEqual(await list(''), ['belt', 'oil', 'oil', 'oil']);
    assert.deepStrictEqual(await list(`signal_id=${sig.belt.id}`), ['belt']);
    assert.deepStrictEqual(await list(`signal_id=${sig.oil.id}&limit=2`), ['oil', 'oil']);
    assert.deepStrictEqual(await list(`signal_id=${sig.oil.id}&from=${new Date(Date.now() - 24 * HOUR).toISOString()}&to=${new Date(Date.now() - 2 * HOUR).toISOString()}`), ['oil']);
    assert.deepStrictEqual(await list('signal_id=2147483647'), []);
    const no = async q => { try { await c.get(`/api/v1/alerts?${q}`); } catch (e) { return [e.status, e.body.error]; } throw new Error(`answered: ${q}`); };
    for (const v of ['0', '-1', '1.5', 'x', '2147483648', '01']) assert.deepStrictEqual(await no(`status=resolved&signal_id=${v}`), [400, 'bad_signal_id'], v);
    assert.deepStrictEqual(await no(`status=active&signal_id=${sig.oil.id}`), [400, 'bad_parameter']);
    // switched off: still there
    await c.put(`/api/v1/admin/signals/${sig.belt.id}`, { ...(await c.get('/api/v1/admin/signals')).find(s => s.id === sig.belt.id), enabled: false });
    assert.deepStrictEqual(await list(`signal_id=${sig.belt.id}`), ['belt']);
  } finally { await app.close(); await pool.close(); }
});

test('U10d: closed alerts by signal and time, on the screen', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10dw'); const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const { sig } = await plant(c);
    await closed(pool, sig.oil.id, Array.from({ length: 60 }, (_, i) => 70 - i)); await closed(pool, sig.belt.id, [4], 'config_changed');
    await c.put(`/api/v1/admin/signals/${sig.belt.id}`, { ...(await c.get('/api/v1/admin/signals')).find(s => s.id === sig.belt.id), enabled: false });
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    const asked = []; page.on('request', r => { if (/\/alerts\?.*status=resolved/.test(r.url())) asked.push(new URL(r.url()).searchParams); });
    const seen = sel => page.locator(sel).first().waitFor({ timeout: 10000 });
    const q = () => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1])));
    const rows = '[data-testid=alerts-history] tbody tr'; const count = n => page.waitForFunction(([s, k]) => document.querySelectorAll(s).length === k, [rows, n]);

    // a signal that is on has the way to its past as well
    await page.goto(`${app.base}/#/signals/${sig.oil.id}`); await seen('[data-testid=signal-now]');
    assert.strictEqual(await page.getAttribute('[data-testid=signal-past]', 'href'), `#/alerts?tab=history&signal_id=${sig.oil.id}`);
    // from a signal that is switched off to its own past, with its name in the filter
    await page.goto(`${app.base}/#/signals/${sig.belt.id}`); await seen('[data-testid=signal-off]');
    await page.click('[data-testid=signal-past]'); await count(1);
    assert.match(await page.innerText(rows), /belt[\s\S]*종료\(판정 기준 바뀜\)/);
    assert.deepStrictEqual(await q(), { tab: 'history', signal_id: String(sig.belt.id) });
    assert.match(await page.innerText('[data-testid=history-said]'), /press-1 \/ belt/);
    assert.strictEqual(await page.locator('[data-testid=history-filters] select').inputValue(), String(sig.belt.id));

    // another signal, two pages; opening a row leaves the pages and the choice alone
    await page.selectOption('[data-testid=history-filters] select', String(sig.oil.id)); await page.click('[data-testid=history-filters] button[type=submit]');
    await count(50); assert.match(await page.innerText('[data-testid=history-shown]'), /^50건.*더 있습니다/);
    await page.focus('[data-testid=history-more]'); await page.keyboard.press('Enter'); await count(60);
    await page.waitForFunction(([s]) => document.activeElement === document.querySelectorAll(`${s} a[data-open]`)[50], [rows]);
    assert.match(await page.innerText('[data-testid=history-shown]'), /^60건을 보이고 있습니다\.$/);
    const before = asked.length;
    await page.locator(`${rows} a[data-open]`).last().click(); await seen('[data-testid=alert-panel]');
    assert.strictEqual((await q()).signal_id, String(sig.oil.id));
    assert.deepStrictEqual([asked.length, await page.locator(rows).count()], [before, 60]);

    // a stretch of time: typed in the display zone; the wrong way round is said and asks nothing; nothing there is said as such
    const wall = h => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(Date.now() - h * HOUR).map(x => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; };
    const type = async (from, to) => { const i = page.locator('[data-testid=history-filters] input'); await i.nth(0).fill(from); await i.nth(1).fill(to); await page.click('[data-testid=history-filters] button[type=submit]'); };
    await type(wall(20), wall(30)); await seen('[data-testid=history-filters] [role=alert]');
    assert.strictEqual(asked.length, before);
    await type(wall(30.5), wall(20.5)); await count(10);
    assert.deepStrictEqual(asked.at(-1).get('signal_id'), String(sig.oil.id));
    await page.reload(); await count(10);
    await type(wall(3), ''); await seen('[data-testid=history-none]');
    assert.strictEqual(await page.innerText('[data-testid=history-none]'), '조건에 맞는 끝난 알림이 없습니다.');
    await page.click('[data-testid=history-clear]'); await count(50);
    assert.strictEqual((await q()).signal_id, undefined);
    // what the server does not take is said as the filter's fault
    await page.goto(`${app.base}/#/alerts?tab=history&signal_id=x`); await seen('main .err');
    assert.match(await page.innerText('main .err'), /필터 값/);

    // the signal list: what the address asks for is shown as chosen, also when no signal has it
    await page.goto(`${app.base}/#/signals?cat=gone&svc=77`); await seen('[data-testid=signals-count]');
    assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('main .filters select')].map(s => s.value).filter(v => v === 'gone' || v === '77')), ['gone', '77']);
    assert.deepStrictEqual(errors, []);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});

test('U10d: the zone of a filter\'s times, when the first summary comes after the form', { skip: skipNoDb || skipNoBrowser, timeout: 120e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10dz'); const app = await startApp(pool); const browser = await launch();
  let letGo = () => {};   // (an answer still held when the test fails would keep the browser from closing)
  try {
    const c = await client(app.base); const { sig } = await plant(c); await closed(pool, sig.oil.id, [1]);
    await pool.request().query("UPDATE setting SET value = 'UTC' WHERE [key] = 'display_tz'");
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW); await page.goto('about:blank');
    let held;
    const hold = () => { held = new Promise(r => { letGo = r; }); };
    await page.route('**/api/v1/summary', async r => { await held; await r.continue().catch(() => {}); });
    const from = '2026-01-31T13:00:00.000Z';
    for (const [path, form] of [[`alerts?tab=history&from=${encodeURIComponent(from)}`, '[data-testid=history-filters]'], [`admin/audit?from=${encodeURIComponent(from)}`, 'form.filters']]) {
      const input = page.locator(`${form} input[placeholder="2026-01-31 22:00"]`); const zone = page.locator(`${form} .hint`).first();
      // nothing typed: the form takes the zone over, with the time it shows
      hold(); await page.goto(`${app.base}/#/${path}`); await input.waitFor();
      assert.deepStrictEqual([await zone.innerText(), await input.inputValue()], ['Asia/Seoul', '2026-01-31 22:00']);
      letGo(); await page.waitForFunction(f => document.querySelector(`${f} .hint`).textContent === 'UTC', form);
      assert.strictEqual(await input.inputValue(), '2026-01-31 13:00');
      await page.goto('about:blank');
      // typed meanwhile: it means what its label said, and is asked for as that
      hold(); await page.goto(`${app.base}/#/${path}`); await input.waitFor(); await input.fill('2026-02-01 09:00');
      const got = page.waitForResponse(r => r.url().includes('/summary')); letGo(); await got; await page.waitForTimeout(200);
      assert.deepStrictEqual([await zone.innerText(), await input.inputValue()], ['Asia/Seoul', '2026-02-01 09:00']);
      await page.click(`${form} button[type=submit]`); await page.waitForFunction(f => document.querySelector(`${f} .hint`).textContent === 'UTC', form);
      assert.match(decodeURIComponent(page.url()), /from=2026-02-01T00:00:00\.000Z/); assert.strictEqual(await input.inputValue(), '2026-02-01 00:00');
      await page.goto('about:blank');
    }
  } finally { letGo(); await browser.close(); await app.close(); await pool.close(); }
});

test('U10d: the moment read on a chart, and what was done to a window', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10dc'); const app = await startApp(pool); const browser = await launch();
  let answer = () => {};
  try {
    const c = await client(app.base); const { sig } = await plant(c); const id = sig.belt.id;
    const cv = (await rowsOf(pool, `SELECT config_version FROM signal WHERE id = ${id}`))[0].config_version;
    const put = async (agoMin, v) => pool.request().input('t', sql.DateTime2(3), new Date(Date.now() - agoMin * MIN)).query(`INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${id}, @t, 1, ${cv}, ${v}, 0)`);
    for (let m = 50; m > 0; m -= 5) await put(m, m);
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW); page.on('dialog', d => d.accept());
    await page.clock.install();
    const seen = sel => page.locator(sel).first().waitFor({ timeout: 10000 }); const said = () => page.innerText('[data-testid=chart-readout]');
    const until = re => page.waitForFunction(s => new RegExp(s).test(document.querySelector('[data-testid=chart-readout]').textContent), re.source);
    await page.goto(`${app.base}/#/signals/${id}?range=1h`); await seen('svg.plot');
    await page.focus('svg.plot'); await page.keyboard.press('End'); await until(/값 5\b/); await page.keyboard.press('ArrowLeft'); await until(/값 10\b/);
    const was = await said();
    // a refresh with one more value: the same moment is still read, and the arrow goes on from there
    await put(1, 777); const next = page.waitForResponse(r => r.url().includes('/series')); await page.clock.runFor(31000); await next;
    await page.waitForFunction(() => document.querySelector('svg.plot').getAttribute('aria-label').includes('777'));
    assert.strictEqual(await said(), was);
    await page.keyboard.press('ArrowRight'); await until(/값 5\b/);
    // two samples of the same moment: each has its turn, there and back
    const twin = new Date(Date.now() - 30 * 1000);
    for (const v of [801, 802]) await pool.request().input('t', sql.DateTime2(3), twin).query(`INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${id}, @t, 1, ${cv}, ${v}, 0)`);
    await page.clock.runFor(31000); await page.waitForFunction(() => document.querySelector('svg.plot').getAttribute('aria-label').includes('802'));
    for (const [key, v] of [['End', 802], ['ArrowLeft', 801], ['ArrowLeft', 777], ['ArrowRight', 801], ['ArrowRight', 802]]) { await page.keyboard.press(key); await until(new RegExp(`값 ${v}\\b`)); }
    // a finger: what it touched stays when it is lifted; a mouse that leaves takes it away
    const point = (type, kind, f) => page.evaluate(([y, k, at]) => { const r = document.querySelector('.chart .hit'); const b = r.getBoundingClientRect(); r.dispatchEvent(new PointerEvent(y, { bubbles: true, pointerType: k, clientX: b.left + b.width * at, clientY: b.top + 20, relatedTarget: document.body })); }, [type, kind, f]);
    await point('pointerdown', 'touch', 0.02); await until(/값 50\b/);
    await point('pointerout', 'touch', 0.02); await page.clock.runFor(100); assert.match(await said(), /값 50\b/);
    await point('pointerout', 'mouse', 0.02); await until(/차트를 누르거나/);

    // --- a window extended, then ended, then another: what is said is about what runs
    const cycle = () => app.engine.runCycle({ force: true });
    const start = async () => { await c.post('/api/v1/maintenance/quick', { scope: 'signal', scope_id: id, minutes: 60, reason: 'r' }); await cycle(); };
    await start(); await page.goto('about:blank'); await page.goto(`${app.base}/#/signals/${id}?range=1h`); await seen('[data-testid=signal-window]');
    await page.click('[data-testid=mw-plus-30]'); await seen('[data-testid=signal-window] [data-testid=signal-acted]');
    await page.waitForFunction(() => { const b = document.querySelector('[data-testid=mw-end]'); return b && !b.disabled; });
    await page.click('[data-testid=mw-end]'); await page.locator('[data-testid=signal-window]').waitFor({ state: 'detached' });
    await seen('[data-testid=signal-acted]'); assert.match(await page.innerText('[data-testid=signal-acted]'), /끝/);
    await start(); await page.clock.runFor(31000); await seen('[data-testid=signal-window]');
    await page.locator('[data-testid=signal-acted]').waitFor({ state: 'detached' });
    await pool.request().query("UPDATE maintenance_window SET start_utc = DATEADD(hour, -1, SYSUTCDATETIME()), end_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE end_utc > SYSUTCDATETIME()"); await cycle();
    await page.clock.runFor(31000); await page.locator('[data-testid=signal-window]').waitFor({ state: 'detached' });
    assert.strictEqual(await page.locator('[data-testid=signal-acted]').count(), 0, 'nor does it come back with that one over');

    // the answer to ending one window comes after the next one was made longer: what was asked last stays said
    const endAll = "UPDATE maintenance_window SET start_utc = DATEADD(hour, -1, SYSUTCDATETIME()), end_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE end_utc > SYSUTCDATETIME()";
    // (also when that next one is over as well by then)
    let wait; await page.route('**/api/v1/maintenance/*/end', async r => { const response = await r.fetch(); await wait; await r.fulfill({ response }); });
    const read = () => page.waitForResponse(r => /\/api\/v1\/maintenance$/.test(r.url()));
    const lost = []; page.on('requestfailed', r => { if (r.url().endsWith('/end')) lost.push(r.failure().errorText); });
    for (const both of [false, true]) {
    wait = new Promise(r => { answer = r; });
    await start(); await page.clock.runFor(31000); await seen('[data-testid=mw-end]');
    let hit = false; const tick = read().then(() => { hit = true; }); for (let i = 0; !hit; i++) { assert.ok(i < 200, 'not read again'); await page.clock.runFor(500); await sleep(30); } await tick;   // (just read: the next reading is 30 s away)
    await page.clock.runFor(26000);
    await page.click('[data-testid=mw-end]');
    // (one that is ended in the second it began has no time left to it: it is switched off)
    for (let i = 0; (await rowsOf(pool, 'SELECT COUNT(*) AS n FROM maintenance_window WHERE enabled = 1 AND end_utc > SYSUTCDATETIME()'))[0].n; i++) { assert.ok(i < 100, 'not ended'); await sleep(50); }
    await start(); const next2 = read(); await page.clock.runFor(4500); await next2;   // (within the ten seconds the first request may take)
    await page.waitForFunction(() => { const b = document.querySelector('[data-testid=mw-plus-30]'); return b && !b.disabled; });
    if (both) {
      await page.route('**/api/v1/maintenance/*/extend', async r => { const response = await r.fetch(); await pool.request().query(endAll); await cycle(); await r.fulfill({ response }); });
      await page.click('[data-testid=mw-plus-30]'); await page.locator('[data-testid=signal-window]').waitFor({ state: 'detached' });
      const after = read(); answer(); await after; await sleep(200);
      assert.strictEqual(await page.locator('[data-testid=signal-acted]').count(), 0, 'the late answer came back after the later one'); assert.deepStrictEqual(lost, []);
      break;
    }
    await page.click('[data-testid=mw-plus-30]'); await seen('[data-testid=signal-window] [data-testid=signal-acted]');
    const said2 = await page.innerText('[data-testid=signal-acted]'); const after = read(); answer(); await after; await sleep(200);   // (the windows are read again once the answer is there)
    assert.strictEqual(await page.locator('[data-testid=signal-acted]').count(), 1, 'the late answer took it away'); assert.deepStrictEqual(lost, []);
    assert.strictEqual(await page.innerText('[data-testid=signal-acted]'), said2);
    await pool.request().query(endAll); await cycle(); await page.clock.runFor(31000); await page.locator('[data-testid=signal-window]').waitFor({ state: 'detached' });
    }
  } finally { answer(); await browser.close(); await app.close(); await pool.close(); }
});

test('U10d: the change history in full, the windows\' table, a channel\'s form', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10da'); const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const { src, tg, sig } = await plant(c);
    // a change of 45 fields, the last with a long value (written as the audit writes it: no form has that many)
    const many = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`f${i + 10}`, i === 44 ? `end-${'v'.repeat(300)}-here` : `v${i}`]));
    await pool.request().input('id', sql.NVarChar(64), String(src.id)).input('a', sql.NVarChar(sql.MAX), JSON.stringify({ config_json: many }))
      .query("INSERT audit_log (actor, action, entity, entity_id, before_json, after_json) VALUES ('admin', 'update', 'source', @id, '{\"config_json\":{}}', @a)");
    const ch = (await c.get('/api/v1/admin/channels'))[0] || await c.post('/api/v1/admin/channels', { name: 'file', kind: 'log' });
    await c.put(`/api/v1/admin/channels/${ch.id}`, { ...ch, group_wait_s: 77, repeat_interval_s: 999 });
    const at = h => new Date(Date.now() + h * HOUR).toISOString();
    const mw = o => c.post('/api/v1/admin/maintenance', { reason: 'r', kind: 'once', ...o });
    await mw({ name: 'past', scope: 'all', start_utc: at(-5), end_utc: at(-4) }); await mw({ name: 'soon', scope: 'signal', scope_id: sig.oil.id, start_utc: at(4), end_utc: at(5) });
    await mw({ name: 'nights', scope: 'target', scope_id: tg.id, kind: 'weekly', weekdays: 1, local_start: '22:00', duration_min: 30 });

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    await page.addInitScript(() => { const seen = (window.__copied = []); Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async s => { if (window.__refuse) throw new Error('no'); seen.push(s); } } }); });
    const seen = sel => page.locator(sel).first().waitFor({ timeout: 10000 });
    await page.goto(`${app.base}/#/admin/audit?entity=source&entity_id=${src.id}&action=update`); await seen('.audit-rows details');
    assert.strictEqual(await page.locator('table.diff').count(), 0, 'nothing is drawn before it is opened');
    await page.click('.audit-rows summary'); await seen('table.diff');
    assert.strictEqual(await page.locator('table.diff tbody tr').count(), 45);
    const long = page.locator('table.diff pre').last(); assert.ok((await long.innerText()).endsWith('-here'));
    await page.locator('table.diff button').last().click(); await page.locator('table.diff [role=status]', { hasText: '복사했습니다' }).waitFor();
    assert.strictEqual(await page.evaluate(() => window.__copied[0]), many.f54);
    await page.evaluate(() => { window.__refuse = true; }); await page.locator('table.diff button').last().click(); await page.locator('table.diff [role=status]', { hasText: '선택된 글' }).waitFor();
    assert.strictEqual(await page.evaluate(() => String(window.getSelection())), many.f54);
    await page.goto(`${app.base}/#/admin/audit?entity=channel&action=update`); await seen('.audit-rows summary'); await page.waitForFunction(() => document.querySelector('.audit-rows').textContent.includes('채널'));
    await page.click('.audit-rows summary'); await seen('table.diff'); assert.match(await page.innerText('table.diff'), /묶음 대기\(초\)[\s\S]*77/);

    // what a window covers and when; the one that is over is last and says so
    await page.goto(`${app.base}/#/admin/maintenance`); await seen('[data-testid=admin-maintenance] tbody tr');
    await page.waitForFunction(() => /press-1 \/ oil/.test(document.querySelector('[data-testid=admin-maintenance] table').textContent));
    const text = await page.locator('[data-testid=admin-maintenance] tbody tr').allInnerTexts();
    assert.deepStrictEqual(text.map(x => x.split(/\s/)[0]), ['soon', 'nights', 'past']);
    assert.match(text[0], /「press-1 \/ oil」/); assert.match(text[1], /「press-1」[\s\S]*22:00/); assert.match(text[2], /\(끝남\)/);
    assert.deepStrictEqual(await page.locator('[data-testid=admin-maintenance] tbody tr').evaluateAll(x => x.map(r => r.className)), ['', '', 'off']);
    // narrow: the form comes to who asked for it; wide: nothing moves
    const focus = () => page.evaluate(() => document.activeElement.id);
    const edit = page.locator('[data-testid=admin-maintenance] .acts button').first();
    await edit.click(); await page.waitForFunction(() => document.getElementById('form-title').textContent.includes('soon')); assert.notStrictEqual(await focus(), 'form-title');
    await page.setViewportSize({ width: 390, height: 700 }); await edit.click(); await page.waitForFunction(() => document.activeElement.id === 'form-title');
    assert.ok(await page.evaluate(() => { const b = document.getElementById('form-title').getBoundingClientRect(); return b.top >= 0 && b.bottom <= window.innerHeight; }));

    // a channel saved by its form keeps the intervals the form no longer asks for
    await page.goto(`${app.base}/#/admin/channels`); await seen('[data-testid=admin-channels] .acts button'); await page.locator('[data-testid=admin-channels] .acts button').first().click();
    await seen('[data-field="config_json.keep"]'); assert.strictEqual(await page.locator('[data-field=group_wait_s]').count(), 0);
    await page.fill('[data-field="config_json.keep"] input', '7'); await page.click('.form button.primary'); await seen('.form .ok');
    assert.deepStrictEqual(await rowsOf(pool, `SELECT group_wait_s, repeat_interval_s, JSON_VALUE(config_json, '$.keep') AS keep FROM channel WHERE id = ${ch.id}`), [{ group_wait_s: 77, repeat_interval_s: 999, keep: '7' }]);
    const n = await c.post('/api/v1/admin/channels', { name: 'new', kind: 'log' }); assert.deepStrictEqual([n.group_wait_s, n.group_interval_s, n.repeat_interval_s], [30, 300, 14400]);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
