'use strict';
// U3b in a real browser: the audit trail as a screen (filters in the address, one sentence per change, the fields
// that differ, more pages, export), the way in from an edit form, a board back to an earlier version and to its
// preset, and the changes of a signal's rule on its chart. Plus the comparison itself (unit).
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sql } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('Changes (unit): what differs, one level into JSON fields, without the fields the server keeps', async () => {
  const { diff, nameOf, isVersion, clip, text, parse } = await import('../src/web/changes.mjs');
  assert.deepStrictEqual(diff({ id: 1, name: 'a', red_on: 90, version: 1, updated_utc: 'x', updated_by: 'p' }, { id: 1, name: 'a', red_on: 85, version: 2, updated_utc: 'y', updated_by: 'q' }), [{ path: 'red_on', before: 90, after: 85 }]);
  assert.deepStrictEqual(diff({ config_json: { url: 'a', headers: { x: 1 }, list: [1] }, enabled: true }, { config_json: { url: 'b', headers: { x: 2 }, list: [1], more: 1 }, enabled: true }),
    [{ path: 'config_json.url', before: 'a', after: 'b' }, { path: 'config_json.headers', before: { x: 1 }, after: { x: 2 } }, { path: 'config_json.more', before: null, after: 1 }]);
  // a row with its JSON column as text compares like the others; text that is not JSON stays one value
  assert.deepStrictEqual(diff({ config_json: '{"url":"a"}' }, { config_json: { url: 'b' } }), [{ path: 'config_json.url', before: 'a', after: 'b' }]);
  assert.deepStrictEqual(diff({ config_json: 'broken{' }, { config_json: { url: 'b' } }), [{ path: 'config_json', before: 'broken{', after: { url: 'b' } }]);
  assert.deepStrictEqual(diff(null, { name: 'n', kind: null, reverted_to: '5', origin: 'user' }), [{ path: 'name', before: null, after: 'n' }]);
  assert.deepStrictEqual([diff('(unreadable)', '(unreadable)'), diff({ a: [1, 2] }, { a: [1, 2] }), diff({ a: { x: 1 } }, { a: null })], [[], [], [{ path: 'a.x', before: 1, after: null }]]);
  assert.deepStrictEqual([nameOf({ entity_id: '7' }, { name: 'old' }, { name: 'new' }), nameOf({ entity_id: '7' }, { title: 'T' }, null), nameOf({ entity_id: '7' }, null, { value: 1 }), nameOf({ entity_id: null }, null, null)], ['new', 'T', '7', '']);
  assert.deepStrictEqual([isVersion({ title: 't', kind: 'board', definition_json: {} }), isVersion({ title: 't', kind: 'board' }), isVersion({ title: 't', kind: 'x', definition_json: {} }), isVersion(null)], [true, false, false, false]);
  assert.deepStrictEqual([clip('x'.repeat(130)).length, clip('short'), text({ a: 1 }), text(null), parse('{"a":1}'), parse('nope'), parse(null)], [120, 'short', '{"a":1}', null, { a: 1 }, null, null]);
});

test('U3b: the audit screen — address filters, sentences, the fields that differ, more, export; the link from a form; board versions; chart changes', { skip: skipNoDb || skipNoBrowser, timeout: 300e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u3b');
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'line-1' });
    const sig = await c.post('/api/v1/admin/signals', { name: 'cpu', category_id: cats.app, target_id: tg.id, metric: 'cpu_pct', unit: '%' });
    const pol = await c.post('/api/v1/admin/policies', { signal_id: sig.id, direction: 'high', amber_on: 80, red_on: 90 });
    await c.put(`/api/v1/admin/policies/${pol.id}`, { red_on: 85 });
    await c.put(`/api/v1/admin/policies/${pol.id}`, { amber_on: 70, red_on: 88, enter_n: 5 });
    const src = await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'web', interval_s: 60, timeout_ms: 5000, config_json: { url: 'http://127.0.0.1:9/a' } });
    await c.put(`/api/v1/admin/sources/${src.id}`, { config_json: { url: 'http://127.0.0.1:9/b' } });
    for (let i = 0; i < 55; i++) await c.put(`/api/v1/admin/targets/${tg.id}`, { kind: `k${i}` });
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
    const open = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };
    const lines = () => page.locator('[data-testid=audit-rows] > li').allInnerTexts();
    let answer = true; page.on('dialog', d => (answer ? d.accept() : d.dismiss()));

    // --- an address with filters: the rule's history, newest first, as sentences
    await open(`#/admin/audit?entity=rag_policy&entity_id=${pol.id}`);
    await seen('[data-testid=audit-rows] > li >> nth=2');
    let rows = await lines();
    assert.strictEqual(rows.length, 3);
    assert.match(rows[0], /admin · 임계 정책 「cpu」 #\d+ 고침 · 보이는 변경 3칸/);
    assert.match(rows[1], /임계 정책 「cpu」 #\d+ 고침 · 위험 기준\S* 90 → 85/);
    assert.match(rows[2], /임계 정책 「cpu」 #\d+ 만듦/);
    assert.strictEqual(await page.inputValue('.filters select >> nth=0'), 'rag_policy');
    assert.strictEqual(await page.inputValue('.filters input >> nth=0'), String(pol.id));
    // opened: the fields that differ, by the names the form gives them — not the version counter, not who and when
    await page.click('[data-testid=audit-rows] > li >> nth=0 >> summary'); await seen('[data-testid=audit-rows] > li >> nth=0 >> table.diff');
    const cells = await page.locator('[data-testid=audit-rows] > li >> nth=0 >> table.diff tbody tr').allInnerTexts();
    assert.strictEqual(cells.length, 3);
    assert.ok(cells.some(x => /85\s+88/.test(x)) && cells.some(x => /80\s+70/.test(x)) && cells.some(x => /3\s+5/.test(x)), cells.join(' | '));
    assert.ok(!cells.some(x => /version|updated/.test(x)));
    // a JSON field one level down, under its form label
    await open(`#/admin/audit?entity=source&entity_id=${src.id}&action=update`);
    await seen('[data-testid=audit-rows] > li');
    assert.match((await lines())[0], /수집 원천 「web」 고침 · .*http:\/\/127\.0\.0\.1:9\/a → http:\/\/127\.0\.0\.1:9\/b/);

    // --- the form: typed filters go to the address; a bad time is said; clear
    await page.selectOption('.filters select >> nth=0', 'target');
    await page.fill('.filters input >> nth=0', String(tg.id));
    await page.selectOption('.filters select >> nth=1', '');
    assert.strictEqual(await page.isDisabled('[data-testid=audit-export]'), true, 'no export while the form differs from the address');
    await page.fill('.filters input >> nth=2', 'yesterday');
    await page.click('.filters button[type=submit]');
    await seen('.filters .err');
    await page.fill('.filters input >> nth=2', '');
    await page.click('.filters button[type=submit]');
    await seen('[data-testid=audit-more]');
    assert.strictEqual(await hash(), `#/admin/audit?entity=target&entity_id=${tg.id}`);
    assert.strictEqual((await lines()).length, 50);
    await page.click('[data-testid=audit-more]');
    await page.locator('[data-testid=audit-rows] > li >> nth=55').waitFor();
    rows = await lines();
    assert.strictEqual(rows.length, 56, '55 updates and the creation');
    assert.strictEqual(await page.locator('[data-testid=audit-more]').count(), 0);
    assert.match(rows[55], /시스템 「line-1」 만듦/);
    const ids = await page.locator('[data-testid=audit-rows] > li').evaluateAll(els => els.map(e => e.dataset.id));
    assert.strictEqual(new Set(ids).size, 56, 'no row twice');

    // --- export: the address's filters, as a file; the copy without values
    const csv = async () => { const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid=audit-export]')]); const s = await dl.createReadStream(); const parts = []; for await (const b of s) parts.push(b); return { name: dl.suggestedFilename(), text: Buffer.concat(parts).toString('utf8') }; };
    const full = await csv();
    assert.strictEqual(full.name, 'audit.csv');
    assert.strictEqual(full.text.trimEnd().split('\r\n').length, 57);
    assert.match(full.text, /k54/);
    await seen('[data-testid=audit-exported]:text("56줄")');
    await page.check('.audit .check input');
    const red = await csv();
    assert.deepStrictEqual([red.name, red.text.trimEnd().split('\r\n').length, /k54|line-1|admin/.test(red.text)], ['audit-redacted.csv', 57, false]);
    assert.strictEqual((await pool.request().query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export'")).recordset[0].n, 2);
    await page.click('.filters a:text-is("필터 지우기")');
    await seen('[data-testid=audit-rows] > li');
    assert.strictEqual(await hash(), '#/admin/audit');
    assert.match((await lines())[0], /변경 이력 「\S*」 내보내기|내보내기/);

    // --- the way in from an edit form
    await open('#/admin/signals');
    await seen('[data-testid=admin-signals] table');
    await page.click('[data-testid=admin-signals] button[aria-label="고치기: cpu"]');
    await page.click('[data-testid=history-link]');
    await seen('[data-testid=audit-rows] > li');
    assert.strictEqual(await hash(), `#/admin/audit?entity=signal&entity_id=${sig.id}`);
    assert.match((await lines())[0], /신호 「cpu」 만듦/);

    // --- a board: two edits; back to the first edit from its row in the trail; then to the preset from the form
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'First edit' });
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Second edit' });
    await open('#/admin/audit?entity=board&entity_id=t1-summary');
    await seen('[data-testid=audit-rows] > li >> nth=2');
    assert.match((await lines())[0], /보드 「Second edit」 고침 · 제목 First edit → Second edit/);
    await seen('[data-testid=audit-rows] > li >> nth=1 >> button');   // (the buttons are there: the board list has arrived)
    assert.strictEqual(await page.locator('[data-testid=audit-rows] > li >> nth=0 >> button').count(), 0, 'the version the board has now is not offered');
    answer = false;
    await page.click('[data-testid=audit-rows] > li >> nth=1 >> button:text("이 판(2)으로 되돌리기")');
    assert.strictEqual((await c.get('/api/v1/admin/boards')).find(b => b.uid === 't1-summary').version, 3, 'not without a yes');
    answer = true;
    await page.click('[data-testid=audit-rows] > li >> nth=1 >> button:text("이 판(2)으로 되돌리기")');
    await seen('.audit .ok:text("되돌렸습니다 (판 4)")');
    await seen('[data-testid=audit-rows] > li >> nth=3');
    assert.match((await lines())[0], /보드 「First edit」 되돌림 · 제목 Second edit → First edit/);
    let b = (await c.get('/api/v1/admin/boards')).find(x => x.uid === 't1-summary');
    assert.deepStrictEqual([b.version, b.title, b.origin], [4, 'First edit', 'user']);
    // somebody saves meanwhile: the click is decided on a version that is no longer the board's
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Meanwhile' });
    await page.click('[data-testid=audit-rows] > li >> nth=3 >> button');
    await seen('.audit .err:text("그사이 다른 사람이")');
    assert.strictEqual((await c.get('/api/v1/admin/boards')).find(x => x.uid === 't1-summary').title, 'Meanwhile');
    // the form: back to the preset — not with unsaved work, and only for a board that has one
    await open('#/admin/boards');
    await seen('[data-testid=admin-boards] table');
    await page.click('[data-testid=admin-boards] button[aria-label="고치기: t1-summary"]');
    await seen('[data-testid=to-preset]');
    await page.click('details.adv > summary');
    await page.fill('textarea.json', JSON.stringify({ uid: 't1-summary', kind: 'board', title: 'Typing', definition_json: { widgets: [{ id: 'r', kind: 'red_list' }] }, enabled: true }));
    await page.click('[data-testid=to-preset]');
    await seen('.form-errors:has-text("저장하지 않은 내용")');
    await page.click('button:text-is("JSON 고친 것 되돌리기")');
    await page.click('[data-testid=to-preset]');
    await seen('.form .ok:text("되돌렸습니다 (판 6)")');
    b = (await c.get('/api/v1/admin/boards')).find(x => x.uid === 't1-summary');
    assert.deepStrictEqual([b.version, b.title, b.origin], [6, 'Summary', 'preset']);
    assert.strictEqual(await page.locator('[data-testid=to-preset]').count(), 0, 'it is the preset now');
    assert.match(await page.inputValue('textarea.json'), /"title": "Summary"/);
    // a conflict in the form: someone saved since the form read the board
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Meanwhile 2' });
    await open('#/admin/boards');
    await page.click('[data-testid=admin-boards] button[aria-label="고치기: t1-summary"]');
    await seen('[data-testid=to-preset]');
    await c.put('/api/v1/admin/boards/t1-summary', { title: 'Meanwhile 3' });
    await page.click('[data-testid=to-preset]');
    await seen('.form-errors .err:text("그사이 다른 사람이")');
    assert.strictEqual((await c.get('/api/v1/admin/boards')).find(x => x.uid === 't1-summary').title, 'Meanwhile 3');

    // --- the signal's page: the rule's changes inside the range, as marks and as a list; the administrator's line leads to the trail
    await open(`#/signals/${sig.id}`);
    await seen('[data-testid=chart-changes]');
    const list = await page.locator('[data-testid=chart-changes] li').allInnerTexts();
    assert.strictEqual(list.length, 4);
    assert.match(list[0], /판정 설정 · .*70.*88.*5.* · admin · 기록 보기/);
    assert.match(list[1], /판정 설정 · 위험 기준\S* 90 → 85 · admin/);
    assert.match(list[3], /신호 · 만듦/);
    assert.ok(Number(await page.getAttribute('[data-testid=chart-change]', 'data-n')) >= 1);
    assert.strictEqual(await page.locator('[data-testid=chart-rule-saved]').count(), 0);
    await page.click('[data-testid=chart-changes] li >> nth=1 >> a');
    await seen('[data-testid=audit-rows] > li');
    assert.match((await lines())[0], /임계 정책 「cpu」 #\d+ 고침 · 위험 기준\S* 90 → 85/);
    // a viewer: when and which fields — no values, nobody's name, no way into the trail
    await c.post('/api/v1/admin/users', { login: 'view1', role: 'viewer', password: 'viewer-password-1' });
    const vp = await loggedInPage(browser, app.base, 'view1', 'viewer-password-1');
    await vp.goto(`${app.base}/#/signals/${sig.id}`);
    await vp.locator('[data-testid=chart-changes] li').first().waitFor();
    const vlist = await vp.locator('[data-testid=chart-changes] li').allInnerTexts();
    assert.match(vlist[1], /판정 설정 · 위험 기준\S* 바뀜$/);
    assert.ok(!/admin|85|기록 보기/.test(vlist.join(' ')));
    assert.strictEqual(await vp.locator('[data-testid=chart-changes] a').count(), 0);
    await vp.goto(`${app.base}/#/admin/audit`);
    await vp.locator('text=이 화면을 볼 권한이 없습니다').waitFor();
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
