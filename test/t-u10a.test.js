'use strict';
// U10a: a wall board fits its screen as a whole, a rotation passes over boards that are switched off, and the platform's
// line says when the space for its data runs out — on a wall too.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const L = (line, key, n, h = 30, base = 80) => ({ line, base, list: { key, rows: Array(n).fill(h), more: 30 } });
const box = (line, base) => ({ line, base, list: null });
test('fit: the rows of all lists of a board are shared out from its whole height', async () => {
  const { fitRows } = await import('../src/web/fit.mjs');
  // a short list beside a long one costs nothing, and does not hold the long one back; what stands below them stays on the screen
  assert.deepStrictEqual(fitRows({ room: 600, gap: 12, widgets: [box(0, 200), L(1, 'a', 20), L(1, 'b', 3), box(2, 60)] }), { rows: { a: 6, b: 3 }, over: false });
  // one above the other: in turn
  assert.deepStrictEqual(fitRows({ room: 600, gap: 12, widgets: [L(0, 'a', 20), L(1, 'b', 20)] }), { rows: { a: 6, b: 6 }, over: false });
  assert.deepStrictEqual(fitRows({ room: 600, gap: 12, widgets: [L(0, 'a', 2), L(1, 'b', 20)] }), { rows: { a: 2, b: 11 }, over: false });
  // the last row takes the place of the line that said it was missing
  assert.deepStrictEqual(fitRows({ room: 140, widgets: [L(0, 'a', 2)] }), { rows: { a: 2 }, over: false });
  assert.deepStrictEqual(fitRows({ room: 125, widgets: [{ line: 0, base: 80, list: { key: 'a', rows: [20, 20], more: 30 } }] }), { rows: { a: 2 }, over: false }, 'both fit where one and the line would not');
  // rows of different heights: a tall one ends the list, the next list goes on
  assert.deepStrictEqual(fitRows({ room: 350, widgets: [{ line: 0, base: 50, list: { key: 'a', rows: [20, 200, 20], more: 20 } }, { line: 1, base: 50, list: { key: 'b', rows: Array(9).fill(20), more: 20 } }] }), { rows: { a: 1, b: 9 }, over: false });
  // no room even without rows: said, and one row each
  assert.deepStrictEqual(fitRows({ room: 100, widgets: [box(0, 200), L(1, 'a', 20), L(2, 'e', 0)] }), { rows: { a: 1, e: 0 }, over: true });
  assert.deepStrictEqual(fitRows({ room: 100, widgets: [] }), { rows: {}, over: false });
  // rows lower than the line that would say they are missing: shown whole, and the board is not called too big for that line
  const low = (line, key, base, rows, more) => ({ line, base, list: { key, rows, more } });
  assert.deepStrictEqual(fitRows({ room: 125, widgets: [low(0, 'a', 80, [34], 53)] }), { rows: { a: 1 }, over: false });
  assert.deepStrictEqual(fitRows({ room: 120, widgets: [low(0, 'a', 80, [15, 15], 60)] }), { rows: { a: 2 }, over: false });
  // a list that ends makes room (its line goes): one that had stopped goes on
  assert.deepStrictEqual(fitRows({ room: 240, widgets: [low(0, 'a', 80, [20, 20], 30), low(1, 'b', 80, [20, 20], 30)] }), { rows: { a: 2, b: 2 }, over: false });
});
test('turn: a board switched off is passed over and does not move the one that is shown', async () => {
  const { turn } = await import('../src/web/turn.mjs'); const all = ['A', 'b', 'c']; const on = (...x) => new Set(x);
  assert.deepStrictEqual(turn(all, null, 1), { places: [0, 1, 2], at: 1, next: 2 }); assert.deepStrictEqual(turn(all, null, 2), { places: [0, 1, 2], at: 2, next: 0 });
  assert.deepStrictEqual(turn(all, on('b', 'c'), 1), { places: [1, 2], at: 1, next: 2 }, 'the first one off: the second stays');
  assert.deepStrictEqual(turn(all, on('a', 'c'), 1), { places: [0, 2], at: 2, next: 0 }, 'the shown one off: the one after it');
  assert.deepStrictEqual(turn(all, on('a'), 2), { places: [0], at: 0, next: 0 }); assert.deepStrictEqual(turn(all, on(), 1), { places: [], at: null, next: 0 });
  assert.deepStrictEqual(turn(['a', 'b', 'a', 'c'], null, 2), { places: [0, 1, 2, 3], at: 2, next: 3 }, 'one board twice'); assert.deepStrictEqual(turn(['a'], null, 5), { places: [0], at: 0, next: 0 }, 'a shorter rotation than before');
});

test('U10a in a browser: side-by-side lists, a board too big, a rotation, the space for data', { skip: skipNoDb || skipNoBrowser, timeout: 420e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u10a');
  await pool.request().query("UPDATE setting SET value = '600' WHERE [key] = 'self_stale_s'; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");
  const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c); const tg = await c.post('/api/v1/admin/targets', { name: 'srv-1' });
    await pool.request().query(`INSERT signal (name, category_id, target_id, metric) SELECT TOP (43) CONCAT(CASE WHEN ROW_NUMBER() OVER (ORDER BY (SELECT 1)) <= 40 THEN 'red ' ELSE 'lost ' END, ROW_NUMBER() OVER (ORDER BY (SELECT 1))), ${cats.app}, ${tg.id}, CONCAT('m', ROW_NUMBER() OVER (ORDER BY (SELECT 1))) FROM sys.all_columns;
      INSERT signal_state (signal_id, state, gray_kind, since_utc, last_value, last_quality, last_reason_code, last_sample_utc) SELECT id, CASE WHEN name LIKE 'red %' THEN 'red' ELSE 'gray' END, CASE WHEN name LIKE 'red %' THEN NULL ELSE 'unknown' END, DATEADD(minute, -30, SYSUTCDATETIME()), CASE WHEN name LIKE 'red %' THEN 95 END, 'ok', CASE WHEN name LIKE 'red %' THEN NULL ELSE 'no_data' END, SYSUTCDATETIME() FROM signal WHERE metric LIKE 'm%'`);
    const board = (uid, widgets) => c.post('/api/v1/admin/boards', { uid, kind: 'board', title: uid, definition_json: { widgets } });
    await board('w-mix', [{ id: 't', kind: 'category_tiles' }, { id: 'r', kind: 'red_list', w: 6 }, { id: 'g', kind: 'unknown_gray_list', w: 6 }, { id: 'p', kind: 'platform_status' }]);
    await board('w-big', [...'abcdef'].map(id => ({ id, kind: 'category_tiles' })).concat({ id: 'r', kind: 'red_list' }));
    await c.post('/api/v1/admin/boards', { uid: 'w-rot', kind: 'rotation', title: 'r', definition_json: { boards: ['w-mix', 'w-big'], interval_s: 5 } });
    const wallOf = async (login, uid) => { await c.post('/api/v1/admin/users', { login, role: 'wall', password: 'wall-password-1234', wall_board_uid: uid }); return loggedInPage(browser, app.base, login, 'wall-password-1234'); };
    const capSig = `(SELECT s.id FROM signal s JOIN target t ON t.id = s.target_id WHERE t.name = 'platform' AND s.metric = 'capacity_pct')`;
    const space = (state, val, reason) => pool.request().query(`DELETE FROM signal_state WHERE signal_id = ${capSig}; INSERT signal_state (signal_id, state, gray_kind, since_utc, last_value, last_quality, last_reason_code, last_sample_utc) VALUES (${capSig}, '${state}', ${state === 'gray' ? "'unknown'" : 'NULL'}, SYSUTCDATETIME(), ${val}, 'ok', ${reason ? `'${reason}'` : 'NULL'}, SYSUTCDATETIME())`);
    await space('amber', 82.34, null);

    // --- a wall account: a long list beside a short one, and a line below them that stays on the screen
    const wall = await wallOf('wall-mix', 'w-mix'); const errors = []; wall.on('pageerror', e => errors.push(String(e)));
    const shape = () => wall.evaluate(() => { const bottom = document.querySelector('.wall-body').getBoundingClientRect().bottom; const rows = k => document.querySelectorAll(`[data-widget=${k}] tbody tr`).length; const last = document.querySelector('[data-widget=platform_status]').getBoundingClientRect();
      return { red: rows('red_list'), gray: rows('unknown_gray_list'), left: [...document.querySelectorAll('[data-testid=list-left]')].map(e => e.textContent), below: [...document.querySelectorAll('.wall .widget')].filter(w => w.getBoundingClientRect().bottom > bottom + 1 || w.scrollHeight > w.clientHeight + 1).length, spare: bottom - 12 - last.bottom, row: document.querySelector('[data-widget=red_list] tbody tr').getBoundingClientRect().height }; });
    let kept;
    await wall.goto(`${app.base}/`);
    for (const [w, h] of [[1366, 768], [1920, 1080], [1366, 768]]) {   // (the window changes under the page)
      await wall.setViewportSize({ width: w, height: h }); await wall.waitForTimeout(500); await wall.locator('[data-widget=red_list] [data-testid=list-left]').waitFor({ timeout: 10000 });
      kept = await shape(); assert.strictEqual(kept.below, 0, JSON.stringify(kept)); assert.strictEqual(kept.gray, 3, 'the short list is whole'); assert.ok(kept.red >= 3 && kept.red < 40 && kept.spare < kept.row + 1, `as many as there is room for: ${JSON.stringify(kept)}`);
      assert.deepStrictEqual(kept.left, [`외 위험 ${40 - kept.red}`]);
    }
    // the same answers again: nothing moves (every number of rows drawn meanwhile is looked at, not only the last)
    await wall.evaluate(() => { window.seen = new Set(); const o = new MutationObserver(() => window.seen.add(document.querySelectorAll('[data-widget=red_list] tbody tr').length)); o.observe(document.querySelector('.wall-body'), { childList: true, subtree: true }); let f; (f = () => { window.seen.add(`p${document.querySelectorAll('[data-widget=red_list] tbody tr').length}`); requestAnimationFrame(f); })(); });
    await wall.waitForResponse(r => r.url().includes('/summary')); await wall.waitForResponse(r => r.url().includes('/summary')); await wall.waitForTimeout(300);
    assert.deepStrictEqual(await wall.evaluate(() => [...window.seen].filter(x => typeof x === 'string')), [`p${kept.red}`], 'what is painted never changes');
    // the space for data is said there, and only when it is not all right
    assert.match(await wall.innerText('[data-testid=capacity]'), /저장 공간[\s\S]*주의[\s\S]*82\.3%/);
    const sum = await (await wall.request.get(`${app.base}/api/v1/summary`)).json(); assert.deepStrictEqual(sum.platform.capacity, { state: 'amber', pct: 82.3, reason_code: null });
    await space('gray', 'NULL', 'capacity_query_failed'); await wall.locator('[data-testid=capacity]', { hasText: 'DB 용량을 읽지 못함' }).waitFor({ timeout: 15000 }); assert.ok(!(await wall.innerText('[data-testid=capacity]')).includes('%'));
    await space('gray', 'NULL', 'not_express'); await wall.locator('[data-testid=capacity]').waitFor({ state: 'detached', timeout: 15000 });
    await space('green', 10, null); await wall.waitForResponse(r => r.url().includes('/summary')); assert.strictEqual(await wall.locator('[data-testid=capacity]').count(), 0);
    assert.deepStrictEqual(errors, []); await wall.context().close();

    // a rotation says which of its boards can be shown, with its definition
    const showing = async uid => (await c.get(`/api/v1/boards/${uid}`)).showing; assert.deepStrictEqual(await showing('w-rot'), ['w-mix', 'w-big']); assert.strictEqual(await showing('w-mix'), undefined);
    const many = await c.put('/api/v1/admin/boards/w-rot', { definition_json: { boards: Array(201).fill('w-mix'), interval_s: 5 } }).then(() => null, e => e); assert.ok(many && /at most 200/.test(JSON.stringify(many.body || many.message)), 'a rotation of 201 is refused');

    // --- boards that do not fit even without rows say so; the rotation passes over what is switched off and takes it up again
    const rot = await wallOf('wall-rot', 'w-rot'); rot.on('pageerror', e => errors.push(String(e))); await rot.setViewportSize({ width: 1366, height: 768 });
    const on = (uid, timeout = 20000) => rot.locator(`[data-testid=wall][data-board=${uid}]`).waitFor({ timeout });
    await rot.goto(`${app.base}/`); await on('w-big'); await rot.locator('[data-testid=wall-over]').waitFor({ timeout: 10000 }); assert.strictEqual(await rot.locator('[data-widget=red_list] tbody tr').count(), 1, 'one row, so that the list is not empty');
    await on('w-mix'); await rot.locator('[data-widget=red_list] tbody tr').first().waitFor(); assert.strictEqual(await rot.locator('[data-testid=wall-over]').count(), 0);
    assert.strictEqual((await (await rot.request.get(`${app.base}/api/v1/summary`)).json()).platform.capacity.state, 'green');
    await c.put('/api/v1/admin/boards/w-big', { enabled: false }); await rot.locator('[data-testid=wall-place]').waitFor({ state: 'detached', timeout: 25000 });
    assert.deepStrictEqual(await showing('w-rot'), ['w-mix']);
    await on('w-mix'); await rot.waitForTimeout(6000); assert.strictEqual(await rot.getAttribute('[data-testid=wall]', 'data-board'), 'w-mix', 'only the board that is on');
    await c.put('/api/v1/admin/boards/w-mix', { enabled: false }); await rot.locator('[data-testid=wall-none]').waitFor({ timeout: 25000 });
    const none = await (await rot.request.get(`${app.base}/api/v1/summary`)).json(); assert.ok(!('capacity' in none.platform), 'no board that shows it: not sent');
    await c.put('/api/v1/admin/boards/w-big', { enabled: true }); await on('w-big', 25000);
    // the rotation itself switched off: nothing of it is left on the screen
    await c.put('/api/v1/admin/boards/w-rot', { enabled: false }); await rot.locator('[data-testid=wall-cannot]').waitFor({ timeout: 75000 }); assert.strictEqual(await rot.locator('.wall .widget').count(), 0);
    await c.put('/api/v1/admin/boards/w-rot', { enabled: true }); await on('w-big', 75000);
    // another board in its place: shown as soon as the wall hears of it, not called an empty rotation meanwhile
    await rot.evaluate(() => { window.none = 0; new MutationObserver(() => { if (document.querySelector('[data-testid=wall-none]')) window.none++; }).observe(document.body, { childList: true, subtree: true }); });
    await board('w-new', [{ id: 'p', kind: 'platform_status' }]); await c.put('/api/v1/admin/boards/w-rot', { definition_json: { boards: ['w-new'], interval_s: 5 } }); await on('w-new', 25000);
    await c.put('/api/v1/admin/boards/w-rot', { definition_json: { boards: ['w-big'], interval_s: 5 } }); await on('w-big', 25000); assert.strictEqual(await rot.evaluate(() => window.none), 0);
    // a rotation that cannot be read for a while: the last answer counts, and that is said
    await rot.route('**/api/v1/boards/w-rot', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' })); await rot.locator('[data-testid=wall-def-stale]').waitFor({ timeout: 20000 }); await on('w-big', 1000); await rot.unroute('**/api/v1/boards/w-rot');
    // boards that are read slower than the rotation turns: each is still seen for its time
    await c.put('/api/v1/admin/boards/w-rot', { definition_json: { boards: ['w-big', 'w-new'], interval_s: 5 } });
    for (const uid of ['w-big', 'w-new']) await rot.route(`**/api/v1/boards/${uid}`, async r => { await new Promise(x => setTimeout(x, 6000)); await r.continue().catch(() => {}); });
    await on('w-new', 45000); await rot.locator('[data-testid=board-w-new]').waitFor({ timeout: 8000 }); const from = Date.now(); await on('w-big', 9000); assert.ok(Date.now() - from > 4000, `shown for ${Date.now() - from} ms`);
    // also the board that was there before and comes back in the same place: it is waited for again
    await c.put('/api/v1/admin/boards/w-new', { enabled: false }); await rot.locator('[data-testid=wall-place]').waitFor({ state: 'detached', timeout: 25000 }); await rot.locator('[data-testid=board-w-big]').waitFor({ timeout: 8000 });
    await c.put('/api/v1/admin/boards/w-rot', { enabled: false }); await rot.locator('[data-testid=wall-cannot]').waitFor({ timeout: 25000 });
    await c.put('/api/v1/admin/boards/w-new', { enabled: true }); await c.put('/api/v1/admin/boards/w-rot', { enabled: true });
    await on('w-big', 25000); await rot.locator('[data-testid=board-w-big]').waitFor({ timeout: 8000 });
    await rot.context().close();

    // --- refused, then a failure of another kind: what was read before the refusal does not come back
    await board('w-tab', [{ id: 's', kind: 'signal_table' }, { id: 'r', kind: 'red_list' }]);
    const one = await wallOf('wall-one', 'w-tab'); one.on('pageerror', e => errors.push(String(e))); await one.setViewportSize({ width: 1366, height: 768 });
    await one.goto(`${app.base}/`);
    const count = k => one.locator(`[data-widget=${k}] tbody tr`).count(); await one.locator('[data-widget=signal_table] tbody tr').first().waitFor({ timeout: 10000 }); await one.waitForTimeout(500); const both = await count('red_list');
    const answer = (url, status) => one.route(url, r => r.fulfill({ status, contentType: 'application/json', body: '{}' }));
    // the table goes: the list below it takes the room at once, with no answer of its own to wait for
    await answer('**/api/v1/summary', 500); await answer('**/api/v1/signals', 403); await one.locator('.wall .widget.failed').waitFor({ timeout: 15000 }); await one.waitForTimeout(200); const alone = await count('red_list'); assert.ok(alone > both, `${alone} rows, ${both} beside the table`);
    // … and gives it back when the table is there again
    await one.unroute('**/api/v1/signals'); await one.locator('[data-widget=signal_table] tbody tr').first().waitFor({ timeout: 25000 }); await one.waitForTimeout(200);
    // (the band 「서버에 연결할 수 없습니다」 is there by now and takes a little of the height)
    const again = await one.evaluate(() => ({ rows: document.querySelectorAll('[data-widget=red_list] tbody tr').length, over: document.querySelector('[data-widget=red_list]').getBoundingClientRect().bottom - document.querySelector('.wall-body').getBoundingClientRect().bottom, band: !!document.querySelector('[data-testid=stale-band]') }));
    assert.ok(again.rows < alone && again.over <= 1 && again.band, JSON.stringify(again)); await one.unroute('**/api/v1/summary');
    await answer('**/api/v1/boards/w-tab', 404); await one.locator('[data-testid=wall-cannot]').waitFor({ timeout: 75000 }); await one.unroute('**/api/v1/boards/w-tab'); await answer('**/api/v1/boards/w-tab', 503);
    await one.waitForResponse(r => r.url().endsWith('/boards/w-tab') && r.status() === 503, { timeout: 25000 }); await one.waitForTimeout(300); assert.strictEqual(await one.locator('.wall .widget').count(), 0); assert.strictEqual(await one.locator('[data-testid=wall-cannot]').count(), 1);
    await one.unroute('**/api/v1/boards/w-tab'); await one.locator('[data-widget=red_list]').waitFor({ timeout: 25000 });
    assert.deepStrictEqual(errors, []);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
