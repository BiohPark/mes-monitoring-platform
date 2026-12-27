'use strict';
// U5 in a real browser: what the screens say in words, the colour of the one line, values as they are now, and a narrow
// screen where a table scrolls inside its own box and never the page.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('U5: reasons in words, the verdict by the worst, current values, history in steps, audit wording, this month, narrow screens', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u5web');
  // (the engine does not run here: the states are the test's own)
  await pool.request().query("UPDATE setting SET value = '600' WHERE [key] = 'self_stale_s'; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");
  const events = Array.from({ length: 130 }, (_, i) => ({ at: '2026-12-01T00:00:00.000Z', event: i % 13 ? 'cycle_slow' : 'http_error', n: i }));
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const appName = (await c.get('/api/v1/admin/categories')).find(x => x.code === 'app').name;
    const tg = await c.post('/api/v1/admin/targets', { name: '포장 라인 3호기 제어 서버' });
    let n = 0; const mk = async (name, st, val, quality, reason) => {
      const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: `m${++n}`, unit: '%' });
      await set(s.id, st, val, quality, reason); return s.id;
    };
    const set = (id, st, val, quality, reason) => pool.request().query(`DELETE FROM signal_state WHERE signal_id = ${id};
      INSERT signal_state (signal_id, state, gray_kind, since_utc, last_value, last_quality, last_reason_code, last_sample_utc) VALUES (${id}, '${st}', ${st === 'gray' ? "'unknown'" : 'NULL'}, DATEADD(minute, -30, SYSUTCDATETIME()), ${val ?? 'NULL'}, ${quality ? `'${quality}'` : 'NULL'}, ${reason ? `'${reason}'` : 'NULL'}, SYSUTCDATETIME())`);
    const hot = await mk('디스크 사용률', 'red', 95.123456, 'ok', null);
    const down = await mk('접속 확인', 'red', 12.5, 'target_fail', 'http_conn_refused');
    const odd = await mk('알 수 없는 신호', 'gray', null, 'collector_fail', 'made_up_code');
    const warm = await mk('대기열', 'amber', 81, 'ok', null);

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const open = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };
    const row = (box, name) => page.locator(`${box} tbody tr`, { hasText: name }).first();

    // --- the summary: Korean title, reasons in words with the code in the title, a value only while it is one
    await open('#/summary'); await seen('[data-testid=problems]');
    assert.strictEqual(await page.innerText('h1'), '상황판');
    assert.match(await row('[data-testid=problems]', '디스크 사용률').innerText(), /95\.12 %/);
    assert.strictEqual(await row('[data-testid=problems]', '디스크 사용률').locator('.val').getAttribute('title'), '95.123456');
    const failing = row('[data-testid=problems]', '접속 확인');
    assert.match(await failing.innerText(), /연결 거부됨/);
    assert.doesNotMatch(await failing.innerText(), /12\.5|http_conn_refused/);
    assert.strictEqual(await failing.locator('[data-reason]').getAttribute('title'), 'http_conn_refused');
    assert.match(await row('[data-testid=problems]', '알 수 없는 신호').innerText(), /made_up_code/, 'a code without a text is shown as it is');

    // --- the one line is coloured by the worst there is
    const cls = async () => { await open('#/summary'); await seen('[data-testid=verdict]'); return page.locator('[data-testid=verdict]').evaluate(e => [...e.classList].find(x => x.startsWith('v-')) || ''); };
    assert.strictEqual(await cls(), 'v-red');
    await set(hot, 'green', 10, 'ok'); await set(down, 'green', 10, 'ok'); assert.strictEqual(await cls(), 'v-gray');
    const colours = await page.evaluate(() => { const e = document.querySelector('[data-testid=verdict]'); const r = document.createElement('p'); r.className = 'sum-verdict v-red'; document.body.append(r); const out = [getComputedStyle(e).backgroundColor, getComputedStyle(r).backgroundColor]; r.remove(); return out; });
    assert.notStrictEqual(colours[0], colours[1], 'unknown is not in the colour of Red');
    await set(odd, 'green', 10, 'ok'); assert.strictEqual(await cls(), 'v-amber');
    await set(warm, 'green', 10, 'ok'); assert.strictEqual(await cls(), '');

    // --- the signals list and a signal's page
    await set(down, 'red', 12.5, 'target_fail', 'http_conn_refused'); await set(hot, 'red', 95.123456, 'ok');
    await open('#/signals'); await seen('table tbody tr');
    { const text = await row('main', '접속 확인').innerText(); assert.ok(text.includes('연결 거부됨') && text.includes(appName), text); }
    assert.doesNotMatch(await row('main', '접속 확인').innerText(), /12\.5/);
    assert.match(await row('main', '디스크 사용률').innerText(), /95\.12 %/);
    assert.ok((await page.locator('.filters option').allInnerTexts()).includes(appName), 'a category by its name');
    await pool.request().query(`DECLARE @i int = 0; WHILE @i < 45 BEGIN INSERT state_transition (signal_id, from_state, to_state, at_utc, kind, reason_code) VALUES (${down}, CASE @i % 2 WHEN 0 THEN 'green' ELSE 'red' END, CASE @i % 2 WHEN 0 THEN 'red' ELSE 'green' END, DATEADD(minute, @i - 100, SYSUTCDATETIME()), 'shown', CASE @i % 2 WHEN 0 THEN 'http_timeout' END); SET @i += 1 END`);
    await open(`#/signals/${down}`); await seen('[data-testid=periods] tbody tr');
    assert.match(await page.innerText('[data-testid=signal-now]'), /마지막 정상값 12\.5 % · .*연결 거부됨 http_conn_refused/);
    assert.strictEqual(await page.locator('[data-testid=periods] tbody tr').count(), 20);
    assert.match(await page.innerText('[data-testid=periods]'), /응답 시간 초과/);
    await page.click('button:has-text("더 보기(남은")');
    assert.ok(await page.locator('[data-testid=periods] tbody tr').count() > 40);
    await open(`#/signals/${hot}`); await seen('[data-testid=signal-now]');
    assert.doesNotMatch(await page.innerText('[data-testid=signal-now]'), /마지막 정상값/);

    // --- the trail: a sign-in names nobody twice, an outage has no name
    await pool.request().query("INSERT audit_log (actor, action, entity, entity_id) VALUES ('system', 'store_outage', 'engine', '2026-12-01T00:00:00.000Z'), ('admin', 'export', 'config', '-')");
    await open('#/admin/audit'); await seen('[data-testid=audit-rows] > li');
    const lines = await page.locator('[data-testid=audit-rows] > li').allInnerTexts();
    assert.match(lines[0], /admin · 구성 내보내기/); assert.match(lines[1], /system · 수집 엔진 저장 끊김/);
    const login = lines.find(l => /로그인/.test(l)); assert.ok(login && !/「/.test(login) && /접속 주소/.test(login), login);

    // --- the report opens on last month: a new installation is led to the current one
    await open('#/reports/monthly'); await seen('[data-testid=report-this-month]');
    await page.emulateMedia({ media: 'print' }); assert.strictEqual(await page.locator('[data-testid=report-this-month]').isVisible(), false, 'not on paper'); await page.emulateMedia({ media: null });
    await page.click('[data-testid=report-this-month]');
    const month = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date());
    await page.waitForFunction(m => location.hash.includes(`month=${m}`), month);
    await page.locator('[data-testid=report-this-month]').waitFor({ state: 'detached', timeout: 10000 });
    await seen('[data-testid=report-sum], [data-testid=report-none]');
    assert.strictEqual(await page.locator('main [role=alert]').count(), 0, 'the month is read, not refused');

    // --- diagnostics: fifty events, one name at a time
    await page.route('**/api/v1/admin/diagnostics', async r => { const res = await r.fetch(); const j = await res.json(); await r.fulfill({ response: res, json: { ...j, events } }); });
    await open('#/admin/diagnostics'); await seen('[data-testid=diag-events] tr');
    assert.strictEqual(await page.locator('[data-testid=diag-events] tr').count(), 50);
    const ev = page.locator('[data-testid=diag-events] td.json').first();   // (an event stays the JSON it is in the log, and wraps)
    assert.strictEqual(typeof JSON.parse(await ev.innerText()), 'object'); assert.strictEqual(await ev.evaluate(e => getComputedStyle(e).overflowWrap), 'anywhere');
    await page.click('[data-testid=diag-ev-more]'); assert.strictEqual(await page.locator('[data-testid=diag-events] tr').count(), 130);
    await page.selectOption('[data-testid=diag-ev-filter]', 'http_error');
    assert.strictEqual(await page.locator('[data-testid=diag-events] tr').count(), 10);

    await pool.request().query(`INSERT alert (dedup_key, signal_id, status, opened_utc, resolved_utc, resolved_reason) VALUES ('past', ${down}, 'resolved', DATEADD(day, -2, SYSUTCDATETIME()), DATEADD(day, -1, SYSUTCDATETIME()), 'recovered');
      INSERT alert (dedup_key, signal_id, status, opened_utc, reason_code) VALUES ('now', ${down}, 'open', DATEADD(day, -2, SYSUTCDATETIME()), 'http_conn_refused')`);
    // --- 390 px: the page never scrolls sideways, a table does so inside its box, a time is on one line
    await page.setViewportSize({ width: 390, height: 844 });
    for (const [h, sel] of [['#/summary', '[data-testid=problems]'], ['#/signals', 'main table'], [`#/signals/${down}`, '[data-testid=periods]'], ['#/alerts', '[data-testid=alerts] .nw'], ['#/alerts?tab=history', '[data-testid=alerts-history] .nw'], ['#/admin/audit', '[data-testid=audit-rows]'], ['#/admin/diagnostics', '[data-testid=diag-events]'], ['#/reports/monthly', 'h1']]) {
      await open(h); await seen(sel);
      assert.deepStrictEqual(await page.evaluate(() => [document.documentElement.scrollWidth - document.documentElement.clientWidth, [...document.querySelectorAll('main .nw')].filter(e => { const r = document.createRange(); r.selectNodeContents(e); const tops = [...r.getClientRects()].map(x => Math.round(x.top)); return tops.length && Math.max(...tops) - Math.min(...tops) > 8; }).length]), [0, 0], h);
      assert.strictEqual(await page.evaluate(() => [...document.querySelectorAll('main table')].filter(x => !x.closest('.scroll') && x.getBoundingClientRect().right > innerWidth).length), 0, `${h}: no table sticks out`);
    }
    // a change opened: its table scrolls inside its box as well
    await open('#/admin/audit'); await seen('[data-testid=audit-rows] details');
    await page.evaluate(() => document.querySelectorAll('[data-testid=audit-rows] details').forEach(d => { d.open = true; }));
    assert.strictEqual(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, 'every change opened');
    // a tick box is a tick box, not a 32 px field
    assert.ok(await page.locator('label.check input').first().evaluate(e => e.getBoundingClientRect().height <= 20));

    // --- a wall with many more rows than fit: as many as fit are found, and found again when the room changes (the board
    // comes before its rows here: there is no table to watch when it is first drawn)
    const boardErrors = []; page.on('pageerror', e => boardErrors.push(String(e)));
    await pool.request().query(`INSERT signal (name, category_id, target_id, metric) SELECT TOP (150) CONCAT('many ', ROW_NUMBER() OVER (ORDER BY (SELECT 1))), ${cats.app}, ${tg.id}, CONCAT('many', ROW_NUMBER() OVER (ORDER BY (SELECT 1))) FROM sys.all_columns;
      INSERT signal_state (signal_id, state, since_utc, last_value, last_quality, last_sample_utc) SELECT id, 'red', SYSUTCDATETIME(), 95, 'ok', SYSUTCDATETIME() FROM signal WHERE name LIKE 'many %'`);
    await c.post('/api/v1/admin/boards', { uid: 'w-many', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'a', kind: 'signal_table' }] } });
    await c.post('/api/v1/admin/users', { login: 'wallmany', role: 'wall', password: 'wall-password-1234', wall_board_uid: 'w-many' });
    const wall = await loggedInPage(browser, app.base, 'wallmany', 'wall-password-1234'); wall.on('pageerror', e => boardErrors.push(String(e)));
    let refused = false;
    await wall.route('**/api/v1/signals', async r => { if (refused) return r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }); const res = await r.fetch(); await new Promise(d => setTimeout(d, 700)); await r.fulfill({ response: res }); });
    await wall.setViewportSize({ width: 1366, height: 900 });
    await wall.goto(`${app.base}/`); await wall.locator('[data-testid=wall] [data-testid=list-left]').waitFor({ timeout: 10000 });
    const drawn = () => wall.locator('[data-testid=wall] tbody tr').count();
    const spare = () => wall.evaluate(() => { const b = document.querySelector('.wall-body').getBoundingClientRect().bottom; const w = document.querySelector('.wall .widget').getBoundingClientRect(); const h = document.querySelector('.wall tbody tr').getBoundingClientRect().height; const m = document.querySelector('.wall [data-testid=list-left]').getBoundingClientRect().bottom; return { below: Math.max(0, Math.round(w.bottom - b)), rows: Math.floor((b - m) / h) }; });
    const tall = await drawn(); assert.ok(tall > 5 && tall < 60, String(tall));
    let sp = await spare(); assert.ok(sp.below <= 1 && sp.rows <= 2, `fits, and no room left unused: ${JSON.stringify(sp)}`);
    await wall.setViewportSize({ width: 1366, height: 600 }); await wall.waitForFunction(n => document.querySelectorAll('[data-testid=wall] tbody tr').length < n, tall);
    await wall.setViewportSize({ width: 1366, height: 900 }); await wall.waitForFunction(n => document.querySelectorAll('[data-testid=wall] tbody tr').length === n, tall, { timeout: 5000 });
    sp = await spare(); assert.ok(sp.below <= 1, JSON.stringify(sp));
    // a refresh that fails puts a notice above the rows and takes some away; with the next answer they are back
    refused = true; await wall.locator('[data-testid=table-stale]').waitFor({ timeout: 15000 });
    await wall.waitForFunction(n => document.querySelectorAll('[data-testid=wall] tbody tr').length < n, tall, { timeout: 5000 });
    refused = false; await wall.locator('[data-testid=table-stale]').waitFor({ state: 'detached', timeout: 15000 });
    await wall.waitForFunction(n => document.querySelectorAll('[data-testid=wall] tbody tr').length === n, tall, { timeout: 5000 });
    assert.deepStrictEqual(boardErrors, []);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
