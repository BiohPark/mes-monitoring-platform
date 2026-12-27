'use strict';
// V1 on the screen: from the overview to the signal in two clicks and back; whom to tell; the ways between the pages; a
// browser that lost the server; the keyboard alone; narrow, readable, on paper; the form that decides what is required;
// a site without services.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, ADMIN_PW } = require('./helpers');
const { plant, A } = require('./plant');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage, colours, readable } = require('./browser');

const t1 = k => { const m = { exports: {} }; new Function('module', 'exports', require('esbuild').transformSync(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'web', 'strings.js'), 'utf8'), { format: 'cjs', loader: 'js' }).code)(m, m.exports); return m.exports.t(k); };
const KEEP = 'P'.repeat(48);   // a contact without a space: nothing may push the page wider than the phone

test('Overview -> service -> signal, system and alert beside it, lost connection, keyboard, phone, paper, form, no services', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async t => {
  ensureBuilt();
  const p = await plant('overview_web'); const browser = await launch();
  try {
    const { c, id, pool } = p;
    // (no engine is running: a beat of now, and a limit that this test does not reach)
    await pool.request().query("UPDATE setting SET value = '3600' WHERE [key] = 'self_stale_s'; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");
    const alert = (await pool.request().query(`INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, severity) OUTPUT inserted.id VALUES ('x', ${id.moves}, 'open', NULL, SYSUTCDATETIME(), 'red')`)).recordset[0].id;
    await c.put(`${A}/service_groups/${id.Quality}`, { contact: KEEP });

    const page = await loggedInPage(browser, p.app.base, 'admin', ADMIN_PW); await page.setViewportSize({ width: 1280, height: 900 });
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    const at = sel => page.locator(sel).first(); const seen = (sel, timeout = 10000) => at(sel).waitFor({ timeout });
    const tid = k => `[data-testid=${k}]`; const text = async sel => (await at(sel).innerText()).replace(/\s+/g, ' ').trim();
    const hash = () => page.evaluate(() => location.hash); const h1 = () => text('h1');
    const fresh = async (h, sel) => { await page.goto('about:blank'); await page.goto(`${p.app.base}/${h}`); await seen(sel); };   // a real load
    const go = async (sel, to, want) => { await at(sel).click(); await page.waitForFunction(h => location.hash === h, to, { timeout: 5000 }); await seen(want); };

    await t.test('two clicks from the overview to the signal; each page says why and whom to tell; back is back', async () => {
      await fresh('', tid('svc-list')); assert.strictEqual(await hash(), '#/summary'); assert.strictEqual(await h1(), '상황판');
      const rows = await page.locator(`${tid('svc-list')} > li`).evaluateAll(l => l.map(e => [e.querySelector('h2').textContent, e.dataset.kind, e.querySelector('.pill').textContent.trim()]));
      assert.deepStrictEqual(rows.map(r => r.slice(0, 2)), [['Transport', 'red'], ['Quality', 'unknown'], ['Production', 'green']], 'the worst first, as the server has them');
      ['위험', '확인 불가', '정상'].forEach((w, i) => assert.ok(rows[i][2].includes(w), `the state is a word, not only a colour: ${rows[i][2]}`));
      assert.strictEqual(await text(tid('svc-count')), '업무 3개: 위험 1 · 확인 불가 1 · 정상 1'); assert.match(await text(tid('sb-head')), /기준 · MMP 확인 필요/, 'nothing collects here, and it says so');
      assert.strictEqual(await text(tid('sb-unacked')), '미확인 알림 1');
      const row = k => `${tid('svc-list')} > li[data-id="${id[k]}"]`;
      assert.match(await text(`${row('Transport')} ${tid('why')}`), /^db1 · moves · 위험 30분째 \d\d:\d\d:\d\d 값 95/); assert.match(await text(`${row('Quality')} ${tid('why')}`), /지켜보는 신호가 없음/);
      assert.strictEqual(await text(`${row('Transport')} ${tid('svc-alert')}`), `#${alert} 담당 없음`);
      await go(`${row('Transport')} h2 a`, `#/services/${id.Transport}`, tid('sv-head'));   // one
      assert.strictEqual(await h1(), '업무 Transport'); assert.strictEqual(await at(tid('sv-head')).getAttribute('data-kind'), 'red');
      const todo = await text(tid('do-now')); assert.match(todo, /시스템 담당\(db1\) · dba 300/); assert.match(todo, new RegExp(`알림 #${alert} 열기`));
      assert.match(await text(tid('contact')), /업무 담당 · 연락처 등록 안 됨/);
      await go(`${tid('sv-head')} ${tid('why')} a`, `#/signals/${id.moves}`, tid('signal-head'));   // two
      await page.goBack(); await seen(tid('sv-head')); assert.strictEqual(await h1(), '업무 Transport');
      await page.goBack(); await seen(tid('svc-list')); assert.strictEqual(await h1(), '상황판');
      // from the overview's own line it is one click to the signal, one to the alert
      await go(`${row('Transport')} ${tid('why')} a`, `#/signals/${id.moves}`, tid('signal-head')); await page.goBack(); await seen(tid('svc-list'));
    });

    await t.test('the ways between: service, shared system, the other service, signal, alert, loose signals, addresses', async () => {
      await fresh(`#/services/${id.Production}`, tid('sv-head')); const sys = `${tid('sv-systems')} li[data-id="${id.db1}"]`;
      assert.match(await text(sys), /함께 쓰는 업무: Transport/);
      assert.ok(!(await text(tid('sv-signals'))).includes('moves'), 'the other service\'s own signal is not listed here');
      await go(`${sys} .svc-name a`, `#/systems/${id.db1}`, tid('sv-head')); assert.strictEqual(await h1(), '시스템 db1');
      // the system is red with a signal the first service does not count: the page says on whose signals it stands
      assert.strictEqual(await at(tid('sv-head')).getAttribute('data-kind'), 'red'); assert.match(await text(tid('sv-head')), /이 시스템 전체 신호 기준/);
      assert.match(await text(tid('sv-services')), /Production.*Transport|Transport.*Production/); assert.match(await text(tid('sv-sources')), /src1 · HTTP 확인 · 60초마다/);
      await go(`${tid('sv-services')} a:text-is("Transport")`, `#/services/${id.Transport}`, tid('sv-head')); await page.waitForFunction(() => document.querySelector('h1').textContent === '업무 Transport');
      await go(`${tid('sv-signals')} li[data-id="${id.moves}"] .svc-name a`, `#/signals/${id.moves}`, tid('signal-system'));
      await go(tid('signal-system'), `#/systems/${id.db1}`, tid('sv-head')); await page.goBack(); await seen(tid('signal-system'));
      await go(`${tid('signal-head')} a:text-is("Transport")`, `#/services/${id.Transport}`, tid('do-now'));
      await go(`${tid('do-now')} a`, `#/alerts?open=${alert}`, tid('alert-system')); await go(tid('alert-system'), `#/systems/${id.db1}`, tid('sv-head'));
      await fresh(`#/alerts?open=${alert}`, tid('alert-service')); await go(`${tid('alert-service')}:text-is("업무 Transport")`, `#/services/${id.Transport}`, tid('do-now'));
      // on the system's page a signal that counts for one service only is that service's: its people first, when it calls the signal its own
      await c.put(`${A}/service_groups/${id.Transport}`, { contact: 'desk 200' }); await fresh(`#/systems/${id.db1}`, tid('do-now')); assert.match(await text(`${tid('do-now')} .do-who`), /^업무 담당\(Transport\) · desk 200$/);
      await c.put(`${A}/service_groups/${id.Transport}`, { contact: null });
      await fresh('#/summary', tid('sb-loose')); assert.strictEqual(await text(tid('sb-loose')), '업무에 넣지 않은 신호 1개: 위험 1');
      await go(tid('sb-loose'), '#/signals?svc=none', tid('signals-count'));
      await page.waitForFunction(() => document.querySelectorAll('main table tbody tr').length === 1); assert.match(await text('main table tbody'), /paper/);
      // addresses from before, and the ones nobody has
      await fresh('#/board/t1-summary', tid('board-t1-summary')); assert.strictEqual(await hash(), '#/board/t1-summary'); assert.match(await text('.sum-verdict'), /위험/, 'the line above the tiles, as before');
      for (const h of ['#/services', '#/systems']) { await fresh(h, tid('svc-list')); assert.strictEqual(await hash(), '#/summary', h); }
      await fresh('#/services/99999', 'main .err'); assert.strictEqual(await text('main .err'), '99999번 업무가 없습니다.');
      await fresh('#/systems/99999', 'main .err'); assert.strictEqual(await text('main .err'), '99999번 시스템이 없습니다.');
      await fresh('#/services/abc', 'h1'); assert.strictEqual(await h1(), '없는 화면');
    });

    await t.test('the keyboard alone: overview -> service -> signal, the heading takes the focus each time', async () => {
      await fresh('#/summary', tid('svc-list')); const focused = () => page.evaluate(() => { const e = document.activeElement; return [e.tagName, e.textContent.trim()]; });
      const to = async (name, max = 30) => { for (let i = 0; i < max; i++) { await page.keyboard.press('Tab'); if ((await focused())[1] === name) return; } assert.fail(`${name} is not reached with ${max} tabs`); };
      await to('Transport'); await page.keyboard.press('Enter'); await seen(tid('do-now')); assert.deepStrictEqual(await focused(), ['H1', '업무 Transport']);
      await to('db1 · moves', 5); await page.keyboard.press('Enter'); await seen(tid('signal-head')); assert.strictEqual((await focused())[0], 'H1');
    });

    const PAGES = () => [['#/summary', tid('svc-list')], [`#/services/${id.Transport}`, tid('do-now')], [`#/services/${id.Quality}`, tid('do-now')], [`#/systems/${id.db1}`, tid('sv-sources')], [`#/systems/${id.app1}`, tid('sv-sources')], [`#/services/${id.Production}`, tid('sv-signals')], [`#/signals/${id.screen}`, tid('signal-system')]];
    await t.test('readable on the screen and on paper; no sideways scrolling on a phone, however long a name is', async () => {
      await c.put(`${A}/service_groups/${id.Quality}`, { name: 'Q'.repeat(64) }); await c.put(`${A}/targets/${id.web1}`, { name: 'W'.repeat(64) }); await c.put(`${A}/signals/${id.screen}`, { name: 'S'.repeat(64) }); await c.put(`${A}/targets/${id.app1}`, { name: 'T'.repeat(64) }); await p.put('screen');
      await pool.request().query(`UPDATE alert SET assignee = REPLICATE('a', 64) WHERE id = ${alert}`);
      for (const [h, sel] of PAGES()) {
        await fresh(h, sel); await page.waitForFunction(w => ![...document.querySelectorAll('main [role=status]')].some(x => x.textContent === w), t1('common.loading')); readable(await colours(page), h);
        await page.emulateMedia({ media: 'print' }); readable(await colours(page), `${h} on paper`);
        // on paper a border is black, whatever colour it has on the screen, and a row has room for its sentence
        assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('.svc[class*=" e-"], .sv-head[class*=" e-"], .do-now')].map(x => getComputedStyle(x).borderLeftColor).filter(x => x !== 'rgb(0, 0, 0)')), [], `${h} on paper`);
        assert.ok((await page.evaluate(() => [...document.querySelectorAll('.svc')].map(x => getComputedStyle(x).gridTemplateColumns.split(' ').length))).every(n => n === 3), `${h} on paper`);
        // the alert beside a row stands under its reason, not squeezed under the state
        assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('.svc')].filter(x => { const [a, b] = ['.why', '.svc-side'].map(s => x.querySelector(`:scope > ${s}`)); return a && b && a.getBoundingClientRect().left !== b.getBoundingClientRect().left; }).length), 0, `${h} on paper`);
        await page.emulateMedia({ media: 'screen' });
        for (const width of [390, 320]) { await page.setViewportSize({ width, height: 800 }); const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]); assert.ok(w[0] <= w[1], `${h} at ${width}: ${w[0]} > ${w[1]}`);
          // nor may a box be pushed sideways inside: whom to call would stand outside of what is seen
          if (!/signals/.test(h)) assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('main .widget')].filter(x => x.scrollWidth > x.clientWidth).map(x => x.dataset.testid)), [], `${h} at ${width}`); }
        await page.setViewportSize({ width: 1280, height: 900 });
      }
    });

    await t.test('the server does not answer: what is shown is said to be from before, on every page, until it answers again', async () => {
      await fresh('#/summary', tid('svc-list')); assert.strictEqual(await at(tid('fresh')).getAttribute('data-old'), null);
      const dead = r => r.abort(); await page.route('**/api/**', dead);
      await seen(`${tid('fresh')}[data-old=unreachable]`, 25000); assert.match(await text(`${tid('fresh')} [role=status]`), /마지막으로 확인한 상태 \d\d:\d\d:\d\d/);
      assert.strictEqual(await page.locator(`${tid('svc-list')} > li`).count(), 3, 'the last known states stay'); readable(await colours(page), 'the overview from before');
      await page.unroute('**/api/**', dead); await seen(`${tid('fresh')}:not([data-old])`, 15000);
      // a page of its own request: that one fails while the summary still comes
      await fresh(`#/services/${id.Transport}`, tid('do-now')); const one = new RegExp(`/api/v1/services/${id.Transport}`); await page.route(one, dead);
      await seen(`${tid('fresh')}.old[data-old=unread]`, 15000); assert.strictEqual(await page.locator(`${tid('fresh')} [role=status]`).count(), 1); assert.match(await text(`${tid('fresh')} [role=status]`), /마지막으로 확인한 상태/); await seen(tid('do-now'));
      await page.unroute(one, dead); await seen(`${tid('fresh')}:not([data-old])`, 15000);
      // the signal list says it of itself
      await fresh('#/signals', tid('signals-count')); assert.strictEqual(await page.locator(tid('signals-stale')).count(), 0); const list = /\/api\/v1\/signals(\?|$)/; await page.route(list, dead);
      await seen(tid('signals-stale'), 25000); await page.unroute(list, dead); await page.locator(tid('signals-stale')).waitFor({ state: 'detached', timeout: 25000 });
    });

    await t.test('the server answers, but its collection stands still or does not save: dimmed too, and said', async () => {
      const say = change => page.route('**/api/v1/summary', async r => { const a = await r.fetch(); const j = await a.json(); Object.assign(j.platform, change); await r.fulfill({ response: a, json: j }); });
      for (const [kind, change, line] of [['degraded', { health: 'degraded' }, /다 저장하지 못하고 있어/], ['stopped', { last_heartbeat_utc: new Date(Date.now() - 2 * 3600e3).toISOString() }, /마지막으로 확인한 상태 \d\d:\d\d:\d\d/]]) {
        await say(change); for (const h of ['#/summary', `#/services/${id.Transport}`, `#/systems/${id.db1}`]) { await fresh(h, `${tid('fresh')}.old[data-old=${kind}]`); assert.match(await text(`${tid('fresh')} [role=status]`), line, h); readable(await colours(page), `${h} ${kind}`); }
        await page.unroute('**/api/v1/summary');
      }
    });

    await t.test('a system that is switched off: in the list of the service, without a judgement; its page says so', async () => {
      await p.sys('spare', 'desk 900', ['Production', 'other']); await c.put(`${A}/targets/${id.spare}`, { enabled: false });
      await fresh(`#/services/${id.Production}`, tid('sv-systems')); const row = `${tid('sv-systems')} li[data-id="${id.spare}"]`; assert.strictEqual(await at(row).getAttribute('data-kind'), 'off');
      assert.strictEqual(await text(row), '꺼져 있음 기타 spare'); assert.strictEqual(await page.locator(`${tid('sv-systems')} li`).last().getAttribute('data-id'), String(id.spare));
      await fresh(`#/systems/${id.spare}`, tid('is-off')); assert.match(await text(tid('sv-head')), /^시스템 담당 · desk 900$/); assert.strictEqual(await page.locator(tid('do-now')).count(), 0);
    });

    await t.test('someone who only looks: the same pages, whom to call too; nothing to take or to set', async () => {
      await c.post(`${A}/users`, { login: 'view1', role: 'viewer', password: 'synthetic-password-1' }); const other = await loggedInPage(browser, p.app.base, 'view1', 'synthetic-password-1'); const bad = []; other.on('pageerror', e => bad.push(String(e)));
      const open = async (h, k) => { await other.goto('about:blank'); await other.goto(`${p.app.base}/${h}`); await other.locator(tid(k)).first().waitFor({ timeout: 10000 }); return (await other.locator('main').innerText()).replace(/\s+/g, ' '); };
      const s = await open('#/summary', 'svc-list'); assert.match(s, /미확인 알림 1/); assert.ok(!s.includes(t1('sb.mine')), s);
      assert.match(await open(`#/services/${id.Transport}`, 'do-now'), /시스템 담당\(db1\) · dba 300/); assert.match(await open(`#/systems/${id.db1}`, 'sv-sources'), /src1/); assert.deepStrictEqual(bad, []); await other.close();
    });

    await t.test('the form decides what a service needs: saved, and the overview says it', async () => {
      await fresh('#/admin/signals', `${tid('admin-signals')} table`); assert.strictEqual(await at('#fld-required').isChecked(), true, 'a new signal counts');
      await at('button[aria-label="고치기: queue"]').click(); await page.waitForFunction(() => document.querySelector('#fld-name').value === 'queue');
      assert.strictEqual(await at('#fld-required').isChecked(), false); await at('#fld-required').check(); await page.getByRole('button', { name: '저장', exact: true }).click();
      for (let i = 0; i < 100 && (await p.overview()).Production.state !== 'amber'; i++) await page.waitForTimeout(50);
      await fresh('#/summary', `${tid('svc-list')} > li[data-id="${id.Production}"][data-kind=amber]`);
    });

    await t.test('no service to show: the board as before, with a line that says why and, for an administrator, where', async () => {
      for (const k of ['Production', 'Transport', 'Quality']) await c.put(`${A}/service_groups/${id[k]}`, { enabled: false });
      await fresh('#/summary', tid('svc-none')); await seen(`${tid('board-t1-summary')} .tiles`); assert.strictEqual(await page.locator(`${tid('svc-none')} a`).getAttribute('href'), '#/admin/service_groups');
      const dead = r => r.abort(); await page.route('**/api/v1/summary', dead); await seen(`${tid('fresh')}.old[data-old=unreachable] ${tid('board-t1-summary')}`, 25000); readable(await colours(page), 'the board from before');
      assert.match(await text(`${tid('fresh')} [role=status]`), /마지막으로 확인한 상태 \d\d:\d\d:\d\d/); assert.deepStrictEqual(await page.locator('.old .tile').evaluateAll(l => [...new Set(l.map(e => getComputedStyle(e).backgroundColor))]), ['rgba(0, 0, 0, 0)'], 'no state in colour'); await page.unroute('**/api/v1/summary', dead);
      await fresh(`#/services/${id.Transport}`, tid('is-off')); assert.strictEqual(await page.locator(tid('do-now')).count(), 0, 'nothing to do for a service that is off');
    });
    assert.deepStrictEqual(errors, []);
  } finally { await browser.close(); await p.close(); }
});
