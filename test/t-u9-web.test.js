'use strict';
// U9 in a real browser: a board and a rotation made and changed without JSON; what the form does not know survives;
// the kind there and back; half-typed numbers; an error at the row it is about; odd JSON; the wall link; 390 px.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('U9: boards without JSON', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u9web'); const app = await startApp(pool); const browser = await launch();
  try {
    const c = await client(app.base);
    const stored = async uid => (await c.get('/api/v1/admin/boards')).find(b => b.uid === uid);
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const crashed = []; page.on('pageerror', e => crashed.push(e.message));
    const asked = []; page.on('dialog', d => { asked.push(d.message()); d.accept(); });
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const open = async () => { await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/boards`); await seen('[data-testid=admin-boards] table'); };
    const edit = async uid => { await page.click(`button[aria-label="고치기: ${uid}"]`); await seen(`h2:text("고치기: ${uid}")`); };
    const at = p => page.locator(`[data-path="definition_json.${p}"]`);
    const act = (i, a) => page.locator('.board-rows .row').nth(i).locator(`[data-act=${a}]`);
    const add = () => page.click('.board-rows > [data-act=add]');
    const save = async () => { await page.click('.form button.primary'); };
    const saved = async () => { await save(); await seen('.form .ok:text("저장")'); };
    const focused = () => page.evaluate(() => { const a = document.activeElement; const r = a.closest('.row[data-row]'); return `${r ? [...r.parentNode.querySelectorAll('.row')].indexOf(r) : ''}:${a.dataset.act || a.dataset.path || a.id}`; });
    const json = async () => JSON.parse(await page.inputValue('textarea.json'));

    // --- a new board: three widgets, one moved, one taken out; the focus stays where the work is
    await open();
    assert.strictEqual(await page.locator('details.adv').evaluate(e => e.open), false, 'JSON is not in the way');
    await page.fill('#fld-uid', 'hall-1'); await page.fill('#fld-title', '1호 홀');
    await save(); await seen('#fld-definition_json-widgets-err');
    assert.strictEqual(await focused(), ':add', 'a board without widgets is not saved');
    await add(); assert.strictEqual(await focused(), '0:definition_json.widgets.0.kind');
    await at('widgets.0.kind').selectOption('category_tiles');
    await add(); await at('widgets.1.title').fill('급한 것'); await at('widgets.1.w').selectOption('8'); await at('widgets.1.options.max').fill('5');
    await add(); await at('widgets.2.kind').selectOption('red_list'); await at('widgets.2.w').selectOption('4');
    assert.strictEqual(await act(0, 'up').isDisabled(), true); assert.strictEqual(await act(2, 'down').isDisabled(), true);
    assert.strictEqual(await act(1, 'up').getAttribute('aria-label'), '위로: 급한 것(2번째)');
    await act(2, 'up').click(); assert.strictEqual(await focused(), '1:up');
    await act(1, 'up').click(); assert.strictEqual(await focused(), '0:down', 'at the end: the other button');
    await act(1, 'drop').click(); assert.strictEqual(await focused(), '1:definition_json.widgets.1.kind', 'the next row');
    assert.deepStrictEqual(await page.locator('[data-testid=board-sketch] > span').evaluateAll(x => x.map(e => [e.textContent, e.style.gridColumn.replace(/ \/.*/, '')])), [['위험 목록', 'span 4'], ['급한 것', 'span 8']]);
    assert.strictEqual(await page.locator('[data-testid=wall-link]').count(), 0, 'nothing saved yet');
    await saved();
    let b = await stored('hall-1');
    assert.deepStrictEqual([b.kind, b.title, b.definition_json], ['board', '1호 홀', { widgets: [{ id: 'problem_list-3', kind: 'red_list', w: 4 }, { id: 'problem_list-2', kind: 'problem_list', title: '급한 것', w: 8, options: { max: 5 } }] }]);
    const link = page.locator('[data-testid=wall-link]');
    assert.deepStrictEqual([await link.getAttribute('href'), await link.getAttribute('target'), await link.getAttribute('rel')], ['#/wall/hall-1', '_blank', 'noopener noreferrer']);

    // --- what the form does not know stays, also when widgets themselves are changed and moved
    const odd = { columns: 12, note: { a: [1] }, widgets: [{ id: 'a', kind: 'red_list', w: 7, extra: 1, options: { x: 1 } }, { id: 'a', kind: 'problem_list', options: { max: 20, y: 2 } }, { kind: 'signal_table' }] };
    await c.post('/api/v1/admin/boards', { uid: 'odd', kind: 'board', title: 'o', definition_json: odd });
    await c.post('/api/v1/admin/boards', { uid: 'gone', kind: 'board', title: '꺼진 보드', enabled: false, definition_json: { widgets: [{ kind: 'red_list' }] } });
    await open(); await edit('odd');
    assert.strictEqual(await at('widgets.0.w').locator('option:checked').innerText(), '7/12', 'a width of its own can be kept');
    await at('widgets.1.options.max').fill(''); await at('widgets.2.title').fill('전체'); await act(2, 'up').click();
    await saved();
    assert.deepStrictEqual((await stored('odd')).definition_json, { columns: 12, note: { a: [1] }, widgets: [odd.widgets[0], { kind: 'signal_table', title: '전체' }, { id: 'a', kind: 'problem_list', options: { y: 2 } }] });

    // --- the kind there and back: nothing lost, not even a change; the select keeps the focus; not unsaved when it is as it was
    await page.focus('#fld-kind'); await page.selectOption('#fld-kind', 'rotation');
    assert.strictEqual(await focused(), ':fld-kind'); await seen('[data-testid=kind-note]');
    assert.strictEqual(await page.inputValue('#fld-definition_json-interval_s'), '30');
    await page.selectOption('#fld-kind', 'board');
    assert.strictEqual(await page.locator('[data-testid=kind-note]').count(), 0);
    await page.click('button:text-is("새로")'); assert.deepStrictEqual(asked, [], 'back as it was: nothing to ask');
    await edit('odd'); await at('widgets.0.title').fill('고친 제목');
    await page.selectOption('#fld-kind', 'rotation'); await add();
    const opts = await at('boards.0').locator('option').allInnerTexts();
    assert.ok(!opts.some(x => /\((odd|wall-rotate)\)/.test(x)), `not itself, no rotation: ${opts}`); assert.ok(opts.includes('꺼진 보드 (gone) — 꺼짐'), String(opts));
    // half a number after a whole one is not wiped, and not a number; finished, it is one
    await page.focus('#fld-definition_json-interval_s'); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('1e');
    assert.strictEqual(await page.locator('#fld-definition_json-interval_s').evaluate(e => e.validity.badInput), true);
    await page.keyboard.type('2'); assert.strictEqual((await json()).definition_json.interval_s, 100); assert.strictEqual(await page.evaluate(() => document.activeElement.value), '1e2', 'as it was typed');
    // half a number belongs to the field: gone with it
    await page.focus('#fld-definition_json-interval_s'); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('1e');
    await save(); await seen('#fld-definition_json-interval_s-err:text("숫자가 아닙니다")');
    await page.selectOption('#fld-kind', 'board');
    assert.strictEqual(await at('widgets.0.title').inputValue(), '고친 제목');
    await saved(); assert.strictEqual((await stored('odd')).definition_json.widgets[0].title, '고친 제목');
    assert.deepStrictEqual((await stored('odd')).definition_json.note, { a: [1] });
    // after a save the other kind starts empty again
    await page.selectOption('#fld-kind', 'rotation'); assert.strictEqual(await page.locator('.board-rows .row').count(), 0); await page.selectOption('#fld-kind', 'board');

    // --- a number the row cannot have: said for its row, the focus on it, also when the server says it
    await at('widgets.2.options.max').fill('99'); await save();
    await seen('#fld-definition_json-widgets-err:text("3번째 위젯: 최대 줄 수는 1~50")'); assert.strictEqual(await focused(), '2:definition_json.widgets.2.options.max');
    await at('widgets.2.options.max').fill(''); await page.keyboard.type('1e'); await act(2, 'up').click();   // half a number moves with its row
    await save(); await seen('#fld-definition_json-widgets-err:text("2번째 위젯")'); assert.strictEqual(await focused(), '1:definition_json.widgets.1.options.max');
    await act(1, 'down').click(); await at('widgets.2.options.max').fill('7'); await saved();
    assert.strictEqual((await stored('odd')).definition_json.widgets[2].options.max, 7);
    const adv = () => page.locator('details.adv').evaluate(e => { e.open = true; });
    const apply = async o => { await adv(); await page.fill('textarea.json', JSON.stringify(o)); await page.click('button:text-is("JSON 적용")'); };
    await apply({ definition_json: { widgets: [{ kind: 'red_list' }, { kind: 'red_list', w: 13 }] } });
    assert.strictEqual(await page.inputValue('#fld-title'), 'o', 'a key the JSON leaves out stays'); assert.strictEqual(await page.locator('.board-rows .row').count(), 2);
    await save(); await seen('#fld-definition_json-widgets-err:text("definition.widgets.1.w")'); assert.strictEqual(await focused(), '1:definition_json.widgets.1.w');
    // the input says so itself; an error that counts rows goes when the rows are others
    const err = 'fld-definition_json-widgets-err'; const says = l => l.evaluate(e => [e.getAttribute('aria-invalid'), e.getAttribute('aria-describedby')]);
    assert.deepStrictEqual(await says(at('widgets.1.w')), ['true', err]); assert.deepStrictEqual(await says(at('widgets.0.w')), [null, null]);
    assert.deepStrictEqual(await says(at('widgets.1')), [null, null], 'not said a second time by the row');
    await act(1, 'up').click(); assert.strictEqual(await page.locator(`#${err}`).count(), 0);
    await at('widgets.0.kind').selectOption('problem_list'); await at('widgets.0.options.max').focus(); await page.keyboard.type('-'); await seen(`#${err}`);
    assert.deepStrictEqual([await says(at('widgets.0.options.max')), await says(at('widgets.1.w'))], [['true', err], [null, null]], 'the error of before does not come back with this one');
    await page.keyboard.press('Backspace');
    // a setting without an input: its row
    await apply({ definition_json: { widgets: [{ kind: 'red_list' }, null] } }); await save(); await seen(`#${err}`);
    assert.strictEqual(await focused(), '1:drop'); assert.deepStrictEqual(await says(at('widgets.1')), [null, err]); assert.deepStrictEqual(await says(at('widgets.0')), [null, null]);
    await apply({ definition_json: { widgets: [{ kind: 'red_list' }, { kind: 'red_list', id: 5 }] } }); await save(); await seen(`#${err}`);
    assert.strictEqual(await focused(), '1:definition_json.widgets.1.kind'); assert.deepStrictEqual(await says(at('widgets.1')), [null, err]);

    // --- changed while the server was saying no: the answer is not about the rows as they are now
    await apply({ definition_json: { widgets: [{ kind: 'red_list' }, { kind: 'red_list', w: 13 }] } });
    const hold = async (url, method) => { let go; const gate = new Promise(r => { go = r; }); let came; const sent = new Promise(r => { came = r; });
      await page.route(url, async r => { if (r.request().method() === method) { came(); await gate; } await r.continue(); }); return { sent, go: async () => { go(); } }; };
    let held = await hold('**/api/v1/admin/boards/odd', 'PUT');
    await save(); await held.sent; await act(1, 'up').click(); await held.go(); await seen('.form-errors li:text("definition.widgets.1.w")'); await page.unroute('**/api/v1/admin/boards/odd');
    assert.match(await page.locator('.form-errors li').first().innerText(), /그때 보낸 내용/); assert.strictEqual(await page.locator(`#${err}`).count(), 0);

    // --- a board's uid is not the JSON's to change; nor while it is being made
    await apply({ uid: 'other', title: 'x' }); assert.deepStrictEqual([await page.inputValue('#fld-uid'), (await json()).title], ['odd', 'x']);
    await page.click('button:text-is("새로")'); await apply({ uid: 'made-1', title: '만드는 중', definition_json: { widgets: [{ kind: 'red_list' }] } });
    assert.deepStrictEqual([await page.inputValue('#fld-kind'), await page.locator('.board-rows').count()], ['', 0], 'no kind: not shown as one');
    await page.selectOption('#fld-kind', 'board'); assert.strictEqual(await page.locator('.board-rows .row').count(), 1, 'what the JSON had is there');
    const good = await json(); await apply({ uid: { toString: 1 }, title: 'x', kind: 'rotation', definition_json: { boards: [] } }); await add(); assert.strictEqual(await page.locator('.board-rows .row').count(), 1);
    await page.fill('#fld-uid', 'made-0'); assert.strictEqual((await json()).uid, 'made-0'); await apply(good);
    held = await hold('**/api/v1/admin/boards', 'POST'); await save(); await held.sent;
    assert.strictEqual(await page.locator('#fld-uid').evaluate(e => e.readOnly), true); await apply({ ...(await json()), uid: 'made-2', title: '더 고침' });
    await held.go(); await seen('h2:text("고치기: made-1")'); await page.unroute('**/api/v1/admin/boards');
    assert.deepStrictEqual([await page.inputValue('#fld-uid'), await page.inputValue('#fld-title')], ['made-1', '더 고침']);
    await saved(); assert.deepStrictEqual([(await stored('made-1')).title, await stored('made-2')], ['더 고침', undefined]);

    // --- nothing, then "-": not nothing; "1e", then nothing: nothing
    await edit('odd'); await at('widgets.2.options.max').fill(''); await saved();
    await at('widgets.2.options.max').focus(); await page.keyboard.type('-'); await seen(`#${err}`); await save(); assert.strictEqual(await focused(), '2:definition_json.widgets.2.options.max');
    // JSON that is none, over it: the focus is on what is said
    await adv(); await page.fill('textarea.json', '{'); await save(); await seen('.form-errors li'); assert.strictEqual(await page.evaluate(() => document.activeElement.className), 'form-errors');
    await page.click('[data-testid=json-pending] button');
    await at('widgets.2.options.max').focus(); await page.keyboard.press('Backspace'); await page.locator(`#${err}`).waitFor({ state: 'detached', timeout: 5000 });
    await page.keyboard.type('1e'); await seen(`#${err}`); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.press('Backspace');
    await page.locator(`#${err}`).waitFor({ state: 'detached', timeout: 5000 }); await saved();
    assert.strictEqual((await stored('odd')).definition_json.widgets[2].options.max, undefined);
    // said once, not twice, when a number that is out of range is also half typed
    await at('widgets.2.options.max').fill('99'); await page.keyboard.press('End'); await page.keyboard.type('e'); await save(); await seen(`#${err}`);
    assert.strictEqual((await page.locator(`#${err}`).innerText()).split('\n').length, 1); await at('widgets.2.options.max').fill('7'); await saved();

    // --- a source's method takes the body away, not the number being typed next to it (a source saved when POST was allowed)
    await c.post('/api/v1/admin/sources', { source_type: 'http_check', name: 'post-src', interval_s: 60, timeout_ms: 5000, config_json: { url: 'http://127.0.0.1:9/' } });
    await pool.request().query(`UPDATE source SET config_json = N'{"url":"http://127.0.0.1:9/","method":"POST","body":"x"}' WHERE name = N'post-src'`);
    await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/sources`); await seen('[data-testid=admin-sources] table'); await edit('post-src');
    await page.locator('details.adv').evaluate(e => { e.open = true; });
    await page.focus('#fld-timeout_ms'); await page.keyboard.press('End'); await page.keyboard.type('e'); await seen('#fld-timeout_ms-err');
    await page.focus('#fld-config_json-method'); await page.selectOption('#fld-config_json-method', 'HEAD');
    assert.strictEqual(await focused(), ':fld-config_json-method'); assert.strictEqual(await page.locator('#fld-timeout_ms').evaluate(e => e.validity.badInput), true); assert.strictEqual(await page.locator('#fld-timeout_ms-err').count(), 1);
    assert.strictEqual((await json()).config_json.body, undefined);
    // a test collection refused late: what the save said meanwhile stays, at its field
    await page.fill('#fld-timeout_ms', '5000'); await page.fill('#fld-config_json-url', 'ftp://127.0.0.1/');
    held = await hold('**/api/v1/admin/sources/test', 'POST'); await page.click('button:text-is("지금 한 번 수집")'); await held.sent;
    await page.fill('#fld-name', ''); await save(); await seen('#fld-name-err'); await held.go();
    await seen('.form-errors li:text("그때 보낸 내용")'); await page.unroute('**/api/v1/admin/sources/test');
    assert.strictEqual(await page.locator('#fld-name-err').count(), 1); assert.strictEqual(await focused(), ':fld-name'); assert.ok(await page.locator('.form-errors li').count() > 1);
    // the same when nothing was changed in between: the name was empty before
    held = await hold('**/api/v1/admin/sources/test', 'POST'); await page.click('button:text-is("지금 한 번 수집")'); await held.sent;
    await page.locator('.form-errors li').first().waitFor(); await save(); await page.locator('.form-errors li').first().waitFor({ state: 'detached' }); await held.go();
    await seen('.form-errors li'); await page.unroute('**/api/v1/admin/sources/test');
    assert.strictEqual(await page.locator('#fld-name-err').count(), 1); assert.strictEqual(await focused(), ':fld-name'); assert.strictEqual(await page.locator('.form-errors li:text("그때 보낸 내용")').count(), 0);
    // more than a number can be is not "empty"
    await page.focus('#fld-timeout_ms'); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('1e999'); await seen('#fld-timeout_ms-err:text("숫자가 아닙니다")');
    asked.length = 0; await page.goto('about:blank'); await open(); await edit('odd');

    // --- any JSON: the form stands, and says what it cannot read
    for (const def of [null, 'x', { widgets: null }, { widgets: 'x' }, { widgets: [null, 3, { kind: 'later_kind', w: 'wide', title: 5, options: 'x' }, { kind: { a: 1 } }, { kind: 'problem_list', options: { max: {} } }] },
      { widgets: [{ kind: { toString: 1 }, w: { toString: 1, valueOf: 1 }, id: { toString: 1 }, title: { toString: 1 } }] }]) {
      await apply({ definition_json: def }); await seen('#fld-title'); assert.strictEqual(await page.locator('.board-rows').count(), 1);
    }
    await add(); assert.strictEqual(await at('widgets.0.kind').inputValue(), '{"toString":1}'); await at('widgets.0.kind').selectOption('red_list');
    await apply({ definition_json: { widgets: [null, 3, { kind: 'later_kind', w: 'wide' }] } });
    assert.strictEqual(await page.locator('.board-rows .row:has-text("읽을 수 없는 줄")').count(), 2);
    assert.strictEqual(await at('widgets.2.kind').inputValue(), 'later_kind'); assert.strictEqual(await at('widgets.2.w').inputValue(), 'wide');
    await apply({ title: { toString: 1 }, kind: { toString: 1 } }); await page.selectOption('#fld-kind', 'rotation'); await seen('.board-rows');
    await apply({ kind: 'odd-kind' }); assert.strictEqual(await page.inputValue('#fld-kind'), 'odd-kind');
    await apply({ kind: 'rotation', definition_json: { boards: 5 } }); assert.strictEqual(await page.locator('.board-rows .row').count(), 0);
    await apply({ kind: 'rotation', definition_json: { boards: [{ toString: 1 }] } }); await add(); assert.strictEqual(await page.locator('.board-rows .row').count(), 2);
    // typed JSON straight to a save, over a number that was half typed
    await apply({}); await at('widgets.2.options.max').fill(''); await page.keyboard.type('1e');
    await page.fill('textarea.json', JSON.stringify({ title: '제목만' })); await saved();
    b = await stored('odd'); assert.deepStrictEqual([b.title, b.definition_json.widgets.length, b.definition_json.columns], ['제목만', 3, 12]);

    // --- typed while a save is on its way: it stays, and stays unsaved — also a number half typed
    let release; const gate = new Promise(r => { release = r; });
    await page.route('**/api/v1/admin/boards/odd', async r => { if (r.request().method() === 'PUT') await gate; await r.continue(); });
    await page.fill('#fld-title', '보내는 중'); await save();
    await at('widgets.2.options.max').focus(); await page.keyboard.press('End'); await page.keyboard.type('e');   // (7e: not one valid change)
    release(); await seen('.form .ok:text("저장")'); await page.unroute('**/api/v1/admin/boards/odd');
    assert.strictEqual(await at('widgets.2.options.max').evaluate(e => e.validity.badInput), true, 'still there');
    asked.length = 0; await page.click('button:text-is("새로")'); assert.strictEqual(asked.length, 1, 'and asked about');

    // --- somebody else saved meanwhile: refused, and what was typed stays
    await edit('odd'); await at('widgets.0.title').fill('내 것'); await c.put('/api/v1/admin/boards/odd', { title: '남의 것' });
    await save(); await seen('.form-errors button'); assert.strictEqual(await at('widgets.0.title').inputValue(), '내 것');
    await page.click('.form-errors button'); assert.strictEqual(await page.inputValue('#fld-title'), '남의 것');

    // --- a rotation without JSON; a row nobody chose is not sent; a uid that is not on the list is kept
    await open(); await page.fill('#fld-uid', 'rot-1'); await page.fill('#fld-title', '번갈아'); await page.selectOption('#fld-kind', 'rotation');
    const n = (await c.get('/api/v1/admin/boards')).filter(x => x.kind === 'board').length;
    for (let i = 0; i <= n; i++) await add();
    await save(); await seen(`#fld-definition_json-boards-err:text("${n + 1}번째 줄")`); assert.strictEqual(await focused(), `${n}:definition_json.boards.${n}`);
    while (await page.locator('.board-rows .row').count() > 2) await act(0, 'drop').click();
    await at('boards.0').selectOption('t1-summary'); await at('boards.1').selectOption('hall-1'); await act(1, 'up').click();
    await page.fill('#fld-definition_json-interval_s', '4'); await save();
    await seen('#fld-definition_json-interval_s-err'); assert.strictEqual(await focused(), ':fld-definition_json-interval_s', 'the seconds, not the list');
    await page.fill('#fld-definition_json-interval_s', '20'); await page.keyboard.press('End'); await page.keyboard.type('e');
    await page.selectOption('#fld-kind', 'board'); await page.selectOption('#fld-kind', 'rotation');   // the field is a new one: so is what is said about it
    assert.strictEqual(await page.inputValue('#fld-definition_json-interval_s'), '20'); await saved();
    assert.deepStrictEqual((await stored('rot-1')).definition_json, { boards: ['hall-1', 't1-summary'], interval_s: 20 });
    await adv(); await page.fill('textarea.json', JSON.stringify({ definition_json: { boards: ['HALL-1', 'ghost'], interval_s: 20 } })); await page.click('button:text-is("JSON 적용")');
    assert.deepStrictEqual([await at('boards.0').inputValue(), await at('boards.1').inputValue()], ['HALL-1', 'ghost']);
    // a board a rotation shows stays a board: said at the kind
    await edit('hall-1'); await page.selectOption('#fld-kind', 'rotation'); await add(); await save(); await seen('#fld-kind-err');
    // a switched-off board has no wall to open
    await edit('gone'); assert.strictEqual(await page.locator('[data-testid=wall-link]').count(), 0);

    // --- 390 px: nothing sticks out
    await edit('odd'); await page.setViewportSize({ width: 390, height: 844 });
    assert.deepStrictEqual(await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, [...document.querySelectorAll('.board-rows *')].filter(e => e.getBoundingClientRect().right > innerWidth).length]), [0, 0]);
    await page.setViewportSize({ width: 1366, height: 800 });

    // --- widgets with the same id, or none: after the board changed, only what it has now is on the screen
    const ids = list => ({ definition_json: { widgets: list.map(([id, kind]) => ({ id, kind })) } });
    await c.put('/api/v1/admin/boards/hall-1', ids([['first', 'red_list'], ['same', 'platform_status'], ['same', 'unknown_gray_list']]));
    await page.goto('about:blank'); await page.clock.install(); await page.goto(`${app.base}/#/wall/hall-1`);
    const kinds = () => page.locator('[data-testid=board-hall-1] [data-widget]').evaluateAll(x => x.map(e => e.dataset.widget));
    await seen('[data-widget=platform_status]');
    await c.put('/api/v1/admin/boards/hall-1', ids([['same', 'unknown_gray_list'], ['last', 'red_list']]));
    for (let i = 0; i < 30 && (await kinds())[0] !== 'unknown_gray_list'; i++) { await page.clock.runFor(5000); await page.evaluate(() => fetch('/api/v1/health').then(() => 0)); }
    assert.deepStrictEqual(await kinds(), ['unknown_gray_list', 'red_list']);
    assert.deepStrictEqual(crashed, []);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
