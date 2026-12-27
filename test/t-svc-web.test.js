'use strict';
// S1 on the screens: a service and the systems it runs on made through the forms, a signal's instance, what the list, a
// signal's page, the monthly report and a maintenance window say about a system that two services share.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('S1 web: services and their systems, instances, and signals of a system two services share', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('svcweb'); const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c); const A = '/api/v1/admin';
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const there = sel => page.locator(sel).first().waitFor({ state: 'attached', timeout: 10000 });
    const open = async tab => { await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/${tab}`); await seen(`[data-testid=admin-${tab}] table`); };
    const saveAs = async () => { await page.click('button:text-is("저장")'); await seen('.form .ok:text("저장했습니다")'); };
    const pick = async (id, v) => { await there(`#${id} option[value="${v}"]`); await page.selectOption(`#${id}`, String(v)); };

    // --- a service and its two systems, by form
    await open('service_groups');
    await page.fill('#fld-name', '포장'); await page.fill('#fld-contact', '생산IT 당직 1234'); await saveAs();
    const pack = (await c.get(`${A}/service_groups`))[0];
    assert.deepStrictEqual([pack.name, pack.contact], ['포장', '생산IT 당직 1234']);
    const web = await c.post(`${A}/targets`, { name: 'pack-web', contact: '설비 5678' }); const db = await c.post(`${A}/targets`, { name: 'shared-db' });
    const ship = await c.post(`${A}/service_groups`, { name: '출하' });
    await page.click('nav[aria-label="관리 항목"] a:text-is("업무 구성")'); await seen('[data-testid=admin-service_targets] table');
    await page.click('button:text-is("저장")'); await seen('[data-field="target_id"] .err');   // (both ends are needed)
    await pick('fld-service_group_id', pack.id); await pick('fld-target_id', web.id);
    assert.ok(!(await page.locator('#fld-target_id option').allInnerTexts()).some(x => /platform/.test(x)), 'the platform is not a system of a service');
    await page.selectOption('#fld-role', 'web'); await saveAs();
    await seen('[data-testid=admin-service_targets] tr:has(td:text-is("pack-web")) td:text-is("웹")');
    assert.match(await page.innerText('#form-title'), /고치기: 포장 – pack-web/, 'a link is called by its two ends');
    const link = (await c.get(`${A}/service_targets`))[0];
    assert.deepStrictEqual([link.service_group_id, link.target_id, link.role, link.enabled], [pack.id, web.id, 'web', true]);
    for (const g of [pack, ship]) await c.post(`${A}/service_targets`, { service_group_id: g.id, target_id: db.id, role: 'db' });
    await open('service_groups');
    await seen('[data-testid=admin-service_groups] tr:has(td:text-is("포장")) td:text-is("2개")');

    // --- a query source with a row for each drive; its signal names the row
    await open('sources');
    assert.strictEqual(await page.inputValue('#fld-interval_s'), '30', 'a page is asked every half minute');
    await page.selectOption('#fld-source_type', 'sql_scan'); await seen('[data-field="config_json.instance_column"]');
    assert.strictEqual(await page.inputValue('#fld-interval_s'), '60', 'a query less often');
    await page.fill('#fld-interval_s', '45'); await page.selectOption('#fld-source_type', 'http_check'); await seen('#fld-config_json-url');
    assert.strictEqual(await page.inputValue('#fld-interval_s'), '45', 'an interval somebody chose stays');
    page.once('dialog', d => d.accept()); await open('sources');
    const src = await c.post(`${A}/sources`, { source_type: 'sql_scan', name: 'drives', enabled: false, config_json: { server: 'db1', database: 'master', user_env: 'MMP_SRC_X_USER', password_env: 'MMP_SRC_X_PASSWORD', query: "SELECT 'C:' AS drive, 50.0 AS used", instance_column: 'drive', values: { used_pct: 'used' } } });
    await open('signals');
    await page.fill('#fld-name', '공용 DB 디스크 C'); await pick('fld-category_id', cats.os); await pick('fld-target_id', db.id); await pick('fld-source_id', src.id); await page.fill('#fld-metric', 'used_pct');
    await page.click('button:text-is("저장")'); await seen('[data-field="instance"] .err');   // (the query names its rows: which one is this?)
    await page.fill('#fld-instance', 'C:'); await saveAs();
    const disk = (await c.get(`${A}/signals`)).find(s => s.name === '공용 DB 디스크 C');
    assert.deepStrictEqual([disk.instance, disk.service_group_id, disk.required], ['C:', null, true]);
    await seen('[data-testid=admin-signals] tr:has(td:text-is("공용 DB 디스크 C")) td:text-is("C:")');
    // (switched on without its source, so that it is in the list: the source above has nowhere to go)
    const mk = o => c.post(`${A}/signals`, { category_id: cats.app, metric: 'm', ...o });
    const shared = await mk({ name: '공용 DB 접속', target_id: db.id }); const own = await mk({ name: '포장 배치', target_id: db.id, metric: 'job', service_group_id: pack.id });
    const front = await mk({ name: '포장 화면', target_id: web.id }); const alone = await mk({ name: '혼자', target_id: (await c.post(`${A}/targets`, { name: 'alone' })).id });
    await app.engine.runCycle({ force: true });

    // --- the list, by service: a shared system's signals under each service, one service's own under that one only
    const listed = async svc => { await page.goto('about:blank'); await page.goto(`${app.base}/#/signals?svc=${svc}`); await seen('[data-testid=signals-count]'); return (await page.locator('main table tbody tr').allInnerTexts()).map(x => ['공용 DB 접속', '포장 배치', '포장 화면', '혼자'].find(n => x.includes(n))).filter(Boolean).sort(); };   // (the platform's own signal is of no service either)
    assert.deepStrictEqual(await listed(pack.id), ['공용 DB 접속', '포장 배치', '포장 화면']);
    assert.deepStrictEqual((await page.locator('[data-testid=svc-filter] option').allInnerTexts()), ['전체', '출하', '포장', '업무 없음']);
    assert.deepStrictEqual(await listed(ship.id), ['공용 DB 접속']);
    assert.deepStrictEqual(await listed('none'), ['혼자']);
    await page.goto(`${app.base}/#/signals/${shared.id}`); await seen('[data-testid=signal-head]');
    assert.match(await page.innerText('[data-testid=signal-head]'), /시스템 shared-db · 업무 포장, 출하/);

    // --- maintenance of a service: what it holds, and what it leaves alone because another service has it too
    await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/maintenance`); await seen('[data-testid=admin-maintenance]');
    await page.fill('#fld-name', '포장 정기 점검'); await page.fill('#fld-reason', '정기'); await page.selectOption('#fld-scope', 'service_group'); await pick('fld-scope_id', pack.id);
    await page.fill('#fld-start_utc', '2030-01-01 22:00'); await page.fill('#fld-end_utc', '2030-01-01 23:00');
    let said = null; page.once('dialog', d => { said = d.message(); d.dismiss(); });
    await page.click('button:text-is("저장")');
    for (const end = Date.now() + 5000; said == null && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(said, '신호 2개의 알림이 이 점검 동안 멈춥니다. 다른 업무도 함께 쓰는 신호 1개는 멈추지 않습니다. 저장할까요?');
    const mw = await c.post(`${A}/maintenance`, { name: '포장 점검', reason: '정기', scope: 'service_group', scope_id: pack.id, kind: 'once', start_utc: new Date(Date.now() - 60e3).toISOString(), end_utc: new Date(Date.now() + 3600e3).toISOString() });
    await app.engine.runCycle({ force: true });
    const by = new Map((await c.get('/api/v1/signals')).map(s => [s.id, s]));
    assert.deepStrictEqual([shared, own, front, alone].map(s => by.get(s.id).hold_kind), [null, 'maintenance', 'maintenance', null], 'the engine holds what the form said');
    await page.goto('about:blank'); await page.goto(`${app.base}/#/maintenance`);
    await seen('main :text("적용 2개 · 다른 업무도 함께 쓰는 신호 1개는 멈추지 않음")');
    await page.goto(`${app.base}/#/signals/${own.id}`); await seen('[data-testid=signal-hold]');
    assert.ok(mw.id);

    // --- the monthly report: a shared signal is a line under each of its services, and once in the total
    await pool.request().query(`UPDATE setting SET value = '2026-12-05T00:00:00Z' WHERE [key] = 'finalized_before_utc'; UPDATE setting SET value = '36500' WHERE [key] = 'hourly_days';
      INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, target_fail_count, collector_fail_count, green_s, red_s, is_final) VALUES
        (${shared.id}, '2026-11-10T00:00:00', 1, 1, 0, 0, 1800, 1800, 1), (${own.id}, '2026-11-10T00:00:00', 1, 1, 0, 0, 3600, 0, 1), (${alone.id}, '2026-11-10T00:00:00', 1, 1, 0, 0, 3600, 0, 1)`);
    const r = await c.get('/api/v1/reports/monthly?month=2026-11');
    assert.deepStrictEqual(r.signals.find(x => x.signal_id === shared.id).services, [{ id: pack.id, name: '포장' }, { id: ship.id, name: '출하' }]);
    assert.deepStrictEqual(r.service_groups.map(g => [g.name, g.observed_s, g.seconds.red]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))), [[null, 3600, 0], ['출하', 3600, 1800], ['포장', 7200, 1800]]);
    assert.deepStrictEqual([r.total.observed_s, r.total.seconds.red], [10800, 1800], 'once in the total');
    await page.goto('about:blank'); await page.goto(`${app.base}/#/reports/monthly?month=2026-11`); await seen('[data-testid=report-table]');
    assert.deepStrictEqual((await page.locator('[data-testid=report-table] tr.svc').allInnerTexts()).map(x => x.trim()), ['출하', '포장', '업무 없음']);
    assert.strictEqual(await page.locator(`[data-testid=report-table] tr[data-id="${shared.id}"]`).count(), 2);
    assert.match(await page.innerText('[data-testid=report-notes]'), /합계에는 한 번만 셉니다/);

    // --- the trail names a link by its two ends, and leads to its form
    await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/audit?entity=service_target`); await seen('main :text("업무 구성 「포장 – pack-web」 만듦")');
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
