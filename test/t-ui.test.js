'use strict';
// U1a screen shell: URL state survives back/forward (checked on the rows and tabs shown, not only the address), keyboard
// path and focus, rendered contrast (screen and print), reflow at 320 px, role routing, late answers, the daily table,
// and every text coming from src/web/strings.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sql, skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sleep } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage, ROOT } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

test('Strings: no Hangul outside strings.js, every t() key exists', () => {
  const dir = path.join(ROOT, 'src/web');
  const dict = fs.readFileSync(path.join(dir, 'strings.js'), 'utf8');
  const keys = new Set([...dict.matchAll(/'([\w.]+)':/g)].map(m => m[1]));
  for (const f of fs.readdirSync(dir).filter(x => /\.(js|jsx|html)$/.test(x) && x !== 'strings.js')) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const hangul = src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /[가-힣]/.test(l.replace(/\/\/.*$/, '')));
    assert.deepStrictEqual(hangul.map(([n]) => `${f}:${n}`), [], 'text belongs in strings.js');
    for (const m of src.matchAll(/\bt\('([\w.]+)'/g)) assert.ok(keys.has(m[1]), `${f}: missing key ${m[1]}`);
    // the form descriptions name their labels, hints and option texts as keys (shown through t(f.label) and the like)
    if (f === 'forms.js') for (const m of src.matchAll(/'((?:f|h|o|role)\.[\w.]+)'/g)) assert.ok(keys.has(m[1]), `${f}: missing key ${m[1]}`);
  }
});

const L = c => { const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const x = L(a); const y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

test('U1a: URL state, keyboard, contrast, reflow, roles, late answers, daily table', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async t => {
  ensureBuilt();
  const pool = await freshDb('ui');
  const app = await startApp(pool);
  const bad = createFakeTarget(); bad.setMode('down500'); const bp = await bad.listen();
  const good = createFakeTarget(); const gp = await good.listen();
  const browser = await launch();
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const mk = async (name, port) => {
      const tg = await c.post('/api/v1/admin/targets', { name: `tg-${name}` });
      const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: `src-${name}`, interval_s: 1, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health` } });
      const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
      await c.post('/api/v1/admin/policies', { signal_id: s.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
      return s;
    };
    const red = await mk('ui-red', bp); const green = await mk('ui-green', gp);
    await app.engine.runCycle({ force: true }); await app.engine.runCycle({ force: true });
    // daily rows: 10 days ago with a 0 minimum, 8 days ago failures only, 9 days ago nothing
    const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
    await pool.request().input('s', sql.Int, red.id).input('a', sql.NVarChar(30), `${day(10)}T03:00:00`).input('b', sql.NVarChar(30), `${day(8)}T03:00:00`)
      .query(`INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count) VALUES
        (@s, @a, 1, 4, 10, 0, 5, 0, 0), (@s, @b, 1, 0, NULL, NULL, NULL, 2, 0)`);
    await c.post('/api/v1/admin/users', { login: 'ui-wall', role: 'wall', password: 'wall-password-123' });
    await c.post('/api/v1/admin/users', { login: 'ui-view', role: 'viewer', password: 'view-password-123' });
    const LONG = 'W'.repeat(64);
    await c.post('/api/v1/admin/users', { login: LONG, role: 'viewer', password: 'long-password-123' });

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const hash = () => page.evaluate(() => location.hash);
    const active = () => page.evaluate(() => { const e = document.activeElement; return { tag: e.tagName, id: e.id, text: e.textContent.trim().slice(0, 60), cls: e.className }; });
    const fresh = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };   // a real load (a hash-only goto keeps focus)
    const rowsShown = () => page.locator('main tbody tr td:nth-child(2) a').allInnerTexts();

    // --- 1. back / forward restore what is shown, not only the address
    await page.goto(`${app.base}/#/alerts`); await seen('main h1');
    await page.evaluate(() => { location.hash = '#/'; });   // empty route: replaced by the summary, no back-button trap
    await seen('[data-testid=board-t1-summary] .tiles');
    assert.strictEqual(await hash(), '#/summary');
    await page.goBack(); await seen('main h1:text-is("알림")');
    assert.strictEqual(await hash(), '#/alerts');
    await page.goForward(); await seen('[data-testid=board-t1-summary]');
    await page.click('nav a:text-is("신호")'); await seen('[data-testid=signals-count]');
    await page.selectOption('select >> nth=0', 'red');
    await page.waitForFunction(() => location.hash === '#/signals?state=red');
    assert.deepStrictEqual(await rowsShown(), ['ui-red']);
    await page.click('main tbody a:text-is("ui-red")'); await seen('[data-testid=signal-head]');
    await page.click('nav a:text-is("관리")'); await seen('[data-testid=admin-signals] table');
    assert.strictEqual(await hash(), '#/admin/signals', '#/admin is an alias, replaced');
    await page.click('nav[aria-label="관리 항목"] a:text-is("사용자")'); await seen('[data-testid=admin-users] td:text-is("ui-wall")');
    await page.goBack(); await seen('[data-testid=admin-signals] td:text-is("ui-red")');
    assert.strictEqual(await page.getAttribute('nav[aria-label="관리 항목"] a[aria-current=page]', 'href'), '#/admin/signals');
    await page.goBack(); await seen('[data-testid=signal-head]:has-text("ui-red")');
    assert.strictEqual(await hash(), `#/signals/${red.id}`);
    await page.goBack(); await seen('[data-testid=signals-count]');
    assert.strictEqual(await hash(), '#/signals?state=red');
    assert.strictEqual(await page.inputValue('select >> nth=0'), 'red');
    assert.deepStrictEqual(await rowsShown(), ['ui-red']);
    await page.goBack(); await seen('[data-testid=board-t1-summary]');
    await page.goForward(); await seen('[data-testid=signals-count]');
    assert.deepStrictEqual(await rowsShown(), ['ui-red']);
    // typing in the search box keeps focus and replaces (does not stack) history entries
    const len0 = await page.evaluate(() => history.length);
    await page.focus('input[type=search]'); await page.keyboard.type('gre');
    await page.waitForFunction(() => location.hash === '#/signals?state=red&q=gre');
    assert.strictEqual((await active()).tag, 'INPUT', 'focus stays in the search box');
    assert.strictEqual(await page.evaluate(() => history.length), len0);

    // --- 2. keyboard: skip link, nav, focus ring, page change focuses the heading, Enter opens a signal
    await fresh('#/summary'); await seen('[data-testid=board-t1-summary] .tiles');
    await page.keyboard.press('Tab');
    assert.match((await active()).cls, /skip/);
    await page.keyboard.press('Enter');
    assert.strictEqual((await active()).id, 'main');
    assert.strictEqual(await hash(), '#/summary', 'the skip link does not change the route');
    await fresh('#/summary'); await seen('[data-testid=board-t1-summary] .tiles');
    for (const _ of [1, 2, 3]) await page.keyboard.press('Tab');   // skip link, 요약, 신호
    assert.strictEqual((await active()).text, '신호');
    const ring = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth), color: s.outlineColor, bg: getComputedStyle(document.querySelector('nav')).backgroundColor }; });
    assert.strictEqual(ring.style, 'solid'); assert.ok(ring.width >= 2, `ring ${ring.width}px`);
    assert.ok(ratio(ring.color, ring.bg) >= 3, `focus ring contrast ${ratio(ring.color, ring.bg).toFixed(2)}`);
    await page.keyboard.press('Enter'); await seen('[data-testid=signals-count]');
    assert.deepStrictEqual(await active(), { tag: 'H1', id: '', text: '신호', cls: 'page-title' });
    let found = false;
    for (let i = 0; i < 40 && !found; i++) { await page.keyboard.press('Tab'); found = (await active()).text === 'ui-green'; }
    assert.ok(found, 'a signal link is reachable by Tab');
    await page.keyboard.press('Enter'); await seen('[data-testid=signal-head]');
    assert.strictEqual((await active()).tag, 'H1');
    assert.match(await page.title(), /ui-green/);

    // --- 3. rendered contrast on three screens (states, text, links, form fields and edges, error text), then on paper.
    // Colours are read from the rendered page; any faded element or ancestor, or a see-through background, fails.
    const measure = () => page.evaluate(() => [...document.querySelectorAll('#probe .pill, #probe .tile .name, #probe .band, .tile .label, .tile .counts, .widget h2, .muted, .err, .ok, caption, a, input, select, textarea, button, td, th')]
      .filter(e => e.getClientRects().length && e.textContent.trim() !== '' || /^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && e.getClientRects().length).map(e => {
        const s = getComputedStyle(e);
        let op = 1; for (let x = e; x; x = x.parentElement) op *= Number(getComputedStyle(x).opacity);
        let bgEl = e; let bg = 'rgba(0, 0, 0, 0)';
        while (bgEl && (bg = getComputedStyle(bgEl).backgroundColor) === 'rgba(0, 0, 0, 0)') bgEl = bgEl.parentElement;
        let under = bgEl && bgEl.parentElement; let ubg = 'rgba(0, 0, 0, 0)';
        while (under && (ubg = getComputedStyle(under).backgroundColor) === 'rgba(0, 0, 0, 0)') under = under.parentElement;
        return { what: `${e.tagName}.${e.className}`, color: s.color, bg: bgEl ? bg : getComputedStyle(document.documentElement).backgroundColor, op, edge: s.borderTopColor, edgeW: parseFloat(s.borderTopWidth), under: under ? ubg : 'rgb(15, 20, 25)' };
      }));
    const probe = () => page.evaluate(() => {   // one of each state, and the band, with the real stylesheet
      const box = document.createElement('div'); box.id = 'probe'; box.className = 'widget';
      box.innerHTML = ['green', 'amber', 'red', 'gray', 'hold'].map(s => `<span class="pill s-${s}">x</span><div class="tile s-${s}"><div class="name">x</div></div>`).join('') + '<div class="band">x</div>';
      document.querySelector('main').append(box);
    });
    const check = (pairs, where) => {
      assert.ok(pairs.length > 10, `${where}: ${pairs.length} elements`);
      for (const p of pairs) {
        assert.strictEqual(p.op, 1, `${where} ${p.what} is not faded`);
        assert.ok(!/rgba/.test(p.bg), `${where} ${p.what} background ${p.bg} is opaque`);
        assert.ok(ratio(p.color, p.bg) >= 4.5, `${where} ${p.what} text ${p.color} on ${p.bg}: ${ratio(p.color, p.bg).toFixed(2)}`);
        if (/^(INPUT|SELECT|TEXTAREA|BUTTON)\./.test(p.what)) assert.ok(ratio(p.edge, p.under) >= 3 || ratio(p.bg, p.under) >= 3, `${where} ${p.what} edge ${ratio(p.edge, p.under).toFixed(2)}`);
      }
    };
    await fresh('#/summary'); await seen('[data-testid=board-t1-summary] .tiles'); await probe();
    check(await measure(), 'summary');
    // state never rests on colour alone: every real tile and badge carries its shape
    assert.strictEqual(await page.evaluate(() => [...document.querySelectorAll('.tile, .pill')].filter(e => !e.closest('#probe') && !e.querySelector('svg.shape[data-shape]')).length), 0);
    await page.emulateMedia({ media: 'print' });
    check(await measure(), 'summary on paper');
    const pr = await page.evaluate(() => ({ nav: getComputedStyle(document.querySelector('nav')).display, red: getComputedStyle(document.querySelector('#probe .pill.s-red')).borderTopWidth, amber: getComputedStyle(document.querySelector('#probe .pill.s-amber')).borderTopStyle }));
    assert.deepStrictEqual(pr, { nav: 'none', red: '3px', amber: 'dashed' }, 'on paper states differ by edge too');
    await page.emulateMedia({ media: 'screen' });
    await page.evaluate(() => { location.hash = '#/signals'; }); await seen('[data-testid=signals-count]');
    check(await measure(), 'signals');
    await page.evaluate(() => { location.hash = '#/admin/users'; }); await seen('[data-testid=admin-users] table');
    await page.click('button:text-is("저장")'); await seen('.field .err');   // an empty form: the required fields say so
    check(await measure(), 'admin with an error');
    await page.emulateMedia({ media: 'print' });
    check(await measure(), 'admin on paper');
    await page.emulateMedia({ media: 'screen' });

    // --- 4. reflow: 320 CSS px wide, no page-wide horizontal scroll (admin screens, and a 64-character login in the menu)
    await page.setViewportSize({ width: 320, height: 800 });
    const narrow = async (pg, list) => {
      for (const [h, sel] of list) {
        await pg.evaluate(x => { location.hash = x; }, h); await pg.locator(sel).first().waitFor({ timeout: 10000 });
        const w = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
        assert.ok(w.sw <= w.cw, `${h}: ${w.sw} > ${w.cw}`);
      }
    };
    await narrow(page, [['#/admin/users', '[data-testid=admin-users] table'], [`#/signals/${red.id}`, '[data-testid=daily]']]);
    await page.setViewportSize({ width: 1280, height: 800 });
    const longPage = await loggedInPage(browser, app.base, LONG, 'long-password-123');
    await longPage.setViewportSize({ width: 320, height: 800 });
    await longPage.goto(`${app.base}/#/summary`);
    await narrow(longPage, [['#/summary', '[data-testid=board-t1-summary] .tiles'], ['#/signals', '[data-testid=signals-count]'], ['#/alerts', '[data-testid=alerts], [data-testid=alerts-none]'], ['#/alerts?tab=history', '[data-testid=alerts-history], [data-testid=history-none]'], ['#/alerts?tab=handover', '[data-testid=handover]'], [`#/signals/${red.id}`, '[data-testid=daily]']]);
    await longPage.context().close();
    await page.evaluate(x => { location.hash = x; }, `#/signals/${red.id}`); await seen('[data-testid=daily]');

    // --- 5. signal detail: daily table keeps 0, marks a failures-only day and the missing day between
    const daily = await page.locator('[data-testid=daily] tbody tr').evaluateAll(rs => rs.map(r => [r.querySelector('th').textContent, r.dataset.missing || '', [...r.querySelectorAll('td')].map(td => td.textContent).join('|')]));
    assert.deepStrictEqual(daily, [[day(8), '', '—|실패만|—|2|2|0'], [day(9), 'true', '자료 없음'], [day(10), '', '0|2.5|5|4|0|0']]);
    assert.ok(await page.locator('[data-testid=periods] tbody tr').count() >= 1);

    // --- 6. a late answer for the tab you left never shows on the tab you are on
    await page.route('**/api/v1/admin/targets', async r => { await sleep(1500); await r.continue().catch(() => {}); });
    const sent = page.waitForRequest('**/api/v1/admin/targets');
    await page.evaluate(() => { location.hash = '#/admin/targets'; });
    await sent;   // the slow request is really in flight before the tab changes
    await page.evaluate(() => { location.hash = '#/admin/users'; });
    await seen('[data-testid=admin-users] td:text-is("ui-view")');
    await sleep(2000);
    assert.strictEqual(await page.locator('[data-testid=admin-targets]').count(), 0);
    assert.strictEqual(await page.locator('[data-testid=admin-users] td:text-is("tg-ui-red")').count(), 0);
    await page.unroute('**/api/v1/admin/targets');
    await page.context().close();

    // --- 7. roles: a wall account always lands on a wall; a viewer gets a refusal, not the admin screen
    const wall = await loggedInPage(browser, app.base, 'ui-wall', 'wall-password-123');
    await wall.goto(`${app.base}/#/admin/users`); await wall.locator('[data-testid=wall] .tiles').first().waitFor({ timeout: 10000 });
    assert.strictEqual(await wall.evaluate(() => location.hash), '#/wall/wall-rotate');
    assert.strictEqual(await wall.locator('nav, .wall-exit').count(), 0);
    await wall.context().close();
    const view = await loggedInPage(browser, app.base, 'ui-view', 'view-password-123');
    await view.goto(`${app.base}/#/admin/users`); await view.locator('main p:text-is("이 화면을 볼 권한이 없습니다.")').waitFor({ timeout: 10000 });
    assert.strictEqual(await view.locator('nav a:text-is("관리")').count(), 0);
    await view.context().close();
    // the session ends (expired, restarted server): the login says so and returns to the same address
    const p2 = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    await p2.goto(`${app.base}/#/signals?state=red`); await p2.locator('[data-testid=signals-count]').waitFor();
    await pool.request().query('DELETE FROM app_session');
    await p2.locator('[role=alert]:has-text("로그인이 끝났습니다")').waitFor({ timeout: 15000 });
    await p2.fill('input[autocomplete=username]', 'admin'); await p2.fill('input[type=password]', ADMIN_PW); await p2.click('button[type=submit]');
    await p2.locator('[data-testid=signals-count]').waitFor();
    assert.strictEqual(await p2.evaluate(() => location.hash), '#/signals?state=red');
  } finally { await browser.close(); await app.close(); await pool.close(); await bad.close(); await good.close(); }
});

// B5a: the signed-in person's own password; a server that cannot answer keeps the screen waiting (not the login); the
// logout shows the login only when the server has ended the session.
test('B5a: own password page, waiting for a server that does not answer, logout', { skip: skipNoDb || skipNoBrowser, timeout: 120e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('ui_b5a');
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base);
    await c.post('/api/v1/admin/users', { login: 'acc1', role: 'viewer', password: 'first-password-123' });
    const page = await loggedInPage(browser, app.base, 'acc1', 'first-password-123');
    await page.goto(`${app.base}/#/summary`);
    await page.click('nav a[title="내 계정"]');
    await page.locator('h1:text-is("내 계정")').waitFor();
    const [cur, nw, again] = ['current-password', 'new-password', 'new-password'].map((a, i) => page.locator(`form.account input[autocomplete=${a}]`).nth(i === 2 ? 1 : 0));
    // checked in the form first: each field says what is wrong with it
    await cur.fill('first-password-123'); await nw.fill('short'); await again.fill('other'); await page.click('form.account button[type=submit]');
    await page.locator('#acc-nw-err:text-is("새 비밀번호는 12자 이상 1024자 이하여야 합니다.")').waitFor();
    await page.locator('#acc-again-err:text-is("두 번 넣은 새 비밀번호가 다릅니다.")').waitFor();
    assert.strictEqual(await nw.getAttribute('aria-describedby'), 'acc-nw-err');
    // the server's answer about the current password lands on that field
    await cur.fill('not-my-password-123'); await nw.fill('second-password-123'); await again.fill('second-password-123'); await page.click('form.account button[type=submit]');
    await page.locator('#acc-cur-err:text-is("지금 비밀번호가 맞지 않습니다.")').waitFor();
    await cur.fill('first-password-123'); await page.click('form.account button[type=submit]');
    await page.locator('[role=status]:has-text("비밀번호를 바꿨습니다.")').waitFor();
    assert.strictEqual(await cur.inputValue(), '', 'the fields are emptied');
    // this browser stays signed in (it got the new session); the old password is over
    await page.goto(`${app.base}/#/signals`); await page.locator('[data-testid=signals-count]').waitFor();
    await assert.rejects(client(app.base, 'acc1', 'first-password-123'), e => e.status === 401);

    // the server does not answer /me on a fresh load: the screen waits and asks again — it does not show the login
    let block = true;
    await page.route('**/api/v1/me', r => (block ? r.abort() : r.continue()));
    await page.reload();
    await page.locator('[role=status]:has-text("서버가 응답하지 않습니다")').waitFor({ timeout: 10000 });
    assert.strictEqual(await page.locator('form.login').count(), 0);
    block = false;
    await page.locator('[data-testid=signals-count]').waitFor({ timeout: 15000 });
    await page.unroute('**/api/v1/me');

    // logout: refused by the server -> still signed in, and it says so; then it works
    let fail = true;
    await page.route('**/api/v1/logout', r => (fail ? r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"storage_unavailable"}' }) : r.continue()));
    await page.click('nav button:text-is("로그아웃")');
    await page.locator('nav [role=alert]:has-text("로그아웃하지 못했습니다")').waitFor();
    assert.strictEqual(await page.locator('form.login').count(), 0);
    fail = false;
    await page.click('nav button:text-is("로그아웃")');
    await page.locator('form.login').waitFor();
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE u.login = 'acc1'")).recordset[0].n, 0, 'the session row is gone');
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
