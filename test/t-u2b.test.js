'use strict';
// U2b in a real browser: a quick maintenance started from the signal page, the banner, the maintenance screen (what
// is running, what ending it will do, later, end now), what a viewer sees, and the one word for it.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, sleep } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

test('U2b: quick maintenance from the signal page, the banner, the screen (later, end now), the real state beside 점검, a viewer reads only', { skip: skipNoDb || skipNoBrowser, timeout: 300e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u2bweb');
  const fake = createFakeTarget(); const port = await fake.listen();
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'h', interval_s: 1, timeout_ms: 2000, config_json: { url: `http://127.0.0.1:${port}/health` } });
    const tg = await c.post('/api/v1/admin/targets', { name: 'press-1' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'up', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
    await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'low', red_on: 0, enter_n: 1, exit_n: 1 });
    const PW = 'shift-password-123';
    for (const [login, role] of [['op1', 'operator'], ['view1', 'viewer']]) await c.post('/api/v1/admin/users', { login, role, password: PW });
    const cycle = async mode => { fake.setMode(mode); return app.engine.runCycle({ force: true }); };
    const rowOf = async () => (await pool.request().query('SELECT TOP (1) * FROM maintenance_window ORDER BY id DESC')).recordset[0];
    const alerts = async () => (await pool.request().query(`SELECT id, status, resolved_reason FROM alert WHERE signal_id = ${sig.id} ORDER BY id`)).recordset;
    await cycle('down500');
    const A = (await alerts())[0];

    const page = await loggedInPage(browser, app.base, 'op1', PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const gone = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ state: 'detached', timeout });
    const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
    const go = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };
    const asked = []; page.on('dialog', d => { asked.push(d.message()); d.accept(); });

    // --- nothing in maintenance: no banner. From the signal: this signal, an hour, why
    await go(`#/signals/${sig.id}`); await seen('[data-testid=signal-head]');
    assert.strictEqual(await page.locator('[data-testid=mw-band]').count(), 0);
    await page.click('[data-testid=signal-quick]'); await seen('[data-testid=mw-quick]');
    assert.match(await page.innerText('[data-testid=mw-covers]'), /적용 신호 1개\. 그중 1개가 지금 위험입니다/);
    await page.click('[data-testid=mw-start]'); await seen('[data-testid=mw-err]');
    assert.strictEqual(await page.innerText('[data-testid=mw-err]'), '사유를 적으세요.');
    assert.strictEqual(await rowOf(), undefined, 'nothing is started without a reason');
    await page.fill('[data-testid=mw-reason]', '베어링 교체');
    await page.click('[data-testid=mw-start]');
    // the banner shows at once (the snapshot is read again), before the engine's next cycle has applied it
    await seen('[data-testid=mw-band-active]');
    let w = await rowOf();
    // a time as the screens say it: the hour today, with its date on another day (the test may run across Seoul's midnight)
    const f = (d, o) => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour12: false, ...o }).format(new Date(d));
    const ymd = { year: 'numeric', month: '2-digit', day: '2-digit' };
    const hm = d => (f(d, ymd) !== f(Date.now(), ymd) ? f(d, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : f(d, { hour: '2-digit', minute: '2-digit' }));
    const re = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.deepStrictEqual([w.name, w.reason, w.scope, w.scope_id, w.created_by, (new Date(w.end_utc) - new Date(w.start_utc)) / 60e3], ['quick', '베어링 교체', 'signal', sig.id, 'op1', 60]);
    assert.strictEqual((await page.innerText('[data-testid=mw-band-active]')).trim(), `점검 중 1건 · 가장 늦은 끝 ${hm(w.end_utc)}`);

    // (until the engine has looked, the screen says it is not applied yet)
    await go('#/maintenance'); await seen('[data-testid=mw-pending]');
    // --- the engine applies it: the signal is shown as 점검, with what is real beside it; the signal page names the window and its end
    await cycle('down500');
    await go('#/signals'); await seen('[data-testid=signals-count]');
    const cell = page.locator('main tbody tr', { hasText: 'up' }).locator('td >> nth=0');
    assert.strictEqual((await cell.innerText()).replace(/\s+/g, ' ').trim(), '점검 · 실제 위험');
    assert.strictEqual(await cell.locator('.raw-state').getAttribute('data-raw'), 'red');
    assert.ok(!(await page.innerText('body')).includes('홀드'));
    await go(`#/signals/${sig.id}`); await seen('[data-testid=signal-window]');
    assert.match(await page.innerText('[data-testid=signal-hold]'), /^점검 「빠른 점검」 중 — 수집·기록은 계속, 알림은 멈춤/);
    assert.ok((await page.innerText('[data-testid=signal-window]')).startsWith(`점검은 ${hm(w.end_utc)}까지입니다.`));
    assert.strictEqual(await page.locator('[data-testid=signal-quick]').count(), 0, 'held already: nothing to start');

    // --- the screen, by the banner: the row, the warning, later
    await page.click('[data-testid=mw-band]'); await seen('[data-testid=mw-active] li');
    assert.strictEqual(await page.locator('[data-testid=mw-pending]').count(), 0);
    assert.strictEqual(await hash(), '#/maintenance');
    let line = await page.innerText('[data-testid=mw-active] li');
    assert.match(line, new RegExp(`^빠른 점검 · 신호 「up」 · ${re(hm(w.end_utc))}까지 \\((?:1시간 0분|\\d+분) 남음\\) · 적용 1개 · op1 · 베어링 교체 · 지금대로라면 끝난 뒤 다음 수집 주기에 신호 1개가 위험으로 돌아가고 새 알림이 열립니다`));
    await page.click('[data-testid=mw-plus-30]');
    await page.waitForFunction(end => !document.querySelector('[data-testid=mw-active] li').textContent.includes(`${end}까지`), hm(w.end_utc));
    let w2 = await rowOf();
    assert.strictEqual((new Date(w2.end_utc) - new Date(w2.start_utc)) / 60e3, 90);
    assert.ok((await page.innerText('[data-testid=mw-active] li')).includes(`${hm(w2.end_utc)}까지`));
    // a second one for the same signal is refused in words
    await page.selectOption('[data-testid=mw-sid]', String(sig.id)); await page.fill('[data-testid=mw-reason]', '또'); await page.click('[data-testid=mw-start]');
    await seen('[data-testid=mw-err]');
    assert.strictEqual(await page.innerText('[data-testid=mw-err]'), `이미 점검 중입니다(「빠른 점검」, ${hm(w2.end_utc)}까지).`);
    assert.strictEqual(await page.locator('[data-testid=mw-scope]').count(), 0, 'an operator starts one for a signal only');

    // --- a viewer reads the schedule: no buttons, no form, not who and why
    const vp = await loggedInPage(browser, app.base, 'view1', PW);
    await vp.goto(`${app.base}/#/maintenance`); await vp.locator('[data-testid=mw-active] li').waitFor();
    line = await vp.innerText('[data-testid=mw-active] li');
    assert.ok(line.startsWith('빠른 점검 · 신호 「up」') && !line.includes('op1') && !line.includes('베어링'), line);
    assert.deepStrictEqual([await vp.locator('main button').count(), await vp.locator('[data-testid=mw-quick]').count()], [0, 0]);
    await vp.locator('[data-testid=mw-band-active]').waitFor();
    await vp.context().close();

    // --- end now: asked with what it will do; the banner goes; the engine's next cycle shows the signal red with a new alert
    await sleep(1100);
    await page.click('[data-testid=mw-end]'); await gone('[data-testid=mw-active] li');
    assert.strictEqual(asked.pop(), '「빠른 점검」 점검을 지금 끝낼까요? 지금대로라면 다음 수집 주기에 신호 1개가 위험으로 돌아가고 새 알림이 열립니다.');
    await gone('[data-testid=mw-band]');
    assert.match(await page.innerText('[data-testid=mw-rest]'), /빠른 점검 · 신호 「up」 · .* · 끝남 · op1 · 베어링 교체/);
    await cycle('down500');
    const al = await alerts();
    assert.deepStrictEqual([al.length, al[0].id, al[0].resolved_reason, al[1].status], [2, A.id, 'hold_ended', 'open']);
    await go(`#/signals/${sig.id}`); await seen('[data-testid=signal-alert]');
    assert.strictEqual(await page.innerText('[data-testid=signal-alert]'), `열린 알림 #${al[1].id} · 위험 · 미확인`);
    assert.strictEqual(await page.locator('[data-testid=signal-head] [data-state]').first().getAttribute('data-state'), 'red');
    await seen('[data-testid=signal-quick]');

    // --- an administrator: a target too, and the way to the form; a window that starts within the hour is announced
    const adm = await loggedInPage(browser, app.base, 'admin', require('./helpers').ADMIN_PW);
    await c.post('/api/v1/admin/maintenance', { name: '야간 배치', reason: '정기 작업', scope: 'target', scope_id: tg.id, kind: 'once', start_utc: new Date(Date.now() + 20 * 60e3).toISOString(), end_utc: new Date(Date.now() + 80 * 60e3).toISOString() });
    await adm.goto(`${app.base}/#/maintenance`); await adm.locator('[data-testid=mw-coming] li').waitFor();
    assert.match(await adm.innerText('[data-testid=mw-coming] li'), /^야간 배치 · 시스템 「press-1」 · .* ~ .* · 적용 1개 · admin · 정기 작업$/);
    assert.match(await adm.innerText('[data-testid=mw-band-soon]'), /^1시간 안에 시작하는 점검 1건 · .*\d\d:\d\d$/);
    assert.deepStrictEqual(await adm.locator('[data-testid=mw-scope] option').evaluateAll(os => os.map(o => o.value)), ['signal', 'target']);
    assert.strictEqual(await adm.getAttribute('[data-testid=mw-admin]', 'href'), '#/admin/maintenance');
    await adm.context().close();
  } finally { await browser.close(); await app.close(); await pool.close(); await fake.close(); }
});
