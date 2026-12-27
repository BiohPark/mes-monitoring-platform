'use strict';
// T-TIMER: go round every screen (overview, a service, a system, the board, signal list with a filter, signal detail, alerts, administration, a wall that
// really rotates between two boards) N times. Timers, in-flight fetches, DOM nodes and event listeners go back to the
// baseline, and the JS heap growth stays under a bound (after forced GC).
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sleep } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const N = 12;
const HEAP_LIMIT = 3 * 1024 * 1024;

test('T-TIMER: no timer, fetch, DOM node, listener or memory left behind by any screen', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async t => {
  ensureBuilt();
  const pool = await freshDb('timer');
  const app = await startApp(pool);
  const browser = await launch();
  // a server that takes a request and never answers: what asks it is on its way until somebody gives up
  const mute = net.createServer(s => { open.add(s); s.on('close', () => open.delete(s)); s.on('error', () => {}); s.resume(); }); const open = new Set();
  await new Promise(r => mute.listen(0, '127.0.0.1', r));
  t.diagnostic(`browser ${browser.version()}`);
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 't-timer' });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'timer-http', interval_s: 5, timeout_ms: 500, config_json: { url: 'http://127.0.0.1:9/x' } });
    await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'timer-mute', interval_s: 3600, timeout_ms: 120000, enabled: false, config_json: { url: `http://127.0.0.1:${mute.address().port}/x` } });
    const sig = await c.post('/api/v1/admin/signals', { name: 'timer-sig', category_id: cats.app, target_id: tg.id, metric: 'up', source_id: src.id });
    const svc = await c.post('/api/v1/admin/service_groups', { name: 'timer-svc' }); await c.post('/api/v1/admin/service_targets', { service_group_id: svc.id, target_id: tg.id, role: 'app' });
    await c.post('/api/v1/admin/boards', { uid: 't-b2', kind: 'board', title: 'B2', definition_json: { widgets: [{ id: 'p', kind: 'platform_status' }] } });
    await c.post('/api/v1/admin/boards', { uid: 't-rot', kind: 'rotation', title: 'Rot', definition_json: { boards: ['t1-summary', 't-b2'], interval_s: 5 } });
    app.engine.start();
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const cdp = await page.context().newCDPSession(page);
    const gc = async () => { await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage'); };
    const heap = async () => { await gc(); return (await cdp.send('Runtime.getHeapUsage')).usedSize; };
    const dom = async () => { await gc(); const d = await cdp.send('Memory.getDOMCounters'); return { nodes: d.nodes, listeners: d.jsEventListeners }; };
    const counts = () => page.evaluate(() => ({ timers: window.__mmp.timers.size, fetches: window.__mmp.fetches.size }));
    // the summary polls every 5 s: sample when no request is running (a leaked one never ends, so it still shows)
    const settled = async () => { let x; for (let i = 0; i < 40; i++) { x = await counts(); if (!x.fetches) break; await sleep(50); } return x; };
    // locator waits hold no element handle (page.waitForSelector returns one, which keeps its nodes alive)
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const visit = async (hash, ready) => { await page.evaluate(h => { location.hash = h; }, hash); await seen(ready); };
    const round = async () => {
      await visit('#/summary', '[data-testid=svc-list] > li'); await seen('[data-testid=sb-head]:has-text("MMP 정상")');
      await visit(`#/services/${svc.id}`, '[data-testid=sv-signals] li'); await visit(`#/systems/${tg.id}`, '[data-testid=sv-sources] li');
      await visit('#/board/t1-summary', '[data-testid=board-t1-summary] .tiles');
      await visit('#/signals?state=gray', '[data-testid=signals-count]');
      // each screen has its data (every request it started has answered) before the next one opens
      await visit(`#/signals/${sig.id}`, '[data-testid=signal-head]'); await seen('[data-testid=periods]'); await seen('[data-testid=daily], main p:text-is("일별 집계가 아직 없습니다(한 시간이 끝난 뒤 생깁니다).")');
      await visit('#/alerts', '[data-testid=alerts], [data-testid=alerts-none]');
      await visit('#/alerts?tab=history', '[data-testid=alerts-history], [data-testid=history-none]');
      await visit('#/alerts?tab=handover', '[data-testid=handover]');
      await visit('#/maintenance', '[data-testid=mw-active]');
      await visit('#/reports/monthly', '[data-testid=report], [data-testid=report-err]');
      await visit('#/wall/t-rot', '[data-testid=wall] .tiles');
      // the forms (U3a): an edit in progress arms the leave guard, a chosen signal starts a preview — both are left behind
      // mid-way (the address is changed directly, so nothing asks) and must leave no listener, request or timer
      await visit('#/admin/sources', '[data-testid=admin-sources] table');
      await page.click('button[aria-label="고치기: timer-http"]'); await page.fill('#fld-name', 'timer-http edited');
      await visit('#/admin/policies', '[data-testid=admin-policies] table');
      await page.locator(`#fld-signal_id option[value="${sig.id}"]`).waitFor({ state: 'attached', timeout: 10000 });
      await page.selectOption('#fld-signal_id', String(sig.id)); await seen('[data-testid=policy-preview]');
      await visit('#/admin/service_targets', '[data-testid=admin-service_targets] table');
      await visit('#/admin/audit', '[data-testid=audit-rows]');
      // diagnostics, left while a collection of up to two minutes is on its way
      await visit('#/admin/diagnostics', '[data-testid=diag-sources]');
      await page.click('[data-testid=diag-sources] tr:has-text("timer-mute") button');
      for (let i = 0; i < 100 && !open.size; i++) await sleep(20);
      assert.strictEqual(open.size, 1, 'the server is collecting');
      await visit('#/admin/users', '[data-testid=admin-users] table');
      for (let i = 0; i < 100 && open.size; i++) await sleep(20);
      assert.strictEqual(open.size, 0, 'nobody waits for it any more: the server has given it up too');
    };

    await page.goto(`${app.base}/#/admin/users`);
    await seen('[data-testid=admin-users] table');
    // the rotation really turns: the wall shows the second board within one interval (+ margin)
    await visit('#/wall/t-rot', '[data-testid=wall][data-board=t1-summary]');
    await seen('[data-testid=wall][data-board=t-b2] [data-testid=board-t-b2]', 9000);
    const wallTimers = (await counts()).timers;
    await visit('#/admin/users', '[data-testid=admin-users] table');
    for (let i = 0; i < 2; i++) await round();   // warm-up (code paths, caches)
    await sleep(500);
    const base = await settled(); const dom0 = await dom(); const heap0 = await heap();
    assert.ok(wallTimers > base.timers, `the wall adds its own timers while open (${wallTimers} > ${base.timers})`);

    for (let i = 0; i < N; i++) await round();
    await sleep(500);
    const after = await settled(); const dom1 = await dom(); const growth = (await heap()) - heap0;
    t.diagnostic(`rounds ${N} · timers ${base.timers}->${after.timers} (wall ${wallTimers}) · fetches ${base.fetches}->${after.fetches} · nodes ${dom0.nodes}->${dom1.nodes} · listeners ${dom0.listeners}->${dom1.listeners} · heap +${Math.round(growth / 1024)} KiB`);
    assert.strictEqual(after.timers, base.timers, 'timers back to baseline');
    assert.strictEqual(base.fetches, 0, 'nothing in flight at the baseline'); assert.strictEqual(after.fetches, 0, 'no fetch left in flight');
    assert.ok(dom1.listeners <= dom0.listeners, `event listeners back to baseline (${dom0.listeners} -> ${dom1.listeners})`);
    assert.ok(dom1.nodes <= dom0.nodes + 10, `DOM nodes back to baseline (${dom0.nodes} -> ${dom1.nodes})`);
    assert.ok(growth < HEAP_LIMIT, `heap growth ${Math.round(growth / 1024)} KiB < ${HEAP_LIMIT / 1024} KiB`);
  } finally { await browser.close(); await app.close(); await pool.close(); for (const s of open) s.destroy(); mute.close(); }
});
