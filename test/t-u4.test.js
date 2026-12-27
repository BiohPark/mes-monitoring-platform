'use strict';
// U4 in a real browser: the monthly report on the screen and on paper, the summary's verdict and problem list and the
// tile links, and a real wall account — its rotation, its clock, the problem strip, both bands, nothing scrolled, and
// the boards it may not open.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sleep } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const q = async (pool, text) => (await pool.request().query(text)).recordset;

test('U4: the monthly report (screen, print), the summary verdict and links, a real wall account (rotation, clock, strip, bands, no scroll, refusals)', { skip: skipNoDb || skipNoBrowser, timeout: 300e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u4web');
  // (the engine is not run here: a heartbeat written by the test says the collection is alive, for a while)
  await pool.request().query("UPDATE setting SET value = '120' WHERE [key] = 'self_stale_s'; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'line-1' });
    const svc = await c.post('/api/v1/admin/service_groups', { name: '포장 라인' });
    const sigs = [];
    for (let i = 0; i < 30; i++) sigs.push((await c.post('/api/v1/admin/signals', { name: `신호-${String(i).padStart(2, '0')} 아주 긴 이름이 붙은 측정값`, category_id: cats.app, target_id: tg.id, metric: `m${i}`, service_group_id: i < 10 ? svc.id : null })).id);
    const state = (id, s, agoMs) => q(pool, `MERGE signal_state AS d USING (SELECT ${id} AS signal_id) AS x ON d.signal_id = x.signal_id
      WHEN MATCHED THEN UPDATE SET state = '${s}', gray_kind = ${s === 'gray' ? "'unknown'" : 'NULL'}, since_utc = DATEADD(millisecond, -${agoMs}, SYSUTCDATETIME())
      WHEN NOT MATCHED THEN INSERT (signal_id, state, gray_kind, since_utc) VALUES (${id}, '${s}', ${s === 'gray' ? "'unknown'" : 'NULL'}, DATEADD(millisecond, -${agoMs}, SYSUTCDATETIME()));`);
    for (let i = 0; i < 30; i++) await state(sigs[i], i < 12 ? 'red' : i < 16 ? 'gray' : i < 22 ? 'amber' : 'green', (30 - i) * 60e3);
    await state(sigs[0], 'red', 50.5 * 3600e3);   // two days: its start shows its date
    // last month: one signal with Red, one held all month (no ratio), an alert carried in
    const cur = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    const [cy, cm] = cur.split('-').map(Number); const last = cm === 1 ? `${cy - 1}-12` : `${cy}-${String(cm - 1).padStart(2, '0')}`;
    const mid = `${last}-15T00:00:00`;
    await pool.request().query(`UPDATE setting SET value = '${cur}-01T00:00:00Z' WHERE [key] = 'finalized_before_utc';
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, red_s, hold_s, is_final) VALUES
        (${sigs[0]}, '${mid}', 1, 1, 0, 0, 3570, 30, 0, 1), (${sigs[1]}, '${mid}', 1, 0, 0, 0, 0, 0, 3600, 1);`);

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const hash = () => page.evaluate(() => decodeURIComponent(location.hash));

    // --- the report, from the menu: last month by default
    await page.goto(`${app.base}/#/summary`); await seen('[data-testid=svc-list]');
    await page.click('nav a:text-is("보고")'); await seen('[data-testid=report-table]');
    const [y, m] = last.split('-');
    assert.strictEqual(await page.innerText('[data-testid=report-title]'), `월간 보고 · ${y}년 ${Number(m)}월`);
    assert.match(await page.innerText('[data-testid=report-meta]'), /\(Asia\/Seoul\) · 만든 시각 /);
    let sum = await page.innerText('[data-testid=report-sum]');
    assert.match(sum, /신호 2개 — 가용률을 낼 수 있는 신호 1개, 위험이 있었던 신호 1개/);
    assert.match(sum, /위험 1분 미만 · 점검 1시간 0분/);
    const row1 = await page.innerText(`[data-testid=report-table] tr[data-id="${sigs[1]}"]`);
    assert.match(row1, /산정 불가/, 'held all month: no ratio');
    assert.match(await page.innerText(`[data-testid=report-table] tr[data-id="${sigs[0]}"]`), /99\.16 %/);
    assert.match(await page.innerText('[data-testid=report-top]'), /위험 1분 미만 \/ 관측 1시간 0분/);
    // the current month: provisional; no next month after it
    await page.click('[data-testid=report-next]'); await seen('[data-testid=report-provisional]');
    assert.strictEqual(await hash(), `#/reports/monthly?month=${cur}`);
    assert.strictEqual(await page.locator('[data-testid=report-next]').count(), 0);
    await page.click('[data-testid=report-prev]'); await seen(`[data-testid=report-table] tr[data-id="${sigs[0]}"]`);
    // on paper: A4 width, nothing sticks out, no navigation or controls; the sign-off box only when asked for
    await page.setViewportSize({ width: 703, height: 1000 });   // (A4 less 12 mm margins on each side)
    await page.emulateMedia({ media: 'print' });
    const paper = await page.evaluate(() => ({ over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nav: getComputedStyle(document.querySelector('nav')).display, tools: getComputedStyle(document.querySelector('.report-tools')).display,
      head: getComputedStyle(document.querySelector('.report-table thead')).display, sign: !!document.querySelector('[data-testid=report-signoff]') }));
    assert.deepStrictEqual(paper, { over: 0, nav: 'none', tools: 'none', head: 'table-header-group', sign: true });
    await page.emulateMedia({ media: 'screen' });
    await page.uncheck('[data-testid=report-signoff-toggle]');
    assert.strictEqual(await page.locator('[data-testid=report-signoff]').count(), 0);
    await page.setViewportSize({ width: 1280, height: 800 });

    // --- the first screen where no service is in use: one line, links from the tiles, the problem list in its order with what is left
    await c.put(`/api/v1/admin/service_groups/${svc.id}`, { enabled: false });
    await page.goto(`${app.base}/#/summary`); await seen('[data-testid=problems]'); await seen('[data-testid=svc-none]');
    assert.match(await page.innerText('[data-testid=verdict]'), /^위험 12 · 확인 불가 4 · 주의 6 — 가장 오래된 위험 2일 2시간 · .* 기준$/);
    const kinds = await page.locator('[data-testid=problems] tbody tr').evaluateAll(rs => rs.map(r => r.dataset.k));
    assert.deepStrictEqual(kinds, Array(10).fill('red'));
    assert.strictEqual(await page.innerText('[data-testid=problems] [data-testid=list-left]'), '외 위험 2 · 확인 불가 4 · 주의 6');
    assert.match(await page.innerText('[data-testid=problems] tbody tr >> nth=0'), /신호-00[\s\S]*\d\d\. \d\d\. \d\d:\d\d/, 'two days ago: with its date');
    await page.click('[data-testid=tile-app] a[data-count=red]'); await seen('[data-testid=signals-count]');
    assert.strictEqual(await hash(), '#/signals?cat=app&state=red');
    assert.match(await page.innerText('[data-testid=signals-count]'), /^신호 12개/);

    // --- a real wall account on a rotation of two boards (problems, then the table of every signal)
    await c.post('/api/v1/admin/boards', { uid: 'w-prob', kind: 'board', title: 'p', definition_json: { widgets: [{ id: 'a', kind: 'category_tiles' }, { id: 'b', kind: 'problem_list', options: { max: 50 } }] } });
    await c.post('/api/v1/admin/boards', { uid: 'w-table', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'a', kind: 'signal_table' }] } });
    await c.post('/api/v1/admin/boards', { uid: 'w-rot', kind: 'rotation', title: 'r', definition_json: { boards: ['w-prob', 'w-table'], interval_s: 5 } });
    const wu = await c.post('/api/v1/admin/users', { login: 'wall1', role: 'wall', password: 'wall-password-1234', wall_board_uid: 'w-rot' });
    const wall = await loggedInPage(browser, app.base, 'wall1', 'wall-password-1234');
    await wall.setViewportSize({ width: 1366, height: 768 });
    const wseen = (sel, timeout = 10000) => wall.locator(sel).first().waitFor({ timeout });
    await wall.goto(`${app.base}/`); await wseen('[data-testid=wall][data-board=w-prob] [data-testid=problems]');
    assert.strictEqual(await wall.evaluate(() => location.hash), '#/wall/w-rot');
    assert.strictEqual(await wall.innerText('[data-testid=wall-place]'), '1/2');
    assert.match(await wall.innerText('[data-testid=wall-strip]'), /^위험 12 · 확인 불가 4 · 주의 6 — 가장 오래된 위험 2일 2시간/);
    const c1 = await wall.innerText('[data-testid=wall-clock]'); await sleep(1500);
    assert.notStrictEqual(await wall.innerText('[data-testid=wall-clock]'), c1, 'the clock moves');
    // nothing scrolls and nothing reaches below the wall's body: the page, the body, every widget
    const noScroll = () => wall.evaluate(() => { const e = document.documentElement; const b = document.querySelector('.wall-body'); const bb = b.getBoundingClientRect().bottom;
      return [e.scrollHeight - e.clientHeight, e.scrollWidth - e.clientWidth, [...document.querySelectorAll('.wall .widget, .wall .scroll')].filter(w => w.scrollHeight > w.clientHeight + 1 || w.scrollWidth > w.clientWidth + 1 || w.getBoundingClientRect().bottom > bb + 1).length]; });
    await wseen('[data-testid=problems] [data-testid=list-left]');
    assert.deepStrictEqual(await noScroll(), [0, 0, 0], 'the problem board fits; the rest is counted');
    assert.match(await wall.innerText('[data-testid=problems] [data-testid=list-left]'), /^외 /);
    assert.strictEqual(await wall.locator('[data-testid=wall] a[href^="#/signals"]').count(), 0, 'no links on a wall');
    await wseen('[data-testid=wall][data-board=w-table]', 9000);
    assert.strictEqual(await wall.innerText('[data-testid=wall-place]'), '2/2');
    await wseen('[data-testid=wall] [data-testid=list-left]');
    assert.deepStrictEqual(await noScroll(), [0, 0, 0], 'thirty long rows: what fits, then how many more');
    assert.strictEqual(await wall.locator('[data-testid=wall] tbody tr >> nth=0').locator('[data-state]').first().getAttribute('data-state'), 'red', 'the worst first: a Red is never cut for a Green');
    // the server stops answering: 「서버에 연결할 수 없습니다」, and the wall still fits
    await wall.route('**/api/v1/**', r => r.abort());
    await wseen('[data-testid=stale-band][data-kind=unreachable]', 30000);
    assert.match(await wall.innerText('[data-testid=stale-band]'), /^서버에 연결할 수 없습니다 — 마지막 수신 \d\d:\d\d:\d\d$/);
    assert.deepStrictEqual(await noScroll(), [0, 0, 0], 'with the band showing too');
    await pool.request().query("INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");   // (alive again when it comes back)
    await wall.unroute('**/api/v1/**');
    await wall.locator('[data-testid=stale-band]').waitFor({ state: 'detached', timeout: 20000 });
    // collection stops (an old heartbeat): 「수집이 멈췄습니다」
    await pool.request().query("DELETE FROM heartbeat; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (DATEADD(minute, -5, SYSUTCDATETIME()), 10, 0, 0, 0, DATEADD(hour, -1, SYSUTCDATETIME()), 0)");
    await wseen('[data-testid=stale-band][data-kind=stopped]', 20000);
    assert.match(await wall.innerText('[data-testid=stale-band]'), /^수집이 멈췄습니다 — 마지막 사이클 \d\d:\d\d:\d\d$/);
    // what a wall account may not open: another board, and its own when it is switched off
    const st = async p => (await wall.request.get(`${app.base}${p}`)).status();
    assert.deepStrictEqual([await st('/api/v1/boards/t1-summary'), await st('/api/v1/reports/monthly'), await st('/api/v1/alerts')], [403, 403, 403]);
    await c.put('/api/v1/admin/boards/w-rot', { enabled: false });
    assert.strictEqual(await st('/api/v1/boards/w-rot'), 404);
    const ws = await (await wall.request.get(`${app.base}/api/v1/summary`)).json();
    assert.deepStrictEqual(Object.keys(ws).sort(), ['generated_utc', 'platform'], 'its home switched off: nothing but the band\'s fields');
    // an account without a board still gets the default wall
    await c.put(`/api/v1/admin/users/${wu.id}`, { wall_board_uid: null });
    assert.strictEqual(await st('/api/v1/boards/wall-rotate'), 200);
    await wall.context().close();
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
