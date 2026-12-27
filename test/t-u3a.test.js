'use strict';
// U3a in a real browser: a source, target, signal and policy made through the forms (a test collection first), picked
// up by the next cycle; errors under their fields; a copy is a switched-off draft; what the form does not show
// survives an edit; leaving unsaved work asks; a save over someone else's keeps what was typed; the threshold preview.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, stateOf, ADMIN_PW, sleep, sql } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');
const { createFakeTarget } = require('../tools/fake-target');

test('U3a: forms end to end — test collection, save, next cycle; field errors; copy; unknown keys; leave guard; conflict; preview', { skip: skipNoDb || skipNoBrowser, timeout: 300e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u3a');
  const app = await startApp(pool);
  const fake = createFakeTarget(); const port = await fake.listen();
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const there = sel => page.locator(sel).first().waitFor({ state: 'attached', timeout: 10000 });
    const hash = () => page.evaluate(() => location.hash);
    const open = async tab => { await page.goto('about:blank'); await page.goto(`${app.base}/#/admin/${tab}`); await seen(`[data-testid=admin-${tab}] table`); };
    const val = sel => page.inputValue(sel);
    const save = async () => { await page.click('button:text-is("저장")'); };
    const saved = () => seen('.form .ok:text("저장했습니다")');
    const focusId = () => page.evaluate(() => document.activeElement && document.activeElement.id);
    const api = async (p) => c.get(p);
    const url = `http://127.0.0.1:${port}/health`;

    // --- a source by form: required fields, a test collection, a server-side refusal under its field, then saved
    await open('sources');
    assert.deepStrictEqual(await page.locator('[data-testid=admin-sources] thead th').allInnerTexts().then(a => a.slice(0, 3)), ['이름', '수집 방식', '수집 간격(초)']);
    await save();
    await seen('[data-field="name"] .err');
    assert.strictEqual(await page.innerText('[data-field="config_json.url"] .err'), '꼭 채워야 합니다');
    assert.strictEqual(await focusId(), 'fld-name', 'focus on the first field in error');
    assert.strictEqual(await page.getAttribute('#fld-name', 'aria-invalid'), 'true');
    assert.strictEqual((await api('/api/v1/admin/sources')).length, 0, 'nothing was sent');
    await page.fill('#fld-name', 'e2e-http'); await page.fill('#fld-config_json-url', url); await page.fill('#fld-interval_s', '1');
    await page.click('[data-field="config_json.values"] button:text-is("줄 추가")');
    await page.fill('[data-field="config_json.values"] input >> nth=0', 'queue'); await page.fill('[data-field="config_json.values"] input >> nth=1', 'body.queue');
    // the same name twice would lose one of the two rows: said, not saved
    await page.click('[data-field="config_json.values"] button:text-is("줄 추가")');
    await page.fill('[data-field="config_json.values"] input >> nth=2', 'queue'); await page.fill('[data-field="config_json.values"] input >> nth=3', 'body.other');
    await save();
    await seen('[data-field="config_json.values"] .err:text("같은 이름이 두 번")');
    assert.strictEqual((await api('/api/v1/admin/sources')).length, 0);
    await page.click('[data-field="config_json.values"] button[aria-label="이 줄 지우기"] >> nth=1');
    await page.click('button:text-is("지금 한 번 수집")');
    await seen('[data-testid=draft-test] .probe-result b:text-is("5")');
    assert.match(await page.innerText('[data-testid=draft-test]'), /queue/);
    assert.strictEqual((await api('/api/v1/admin/sources')).length, 0, 'a test saves nothing');
    await page.fill('#fld-config_json-url', 'ftp://nowhere');
    await save();
    await seen('[data-field="config_json.url"] .err:text("url must be http or https")');
    assert.strictEqual(await focusId(), 'fld-config_json-url');
    await page.fill('#fld-config_json-url', url);
    await save(); await saved();
    await seen('[data-testid=admin-sources] td:text-is("e2e-http")');
    assert.match(await page.innerText('#form-title'), /고치기: e2e-http/);
    let src = (await api('/api/v1/admin/sources'))[0];
    assert.deepStrictEqual([src.config_json, src.interval_s, src.enabled], [{ url, values: { queue: 'body.queue' } }, 1, true]);
    // saved once more without a change: the token of the first save is the baseline (no conflict with oneself)
    await page.fill('#fld-timeout_ms', '4000'); await save(); await saved();
    assert.strictEqual((await api('/api/v1/admin/sources'))[0].timeout_ms, 4000);

    // --- target, signal and policy by form; the next cycle collects and judges
    await page.click('nav[aria-label="관리 항목"] a:text-is("시스템")'); await seen('[data-testid=admin-targets] table');
    await page.fill('#fld-name', 'e2e-target'); await save(); await saved();
    const tg = (await api('/api/v1/admin/targets')).find(x => x.name === 'e2e-target');
    await page.click('nav[aria-label="관리 항목"] a:text-is("신호")'); await seen('[data-testid=admin-signals] table');
    await there(`#fld-target_id option[value="${tg.id}"]`);
    await page.fill('#fld-name', 'e2e queue'); await page.selectOption('#fld-category_id', String(cats.app)); await page.selectOption('#fld-target_id', String(tg.id));
    await page.selectOption('#fld-source_id', String(src.id)); await page.fill('#fld-metric', 'queue');
    await save(); await saved();
    const sig = (await api('/api/v1/admin/signals')).find(x => x.name === 'e2e queue');
    assert.deepStrictEqual([sig.target_id, sig.source_id, sig.metric, sig.unit, sig.service_group_id], [tg.id, src.id, 'queue', null, null], 'empty optional fields are null, references are numbers');
    assert.match(await page.innerText(`[data-testid=admin-signals] tr:has(td:text-is("e2e queue"))`), /e2e-target.*기본 기준/s);
    await page.click('nav[aria-label="관리 항목"] a:text-is("임계 정책")'); await seen('[data-testid=admin-policies] table');
    await there(`#fld-signal_id option[value="${sig.id}"]`);
    assert.strictEqual(await page.locator('#fld-signal_id option').count(), 2, 'only signals without a policy, and none of the platform\'s own');
    await page.selectOption('#fld-signal_id', String(sig.id)); await page.fill('#fld-red_on', '3'); await page.fill('#fld-enter_n', '1'); await page.fill('#fld-exit_n', '1');
    await save(); await saved();
    const pol = (await api('/api/v1/admin/policies')).find(x => x.signal_id === sig.id);
    assert.deepStrictEqual([pol.red_on, pol.amber_on, pol.enter_n, pol.direction, pol.inclusive], [3, null, 1, 'high', true]);
    await app.engine.runCycle({ force: true });
    assert.strictEqual((await stateOf(pool, sig.id)).state, 'red', 'collected and judged by the next cycle');

    // --- the test result says what the value would be under the signal's thresholds
    await open('sources');
    await page.click('button[aria-label="고치기: e2e-http"]');
    await page.click('button:text-is("지금 한 번 수집")');
    await seen('[data-testid=draft-test] ul.would [data-state=red]');
    assert.match(await page.innerText('[data-testid=draft-test] ul.would'), /이 값 하나만 보면\s*위험\s*e2e queue/);
    // a signal that reads something this answer does not have: said by name
    const lost = await c.post('/api/v1/admin/signals', { name: 'e2e lost', category_id: cats.app, target_id: tg.id, source_id: src.id, metric: 'depth' });
    await page.click('button:text-is("지금 한 번 수집")');
    await seen('[data-testid=draft-test] [data-testid=probe-missing] li:has-text("e2e lost"):has(code:text-is("depth"))');
    assert.strictEqual(await page.locator('[data-testid=probe-missing] li').count(), 1, 'the other one has its value');
    await c.put(`/api/v1/admin/signals/${lost.id}`, { enabled: false });

    // --- what the form does not show is sent back as it was: no new meaning of the signals for a change of the name
    const cfg = { url, x_note: { owner: 'line-a', n: [1, 2] }, conditions: [{ field: 'body.queue', op: '>=', value: '2', note: 'text operand' }, { field: 'status', op: '==', value: 200 }, { field: 'body.missing', op: '==', value: null }, { field: 'body.status', op: 'contains' }], values: { queue: 'body.queue' } };
    src = await c.put(`/api/v1/admin/sources/${src.id}`, { config_json: cfg, failure_overrides_json: { http_auth: 'target' } });
    const version = async () => (await api('/api/v1/admin/signals')).find(x => x.id === sig.id).config_version;
    const v0 = await version();
    await open('sources');
    await page.click('button[aria-label="고치기: e2e-http"]');
    assert.deepStrictEqual(await page.locator('[data-field="config_json.conditions"] select[aria-label="값의 종류"]').evaluateAll(a => a.map(x => x.value)), ['text', 'number', 'text', 'text']);
    await page.fill('#fld-name', 'e2e-http renamed'); await save(); await saved();
    src = (await api('/api/v1/admin/sources'))[0];
    assert.strictEqual(src.name, 'e2e-http renamed');
    assert.strictEqual(JSON.stringify(src.config_json), JSON.stringify(cfg), 'byte for byte, key order included');
    assert.deepStrictEqual(src.failure_overrides_json, { http_auth: 'target' });
    assert.strictEqual(await version(), v0, 'the signals keep their meaning');

    // --- a source saved under an earlier release, with a body next to a method that sends none: the form saves it without
    // that body, and its signals go on (nothing else was asked than before)
    await pool.request().input('id', sql.Int, src.id).query(`UPDATE source SET config_json = JSON_MODIFY(JSON_MODIFY(config_json, '$.method', 'GET'), '$.body', '{}') WHERE id = @id`);
    await open('sources');
    await page.click('button[aria-label="고치기: e2e-http renamed"]');
    await page.fill('#fld-timeout_ms', '4500'); await save(); await saved();
    src = (await api('/api/v1/admin/sources'))[0];
    assert.deepStrictEqual([src.timeout_ms, src.config_json.method, 'body' in src.config_json, await version()], [4500, 'GET', false, v0]);
    // with POST nothing of it is changed unseen: as it is, it can only be switched off
    await pool.request().input('id', sql.Int, src.id).query(`UPDATE source SET config_json = JSON_MODIFY(JSON_MODIFY(config_json, '$.method', 'POST'), '$.body', 'x') WHERE id = @id`);
    await open('sources');
    await page.click('button[aria-label="고치기: e2e-http renamed"]');
    await save(); await seen('[data-field="config_json.method"] .err');
    await page.uncheck('#fld-enabled'); await save(); await saved();
    src = (await api('/api/v1/admin/sources'))[0];
    assert.deepStrictEqual([src.enabled, src.config_json.method, src.config_json.body, await version()], [false, 'POST', 'x', v0]);
    src = await c.put(`/api/v1/admin/sources/${src.id}`, { enabled: true, timeout_ms: 4000, config_json: cfg });
    await open('sources'); await page.click('button[aria-label="고치기: e2e-http renamed"]');
    // one operand edited: only that one changes, and keeps the type chosen for it
    await page.fill('[data-field="config_json.conditions"] input[aria-label="값"] >> nth=1', '201'); await save(); await saved();
    src = (await api('/api/v1/admin/sources'))[0];
    assert.deepStrictEqual(src.config_json.conditions, [{ field: 'body.queue', op: '>=', value: '2', note: 'text operand' }, { field: 'status', op: '==', value: 201 }, { field: 'body.missing', op: '==', value: null }, { field: 'body.status', op: 'contains' }],
      'the rows that were not edited keep their operand: null stays null, a missing one stays missing');
    assert.deepStrictEqual(src.config_json.x_note, cfg.x_note);
    assert.deepStrictEqual(Object.keys(src.config_json), Object.keys(cfg), 'an edited key stays where it was');
    await c.put(`/api/v1/admin/sources/${src.id}`, { config_json: { url, values: { queue: 'body.queue' } }, name: 'e2e-http' });

    // --- a copy is a switched-off draft: nothing exists until it is saved; leaving it asks
    await open('sources');
    await page.click('button[aria-label="복제: e2e-http"]');
    assert.strictEqual(await val('#fld-name'), 'e2e-http (복사)');
    assert.strictEqual(await page.isChecked('#fld-enabled'), false);
    assert.match(await page.innerText('#form-title'), /복제한 초안/);
    assert.strictEqual((await api('/api/v1/admin/sources')).length, 1);
    let asked = 0;
    page.once('dialog', d => { asked++; d.dismiss(); });
    await page.click('nav[aria-label="관리 항목"] a:text-is("시스템")');
    await sleep(200);
    assert.deepStrictEqual([asked, await hash(), await val('#fld-name')], [1, '#/admin/sources', 'e2e-http (복사)'], 'asked, and stayed');
    page.once('dialog', d => { asked++; d.dismiss(); });
    await page.click('button[aria-label="고치기: e2e-http"]');   // replacing the draft asks the same question
    assert.deepStrictEqual([asked, await val('#fld-name')], [2, 'e2e-http (복사)']);
    await save(); await saved();
    const copyRow = (await api('/api/v1/admin/sources')).find(x => x.name === 'e2e-http (복사)');
    assert.deepStrictEqual([copyRow.enabled, copyRow.config_json], [false, { url, values: { queue: 'body.queue' } }]);
    await seen('[data-testid=admin-sources] tbody tr.off:last-child');   // switched-off rows come last, dimmed (once the list has been read again)
    await page.click('nav[aria-label="관리 항목"] a:text-is("시스템")'); await seen('[data-testid=admin-targets] table');
    assert.strictEqual(asked, 2, 'nothing unsaved after a save: not asked');

    // --- advanced JSON: applied to the fields, then saved; text that is not JSON is refused and loses nothing
    await page.fill('#fld-name', 'typed');
    await page.click('details.adv > summary');
    await page.fill('textarea.json', '{ not json');
    assert.strictEqual(await page.isDisabled('#fld-name'), true, 'while the JSON is being edited the fields wait: one of the two would overwrite the other');
    await save();
    await seen('.form-errors li:text-is("JSON 형식이 아닙니다")');
    assert.strictEqual(await val('#fld-name'), 'typed');
    await page.fill('textarea.json', JSON.stringify({ name: 'from-json', kind: 'db', enabled: true, id: 999, updated_utc: '2000-01-01T00:00:00Z' }));
    await page.click('button:text-is("JSON 적용")');
    assert.deepStrictEqual([await val('#fld-name'), await val('#fld-kind')], ['from-json', 'db']);
    await save(); await saved();
    const fj = (await api('/api/v1/admin/targets')).find(x => x.name === 'from-json');
    assert.ok(fj && fj.kind === 'db' && fj.id !== 999, 'identity and tokens are not taken from the box');

    // --- a save over someone else's change: refused, what was typed stays, the saved row can be loaded
    await page.fill('#fld-kind', 'mine');
    await c.put(`/api/v1/admin/targets/${fj.id}`, { kind: 'theirs' });
    await save();
    await seen('.form-errors:has-text("다른 사람이")');
    assert.strictEqual(await val('#fld-kind'), 'mine');
    await page.click('button:text("저장된 값 불러오기")');
    assert.strictEqual(await val('#fld-kind'), 'theirs');
    await page.fill('#fld-kind', 'mine'); await save(); await saved();
    assert.strictEqual((await api('/api/v1/admin/targets')).find(x => x.id === fj.id).kind, 'mine');

    // --- switching off says what it will do, counted like the engine counts
    await page.click('button[aria-label="고치기: e2e-target"]');
    assert.strictEqual(await page.locator('[data-testid=off-note]').count(), 0);
    await page.uncheck('#fld-enabled');
    assert.match(await page.innerText('[data-testid=off-note]'), /신호 1개의 수집·판정이 멈추고/);
    await page.check('#fld-enabled');
    assert.match(await page.innerText(`[data-testid=admin-targets] tr:has(td:text-is("e2e-target"))`), /신호 2개/);   // (the list counts the one that is switched off as well)

    // --- threshold preview: the lines follow the form; the counts are asked for and say when they are out of date
    const now = Date.now();
    await pool.request().query(`DELETE sample_raw WHERE signal_id = ${sig.id}`);
    const vals = [1, 1, 8, 8, 1, 1, 4, 1, 9, 1];
    const cv = await version();   // the signal's meaning now (the source's configuration was changed above)
    for (let i = 0; i < vals.length; i++) await pool.request().input('t', sql.DateTime2(3), new Date(now - (vals.length - i) * 60000)).input('v', sql.Float, vals[i])
      .query(`INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (${sig.id}, @t, 1, ${cv}, @v, 0)`);
    await page.click('nav[aria-label="관리 항목"] a:text-is("임계 정책")'); await seen('[data-testid=admin-policies] table');
    await page.click(`[data-testid=admin-policies] tbody tr button:text-is("고치기")`);
    await seen('[data-testid=preview-counts]');
    // saved: red at 3, enter 1 -> red at 8, 4 and 9: three times
    assert.match(await page.innerText('[data-testid=preview-counts]'), /주의로 0번 · 위험으로 3번 바뀜 — 저장된 기준으로는 0번 · 3번 \(값 10개\)/);
    // half a number is not "no threshold": refused, nothing saved
    await page.click('#fld-red_on'); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('-');
    await save();
    await seen('[data-field="red_on"] .err:text-is("숫자가 아닙니다")');
    assert.strictEqual((await api('/api/v1/admin/policies')).find(x => x.signal_id === sig.id).red_on, 3);
    await page.fill('#fld-red_on', '3');
    const y = k => page.getAttribute(`[data-testid=policy-preview] line[data-line=${k}]`, 'y1').then(Number);
    const y3 = await y('red');
    assert.strictEqual(await page.locator('[data-testid=policy-preview] line[data-line=amber]').count(), 0);
    await page.fill('#fld-red_on', '8'); await page.fill('#fld-amber_on', '4');
    assert.ok(await y('red') < y3, 'the red line moved up with the number');
    assert.ok(await y('amber') > await y('red'));
    await seen('[data-testid=policy-preview] .warn:text("다시 세기")');
    await page.click('button:text-is("다시 세기")');
    await seen('[data-testid=preview-counts]:text("주의로 1번 · 위험으로 2번")');
    assert.strictEqual(await page.locator('[data-testid=policy-preview] .warn').count(), 0);
    assert.strictEqual((await api('/api/v1/admin/policies')).find(x => x.signal_id === sig.id).red_on, 3, 'a preview saves nothing');
    page.once('dialog', d => d.accept());
    await page.click('nav[aria-label="관리 항목"] a:text-is("사용자")'); await seen('[data-testid=admin-users] table');

    // --- users: the password has its own field and no JSON view; blank on an edit leaves it alone
    assert.strictEqual(await page.locator('[data-testid=admin-users] textarea').count(), 0);
    await page.fill('#fld-login', 'form-user'); await save();
    await seen('[data-field="password"] .err');
    await page.fill('#fld-password', 'form-user-password-1'); await save(); await saved();
    assert.strictEqual(await val('#fld-password'), '', 'not kept in the form');
    await page.selectOption('#fld-role', 'operator'); await save(); await saved();
    assert.strictEqual((await (await client(app.base, 'form-user', 'form-user-password-1')).get('/api/v1/me')).role, 'operator', 'the role changed, the password did not');

    // --- a request still running when the screen is left is cancelled
    fake.setMode('hang');
    await page.click('nav[aria-label="관리 항목"] a:text-is("수집 원천")'); await seen('[data-testid=admin-sources] table');
    await page.click('button[aria-label="고치기: e2e-http"]');
    await page.click('button:text-is("지금 한 번 수집")');
    await seen('button:text-is("수집하는 중…")');
    await page.click('nav a:text-is("상황판")');
    await seen('[data-testid=board-t1-summary]');
    // the hanging test is the only request that could still be open: it is gone from the page and from the engine
    let left = -1; for (let i = 0; i < 40 && left !== 0; i++) { await sleep(100); left = await page.evaluate(() => window.__mmp.fetches.size); }
    assert.strictEqual(left, 0, 'the request was cancelled');
    for (let i = 0; i < 40 && app.engine.probingCount; i++) await sleep(100);
    assert.strictEqual(app.engine.probingCount, 0, 'and the collection behind it');
    assert.strictEqual(await page.locator('[data-testid=draft-test]').count(), 0);
    fake.setMode('ok');
  } finally { await browser.close(); await app.close(); await fake.close(); await pool.close(); }
});

test('U3a: maintenance times are typed in the display time zone whatever the browser\'s zone; weekdays are Monday-first bits', { skip: skipNoDb || skipNoBrowser, timeout: 120e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u3a_mw');
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base);
    const ctx = await browser.newContext({ timezoneId: 'America/New_York' });   // the browser is elsewhere; the display zone is Asia/Seoul
    assert.ok((await ctx.request.post(`${app.base}/api/v1/login`, { data: { login: 'admin', password: ADMIN_PW } })).ok());
    const page = await ctx.newPage();
    const asked = []; page.on('dialog', d => { asked.push(d.message()); d.accept(); });   // (a window over everything asks before it is saved — U2b)
    await page.goto(`${app.base}/#/admin/maintenance`);
    await page.locator('[data-testid=admin-maintenance] table').waitFor({ timeout: 10000 });
    await page.fill('#fld-name', 'night work'); await page.fill('#fld-reason', 'planned work');
    await page.fill('#fld-start_utc', 'tomorrow');
    await page.click('button:text-is("저장")');
    await page.locator('[data-field="start_utc"] .err').waitFor({ timeout: 5000 });
    assert.strictEqual((await c.get('/api/v1/admin/maintenance')).length, 0, 'a time that is not one is not sent');
    await page.fill('#fld-start_utc', '2027-01-30 22:00'); await page.fill('#fld-end_utc', '2027-01-31 02:30');
    await page.click('button:text-is("저장")');
    await page.locator('.form .ok').waitFor({ timeout: 10000 });
    let w = (await c.get('/api/v1/admin/maintenance'))[0];
    assert.match(asked.join('|'), /^신호 \d+개의 알림이 이 점검 동안 멈춥니다\. 저장할까요\?$/);
    assert.deepStrictEqual([w.kind, new Date(w.start_utc).toISOString(), new Date(w.end_utc).toISOString()], ['once', '2027-01-30T13:00:00.000Z', '2027-01-30T17:30:00.000Z']);
    assert.strictEqual(await page.inputValue('#fld-start_utc'), '2027-01-30 22:00');
    // an untouched time goes back exactly as stored (seconds included)
    await pool.request().query(`UPDATE maintenance_window SET start_utc = '2027-01-30T13:00:07' WHERE id = ${w.id}`);
    await page.reload(); await page.locator('[data-testid=admin-maintenance] table').waitFor({ timeout: 10000 });
    await page.click('button[aria-label="고치기: night work"]');
    await page.fill('#fld-reason', 'pump swap'); await page.click('button:text-is("저장")');
    await page.locator('.form .ok').waitFor({ timeout: 10000 });
    w = (await c.get('/api/v1/admin/maintenance'))[0];
    assert.deepStrictEqual([w.reason, new Date(w.start_utc).toISOString()], ['pump swap', '2027-01-30T13:00:07.000Z']);
    // the display zone is the one the server says (not a built-in one), and an hour that happens twice is its first
    await c.put('/api/v1/admin/settings/display_tz', { value: 'Europe/Berlin' });
    await page.goto('about:blank'); await page.goto(`${app.base}/#/summary`);
    await page.locator('[data-testid=board-t1-summary]').waitFor({ timeout: 10000 });
    await page.waitForFunction(() => window.__mmp.fetches.size === 0);
    await page.evaluate(() => { location.hash = '#/admin/maintenance'; });
    await page.locator('[data-testid=admin-maintenance] table').waitFor({ timeout: 10000 });
    await page.fill('#fld-name', 'autumn'); await page.fill('#fld-reason', 'planned work'); await page.fill('#fld-start_utc', '2026-10-25 02:30'); await page.fill('#fld-end_utc', '2026-10-25 04:00');
    assert.strictEqual(await page.getAttribute('[data-field="start_utc"] [data-zone]', 'data-zone'), 'Europe/Berlin');
    await page.click('button:text-is("저장")');
    await page.locator('.form .ok').waitFor({ timeout: 10000 });
    const au = (await c.get('/api/v1/admin/maintenance')).find(x => x.name === 'autumn');
    assert.deepStrictEqual([new Date(au.start_utc).toISOString(), new Date(au.end_utc).toISOString()], ['2026-10-25T00:30:00.000Z', '2026-10-25T03:00:00.000Z']);
    // weekly: Monday and Wednesday are bits 1 and 4
    await page.click('button:text-is("새로")');
    await page.fill('#fld-name', 'weekly'); await page.fill('#fld-reason', 'planned work'); await page.selectOption('#fld-kind', 'weekly');
    assert.strictEqual(await page.locator('#fld-tz').count(), 0, 'a new window is in the site\'s zone: not asked');
    await page.check('[data-field="weekdays"] label:has-text("월") input'); await page.check('[data-field="weekdays"] label:has-text("수") input');
    await page.fill('#fld-local_start', '01:30'); await page.fill('#fld-duration_min', '45');
    await page.click('button:text-is("저장")');
    await page.locator('.form .ok').waitFor({ timeout: 10000 });
    const wk = (await c.get('/api/v1/admin/maintenance')).find(x => x.name === 'weekly');
    assert.deepStrictEqual([wk.weekdays, wk.local_start, wk.duration_min, wk.tz, wk.start_utc], [5, '01:30', 45, 'Europe/Berlin', null]);   // the site's display zone, given by the server
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
