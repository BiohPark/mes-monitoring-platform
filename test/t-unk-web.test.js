'use strict';
// T-UNK in the browser: the two kinds of alert are told apart in words wherever alerts are listed; an alert that became
// another one says so; what was known when it opened is in the panel; the handover counts both kinds.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

const MIN = 60e3;

test('T-UNK: the console tells an unknown from a Red — list, panel, the alert before it, handover, the page of the signal', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('unk_web'); let clock = Date.now() - 80 * MIN; const app = await startApp(pool, { now: () => new Date(clock) });
  const c = await client(app.base); const cats = await catIds(c); const fakes = []; const browser = await launch();
  const signal = async name => {
    const f = createFakeTarget(); const port = await f.listen(); fakes.push(f);
    const source_id = (await c.post('/api/v1/admin/sources', { source_type: 'http_check', name, interval_s: 60, timeout_ms: 1000, config_json: { url: `http://127.0.0.1:${port}/health`, values: { queue: 'body.queue' } } })).id;
    const target_id = (await c.post('/api/v1/admin/targets', { name: `t-${name}` })).id;
    const { id } = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id, metric: 'queue', unit: '건', source_id });
    await c.post('/api/v1/admin/policies', { signal_id: id, direction: 'high', amber_on: 70, red_on: 90, enter_n: 1 }); f.setMode('ok', 42);
    return { id, f };
  };
  const run = async n => { for (let i = 0; i < n; i++) { await app.engine.runCycle(); clock += MIN; } };
  try {
    const [lost, turned, red, back] = [await signal('lost'), await signal('turned'), await signal('red'), await signal('back')];
    await run(3); for (const s of [lost, turned, back]) s.f.setMode('auth'); red.f.setMode('ok', 96);
    await run(18); turned.f.setMode('ok', 95); back.f.setMode('ok', 42); await run(4);
    const rows = await c.get('/api/v1/alerts?status=active'); const of = s => rows.find(a => a.signal_id === s.id).id;
    const before = (await c.get(`/api/v1/alerts/${of(turned)}`)).previous.id;

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const go = async (hash, sel) => { await page.goto(`${app.base}/${hash}`); await page.waitForSelector(sel); return page.innerText(sel); };
    await go('#/alerts', 'tr[data-id]');
    const kinds = await page.locator('tr[data-id]').evaluateAll(trs => trs.map(tr => [tr.dataset.id, tr.cells[1].innerText]));
    assert.deepStrictEqual(kinds, [[of(red), '위험'], [of(turned), '위험'], [of(lost), '확인 불가']], 'what is Red comes first');

    assert.match(await go(`#/alerts?open=${of(lost)}`, '[data-testid=alert-opened]'), /부터 확인 불가 · 마지막으로 읽은 값 42 건 \(.*\)$/);
    assert.ok(await page.locator('text=확인 불가 알림: 이 신호를 정한 시간 넘게').count());
    assert.match(await go(`#/alerts?open=${of(turned)}`, '[data-testid=alert-previous]'), new RegExp(`^앞 알림 #${before} · 확인 불가 · 종료\\(위험으로 바뀜\\)$`));
    assert.match(await page.innerText('[data-testid=alert-opened]'), /^열릴 때 값 95 건 · /);
    await page.click('[data-testid=alert-previous] a'); await page.waitForSelector(`h2:has-text("#${before} · 확인 불가 · turned")`);

    assert.match(await go('#/alerts?tab=handover', '[data-testid=handover-open]'), /지금 열린 알림 3건 \(위험 2 · 확인 불가 1\)/);
    const closed = await page.innerText('[data-testid=handover-closed]');
    assert.match(closed, /확인 불가 · back .*종료\(다시 관측됨\)/); assert.match(closed, /확인 불가 · turned .*종료\(위험으로 바뀜\)/);
    assert.match(await go(`#/signals/${lost.id}`, '[data-testid=signal-alert]'), new RegExp(`#${of(lost)} · 확인 불가 · 미확인`));
  } finally { await browser.close(); await app.close(); for (const f of fakes) await f.close(); await pool.close(); }
});
