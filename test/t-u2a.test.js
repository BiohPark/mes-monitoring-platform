'use strict';
// U2a in a real browser: the alert console (order, one alert and what can be done to it, two people at once, a note
// kept while it is typed, an alert that ends under the panel), the chart window fixed to an alert's time, the handover
// page (print text, copy and its fallback). Plus the arithmetic (unit).
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sql } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('Alerts (unit): order of the queue, choices for the end, fixed window, an alert\'s window, timeline, periods', async () => {
  const A = await import('../src/web/alerts.mjs');
  const now = Date.parse('2026-06-10T12:34:20Z');
  const rows = [{ id: '5', status: 'ack', opened_utc: '2026-06-01T00:00:00Z' }, { id: '4', status: 'open', opened_utc: '2026-06-03T00:00:00Z', ack_ended: { by: 'a' } },
    { id: '3', status: 'open', opened_utc: '2026-06-05T00:00:00Z', ack_ended: null }, { id: '2', status: 'open', opened_utc: '2026-06-04T00:00:00Z', ack_ended: null }, { id: '1', status: 'open', opened_utc: '2026-06-02T00:00:00Z', ack_ended: { by: 'b' } }];
  assert.deepStrictEqual(A.sortActive(rows).map(r => r.id), ['2', '3', '1', '4', '5'], 'never acknowledged, again, acknowledged — the oldest first in each');
  assert.deepStrictEqual([A.mineOf({ ack_by: 'me' }, 'me'), A.mineOf({ assignee: 'me' }, 'me'), A.mineOf({ ack_by: 'x', assignee: null }, 'me')], [true, true, false]);
  assert.deepStrictEqual(['12', '0', '-1', '1.5', 'x', '', null, '12345678901234567'].map(A.alertId), ['12', null, null, null, null, null, null, null]);
  // an operator: nothing later than the rule, never "does not end" (unless that is the rule: then it is the default and any hours may be chosen)
  assert.deepStrictEqual(A.expiryChoices(8, false), { hours: [1, 4], max: 8, never: false });
  assert.deepStrictEqual(A.expiryChoices(2, false), { hours: [1], max: 2, never: false });
  assert.deepStrictEqual(A.expiryChoices(0, false), { hours: [1, 4, 8, 24], max: 168, never: false });
  assert.deepStrictEqual(A.expiryChoices(8, true), { hours: [1, 4, 24], max: 168, never: true });
  assert.deepStrictEqual(A.expiryChoices(0, true), { hours: [1, 4, 8, 24], max: 168, never: false });
  // a window in the address
  assert.strictEqual(A.fixedWindow({}, now), null);
  assert.deepStrictEqual(A.fixedWindow({ from: '2026-06-10T08:20:00Z', to: '2026-06-10T10:00:30Z' }, now), { from: Date.parse('2026-06-10T08:00:00Z'), to: Date.parse('2026-06-10T10:01:00Z') }, 'from down to the hour, to up to the minute');
  assert.deepStrictEqual(A.fixedWindow({ from: '2026-06-10T08:20:00Z', to: '2026-06-11T00:00:00Z' }, now).to, Date.parse('2026-06-10T12:35:00Z'), 'not after now');
  for (const bad of [{ from: '2026-06-10T08:20:00Z' }, { to: '2026-06-10T08:20:00Z' }, { from: 'x', to: 'y' }, { from: '2026-06-10T10:00:00Z', to: '2026-06-10T09:00:00Z' }, { from: '2026-06-10 08:00', to: '2026-06-10T09:00:00Z' },
    { from: '2026-01-01T00:00:00Z', to: '2026-06-10T00:00:00Z' }, { from: '2026-06-11T00:00:00Z', to: '2026-06-12T00:00:00Z' }]) assert.deepStrictEqual(A.fixedWindow(bad, now), { bad: true }, JSON.stringify(bad));
  assert.ok(!A.fixedWindow({ from: '2026-04-11T13:00:00Z', to: '2026-06-10T12:00:00Z' }, now).bad, 'sixty days fit');
  // an alert's own window: a tenth of its length around it (ten minutes at least), and what it gives is a window the address takes
  let w = A.alertWindow({ opened_utc: '2026-06-10T02:30:00Z', resolved_utc: '2026-06-10T07:30:00Z' }, now);
  assert.deepStrictEqual(w, { from: '2026-06-10T02:00:00.000Z', to: '2026-06-10T08:00:00.000Z' });
  w = A.alertWindow({ opened_utc: '2026-06-10T12:30:00Z', resolved_utc: null }, now);
  assert.deepStrictEqual(w, { from: '2026-06-10T12:00:00.000Z', to: '2026-06-10T12:35:00.000Z' }, 'open: to now');
  w = A.alertWindow({ opened_utc: '2025-01-01T00:00:00Z', resolved_utc: null }, now);
  assert.ok(!A.fixedWindow(w, now).bad && Date.parse(w.to) - Date.parse(w.from) <= A.FIXED_MAX, 'a very long one: its newest sixty days');
  // long, and ended long ago: the window is still mostly the alert (its last weeks), not the time after it
  w = A.alertWindow({ opened_utc: '2024-01-01T00:00:00Z', resolved_utc: '2026-03-01T00:00:00Z' }, now);
  assert.ok(!A.fixedWindow(w, now).bad && Date.parse(w.to) <= Date.parse('2026-03-07T00:00:00Z') && Date.parse(w.from) < Date.parse('2026-01-10T00:00:00Z'), JSON.stringify(w));
  assert.deepStrictEqual(A.fixedWindow({ from: '2026-06-10T12:40:00Z', to: '2026-06-10T12:50:00Z' }, now), { bad: true }, 'begins after now');
  for (const bad of [{ from: '1999-12-31T00:00:00Z', to: '2000-01-02T00:00:00Z' }, { from: '2026-02-30T00:00:00Z', to: '2026-03-05T00:00:00Z' }]) assert.deepStrictEqual(A.fixedWindow(bad, now), { bad: true }, JSON.stringify(bad));
  assert.deepStrictEqual(A.periodsOf({ meta: { from: '2026-06-10T00:00:00Z', to: '2026-06-10T06:00:00Z', as_of_utc: '2026-06-10T12:00:00Z', truncated: false }, start: null, changes: [{ id: '1', at_utc: '2026-06-10T00:00:00Z', to_state: 'red' }] }).length, 1, 'a first change at the very start: no row for a time before it');
  // the story: opened first, ended last, events and state changes between by time; changes after the end are not its
  const a = { opened_utc: '2026-06-10T02:00:00Z', resolved_utc: '2026-06-10T05:00:00Z' };
  const tl = A.timeline(a, [{ id: 12, at_utc: '2026-06-10T06:00:00Z', action: 'note' }, { id: 11, at_utc: '2026-06-10T04:00:00Z', action: 'take' }, { id: 9, at_utc: '2026-06-10T04:00:00Z', action: 'note' }, { id: 8, at_utc: '2026-06-10T02:00:00Z', action: 'ack' }],
    [{ id: 's1', at_utc: '2026-06-10T02:00:00Z' }, { id: 's2', at_utc: '2026-06-10T03:00:00Z' }, { id: 's3', at_utc: '2026-06-10T05:00:00Z' }, { id: 's4', at_utc: '2026-06-10T05:00:00.001Z' }, { id: 's0', at_utc: '2026-06-10T01:59:59Z' }]);
  assert.deepStrictEqual(tl.map(l => l.key), ['opened', 'ss1', 'e8', 'ss2', 'e9', 'e11', 'ss3', 'resolved', 'e12']);
  assert.deepStrictEqual(A.timeline({ opened_utc: a.opened_utc, resolved_utc: null }, null, null).map(l => l.key), ['opened']);
  // periods of a band answer
  const band = (start, changes, extra = {}) => ({ meta: { from: '2026-06-10T00:00:00Z', to: '2026-06-10T06:00:00Z', as_of_utc: '2026-06-10T12:00:00Z', truncated: false, ...extra }, start, changes });
  const ch = (id, at, to) => ({ id, at_utc: at, to_state: to, gray_kind: null, reason_code: 'r' });
  let p = A.periodsOf(band({ state: 'green', gray_kind: null, reason_code: null, since_utc: '2026-06-09T20:00:00Z' }, [ch('1', '2026-06-10T02:00:00Z', 'red'), ch('2', '2026-06-10T03:00:00Z', 'green')]));
  assert.deepStrictEqual(p.map(x => [x.state, x.from, x.to, !!x.open]), [['green', '2026-06-10T00:00:00Z', '2026-06-10T02:00:00Z', false], ['red', '2026-06-10T02:00:00Z', '2026-06-10T03:00:00Z', false], ['green', '2026-06-10T03:00:00Z', '2026-06-10T06:00:00.000Z', false]]);
  assert.ok(p[0].earlier && !p[1].earlier, 'the first began before the window: counted from the window\'s start, and said so');
  p = A.periodsOf(band(null, [ch('1', '2026-06-10T02:00:00Z', 'red')], { to: '2026-06-10T13:00:00Z' }));
  assert.deepStrictEqual(p.map(x => [x.none || x.state, x.to, !!x.open]), [[true, '2026-06-10T02:00:00Z', false], ['red', '2026-06-10T12:00:00.000Z', true]], 'nothing recorded before; the last one runs to now');
  assert.deepStrictEqual(A.periodsOf(band(null, [ch('1', '2026-06-10T02:00:00Z', 'red')], { to: '2026-06-10T13:00:00Z' }), false).map(x => !!x.open), [false, false], 'a fixed window never says "now"');
  p = A.periodsOf(band(null, [ch('1', '2026-06-10T02:00:00Z', 'red')], { truncated: true }));
  assert.deepStrictEqual(p.map(x => !!x.cut), [true, false]);
  assert.deepStrictEqual([A.periodsOf(band(null, [])), A.periodsOf(null)], [[], []]);
  assert.strictEqual(A.periodsOf(band({ state: 'green', gray_kind: null, since_utc: '2026-06-01T00:00:00Z' }, [])).length, 1);
});

test('U2a: the console — order, one alert (acknowledge, note, take back, take), two people at once, a draft that stays, an alert that ends under the panel; the fixed chart window; the handover', { skip: skipNoDb || skipNoBrowser, timeout: 300e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u2aweb');
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: 'line-1' });
    const PW = 'shift-password-123';
    for (const [login, role] of [['op1', 'operator'], ['op2', 'operator'], ['view1', 'viewer']]) await c.post('/api/v1/admin/users', { login, role, password: PW });
    const op2 = await client(app.base, 'op2', PW);
    const sigs = {};
    const alertOn = async (sid, metric, agoMs) => (await pool.request().input('s', sql.Int, sid).input('k', sql.NVarChar(200), `${sid}:${tg.id}:${metric}`).input('t', sql.DateTime2(3), new Date(Date.now() - agoMs))
      .query("INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', 'threshold', @t)")).recordset[0].id;
    const open = async (name, agoMs) => { const m = name.replace(/-/g, '_'); const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: m, unit: '%' }); const id = await alertOn(s.id, m, agoMs); sigs[id] = s.id; return String(id); };
    const H = 3600e3;
    const A = await open('pump-a', 3 * H); const B = await open('pump-b', 2 * H); const C = await open('pump-c', 1 * H);
    // what the signal of A showed: red when the alert opened, amber an hour later, green when it ended (an hour ago)
    const tr = (sid, from, to, agoMs, at = new Date(Date.now() - agoMs)) => pool.request().input('s', sql.Int, sid).input('f', sql.NVarChar(8), from).input('to', sql.NVarChar(8), to).input('t', sql.DateTime2(3), at)
      .query("INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, reason_code, kind) VALUES (@s, @f, @to, NULL, @t, 'threshold', 'shown')");
    await tr(sigs[A], 'green', 'red', 3 * H); await tr(sigs[A], 'red', 'amber', 2 * H);
    const row = async id => (await pool.request().input('id', sql.BigInt, id).query('SELECT * FROM alert WHERE id = @id')).recordset[0];

    const page = await loggedInPage(browser, app.base, 'op1', PW);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const gone = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ state: 'detached', timeout });
    const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
    const go = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };
    const order = () => page.locator('[data-testid=alerts] tbody tr').evaluateAll(rs => rs.map(r => [r.dataset.id, r.dataset.group]));
    const panel = '[data-testid=alert-panel]';
    page.on('dialog', d => d.accept());

    // --- the queue: never acknowledged, then "again", then acknowledged — the oldest first
    await op2.post(`/api/v1/alerts/${B}/ack`, { expires_in_h: 1 });
    await pool.request().input('id', sql.BigInt, B).query('UPDATE alert SET ack_expires_utc = DATEADD(second, -1, SYSUTCDATETIME()) WHERE id = @id');
    await app.engine.runCycle();
    assert.strictEqual((await row(B)).status, 'open');
    await op2.post(`/api/v1/alerts/${A}/ack`, { expires_in_h: 2 });
    await go('#/alerts'); await seen('[data-testid=alerts] tbody tr >> nth=2');
    assert.deepStrictEqual(await order(), [[C, 'new'], [B, 'again'], [A, 'ack']]);
    assert.strictEqual(await page.innerText('[data-testid=alerts-tab-open]'), '열림 3 (미확인 2)');
    assert.match(await page.innerText(`tr[data-id="${B}"]`), /다시 미확인 — op2의 확인이 .* 끝남/);
    assert.match(await page.innerText(`tr[data-id="${A}"]`), /확인됨 · op2 · .*까지 \(.* 남음\)/);
    assert.match(await page.innerText(`tr[data-id="${C}"]`), /pump-c\s+line-1[\s\S]*미확인/);
    // chips
    await page.click('[data-testid=alerts-chip-unacked]'); await gone(`tr[data-id="${A}"]`);
    assert.deepStrictEqual([(await order()).map(r => r[0]), await hash()], [[C, B], '#/alerts?unacked=1']);
    await page.click('[data-testid=alerts-chip-unacked]'); await seen(`tr[data-id="${A}"]`);
    await page.click('[data-testid=alerts-chip-mine]'); await seen('[data-testid=alerts-none]');
    await page.click('[data-testid=alerts-chip-mine]'); await seen(`tr[data-id="${A}"]`);

    // --- two people at once: the second is told who was first, and may leave what was typed as a note
    await page.click(`tr[data-id="${C}"] [data-testid=alert-open]`); await seen(`${panel}[data-id="${C}"][data-status=open]`);
    assert.strictEqual(await hash(), `#/alerts?open=${C}`);
    // an operator's choices for the end: the site's 8 hours, sooner, a number — never "does not end"
    await page.waitForFunction(() => /8시간/.test(document.querySelector('[data-testid=alert-expires]').textContent));   // (the site's rule comes with the summary)
    assert.deepStrictEqual(await page.locator('[data-testid=alert-expires] option').evaluateAll(os => os.map(o => [o.value, o.textContent])), [['', '사이트 기준 (8시간)'], ['1', '1시간'], ['4', '4시간'], ['custom', '직접 입력']]);
    await page.fill('[data-testid=alert-note]', '밸브 교체 중\n14시에 부품 도착');
    assert.match(await page.innerText(`tr[data-id="${C}"]`), /미확인/);
    await page.route('**/api/v1/alerts?status=active', r => r.abort());   // (the list does not tell first)
    await op2.post(`/api/v1/alerts/${C}/ack`, { expires_in_h: 1 });
    await page.click('[data-testid=alert-ack]');
    await seen('[data-testid=alert-conflict]');
    assert.match(await page.innerText('[data-testid=alert-conflict]'), /방금 op2님이 확인했습니다\. 내 메모만 남길까요\?/);
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), '밸브 교체 중\n14시에 부품 도착', 'what was typed is still there');
    await page.unroute('**/api/v1/alerts?status=active');
    await page.click('[data-testid=alert-conflict-note]'); await seen('[data-testid=alert-done]');
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), '');
    await seen(`${panel}[data-status=ack]`);
    await seen('[data-testid=alert-story] li[data-kind=note]');
    const story = (await page.locator('[data-testid=alert-story] li').evaluateAll(ls => ls.map(l => [l.dataset.kind, l.textContent]))).filter(x => x[0] !== 'state');   // (the engine's cycle above recorded the signal's own state)
    assert.deepStrictEqual(story.map(s => s[0]), ['opened', 'ack', 'note']);
    assert.match(story[1][1], /확인 · op2 · .*까지/); assert.match(story[2][1], /메모 · op1밸브 교체 중\n14시에 부품 도착/);
    assert.deepStrictEqual([(await row(C)).ack_by, (await row(C)).note_count], ['op2', 1]);
    assert.strictEqual(await page.locator('[data-testid=alert-ack]').count(), 0, 'acknowledged: nothing to acknowledge');

    // --- a draft stays with its alert: closing, another alert, back — and Esc closes
    await page.click(`tr[data-id="${B}"] [data-testid=alert-open]`); await seen(`${panel}[data-id="${B}"]`);
    await page.fill('[data-testid=alert-note]', 'draft-for-B');
    await page.click('[data-testid=alert-close]'); await gone(panel);
    await page.click(`tr[data-id="${A}"] [data-testid=alert-open]`); await seen(`${panel}[data-id="${A}"]`);
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), '');
    await page.goBack(); await gone(panel); await page.goBack(); await seen(`${panel}[data-id="${B}"]`);
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), 'draft-for-B');
    await page.focus('[data-testid=alert-note]'); await page.keyboard.press('Escape'); await gone(panel);
    assert.strictEqual(await hash(), '#/alerts');
    // Ctrl+Enter in the note box is a note — never an acknowledgement, whatever the alert's state
    await page.click(`tr[data-id="${B}"] [data-testid=alert-open]`); await seen(`${panel}[data-id="${B}"][data-status=open]`);
    await page.focus('[data-testid=alert-note]'); await page.keyboard.press('Control+Enter'); await seen('[data-testid=alert-done]');
    assert.deepStrictEqual([(await row(B)).status, (await row(B)).note_count], ['open', 1]);

    // --- acknowledge for an hour; the end is shown in the display zone (a browser in another zone shows the same)
    await page.selectOption('[data-testid=alert-expires]', '1');
    await page.click('[data-testid=alert-ack]'); await seen(`${panel}[data-status=ack]`);
    const until = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date((await row(B)).ack_expires_utc));
    assert.ok(Math.abs(new Date((await row(B)).ack_expires_utc) - (Date.now() + H)) < 60e3);
    assert.ok((await page.innerText('[data-testid=alert-facts]')).includes(`확인됨 · op1 · `) && (await page.innerText('[data-testid=alert-facts]')).includes(`${until}까지`), await page.innerText('[data-testid=alert-facts]'));
    const nyCtx = await browser.newContext({ timezoneId: 'America/New_York' });
    assert.ok((await nyCtx.request.post(`${app.base}/api/v1/login`, { data: { login: 'view1', password: PW } })).ok());
    const ny = await nyCtx.newPage();
    await ny.goto(`${app.base}/#/alerts?open=${B}`); await ny.locator(`${panel}[data-status=ack]`).waitFor();
    assert.ok((await ny.innerText('[data-testid=alert-facts]')).includes(`${until}까지`), 'the site\'s zone, not the browser\'s');
    // a viewer reads: no form, no buttons
    assert.deepStrictEqual([await ny.locator('[data-testid=alert-note]').count(), await ny.locator(`${panel} button`).count()], [0, 0]);
    await ny.locator('[data-testid=alert-story] li[data-kind=note]').waitFor();
    await nyCtx.close();
    // take back (asks), take, give back
    await page.click('[data-testid=alert-unack]'); await seen(`${panel}[data-status=open]`);
    assert.match(await page.innerText('[data-testid=alert-facts]'), /^미확인 · 담당 없음/);
    await page.click('[data-testid=alert-take]'); await seen('[data-testid=alert-release]');
    assert.match(await page.innerText('[data-testid=alert-facts]'), /담당 op1/);
    // an administrator takes it over from the one the screen shows
    const adm = await loggedInPage(browser, app.base, 'admin', ADMIN_PW); adm.on('dialog', d => d.accept());
    await adm.goto(`${app.base}/#/alerts?open=${B}`); await adm.locator('[data-testid=alert-take-over]').waitFor();
    assert.ok((await adm.locator('[data-testid=alert-expires] option').evaluateAll(os => os.map(o => o.value))).includes('never'));
    await adm.click('[data-testid=alert-take-over]'); await adm.locator('[data-testid=alert-release]').waitFor();
    assert.strictEqual((await row(B)).assignee, 'admin');
    await adm.context().close();

    // --- the alert ends under the open panel and the signal opens a new one: the panel says so and points at it
    await page.click(`tr[data-id="${A}"] [data-testid=alert-open]`); await seen(`${panel}[data-id="${A}"][data-status=ack]`);
    await page.fill('[data-testid=alert-note]', 'after it ended');
    const endAt = new Date(new Date((await row(A)).opened_utc).getTime() + 2 * H);   // two hours after it opened, about an hour ago (the engine closes an alert at the time of the transition that recovers it)
    await pool.request().input('id', sql.BigInt, A).input('t', sql.DateTime2(3), endAt).query("UPDATE alert SET status = 'resolved', resolved_utc = @t, resolved_reason = 'recovered' WHERE id = @id");
    await tr(sigs[A], 'amber', 'green', H, endAt);
    const A2 = String(await alertOn(sigs[A], 'pump_a', 1000));
    await seen(`${panel}[data-id="${A}"][data-status=resolved]`, 20000);
    assert.match(await page.innerText('[data-testid=alert-facts]'), /^해결\(회복\) · /);
    assert.match(await page.innerText('[data-testid=alert-newer]'), new RegExp(`같은 신호에 새 알림이 열려 있습니다\\. 새 알림 #${A2} 열기`));
    assert.deepStrictEqual([await page.locator('[data-testid=alert-ack]').count(), await page.locator('[data-testid=alert-unack]').count(), await page.locator('[data-testid=alert-take]').count()], [0, 0, 0]);
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), 'after it ended');
    await page.click('[data-testid=alert-note-save]'); await seen('[data-testid=alert-done]');   // a closed alert takes a note — said as such
    assert.strictEqual((await row(A)).note_count, 1);
    await seen('[data-testid=alert-story] li[data-kind=resolved] ~ li[data-kind=note]');   // written after the end: listed after it
    const ended = await page.locator('[data-testid=alert-story] li').evaluateAll(ls => ls.map(l => l.dataset.kind));
    assert.deepStrictEqual([ended[0], ended.indexOf('resolved') < ended.indexOf('note'), ended[ended.length - 1], ended.filter(k => k === 'state').length], ['opened', true, 'note', 3], 'opened first, then what the signal showed (red, amber, the recovery) and what people did, its end, and the note written after it');
    await page.click('[data-testid=alert-newer] a'); await seen(`${panel}[data-id="${A2}"][data-status=open]`);
    assert.match(await page.innerText('[data-testid=alert-facts]'), /^미확인/);
    assert.strictEqual(await page.inputValue('[data-testid=alert-note]'), '', 'a new alert, nothing typed for it');
    // history: how it ended
    await page.click('[data-testid=alerts-tab-history]'); await seen('[data-testid=alerts-history] tbody tr');
    assert.match(await page.innerText(`[data-testid=alerts-history] tr[data-id="${A}"]`), /pump-a[\s\S]*해결\(회복\)/);
    await page.click(`[data-testid=alerts-history] tr[data-id="${A}"] a >> nth=0`); await seen(`${panel}[data-id="${A}"][data-status=resolved]`);

    // --- from the alert to the chart of exactly that time: asked for once, not refreshed; "지금으로" goes back to the sliding range
    const asked = []; page.on('request', r => { const u = r.url(); if (/\/signals\/\d+\/(series|states|changes)\?/.test(u)) asked.push(u); });
    await page.click('[data-testid=alert-chart]'); await seen('[data-testid=chart-fixed]'); await seen('[data-testid=periods]');
    assert.match(await hash(), new RegExp(`^#/signals/${sigs[A]}\\?from=.*Z&to=.*Z$`));
    await seen('[data-testid=chart-band] rect');
    for (let i = 0; i < 50 && asked.length < 3; i++) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 500));   // (and nothing more follows)
    const first = asked.splice(0);
    assert.deepStrictEqual(first.map(u => /(series|states|changes)/.exec(u)[1]).sort(), ['changes', 'series', 'states']);
    assert.ok(first.every(u => /from=[^&]+&to=[^&]+/.test(u)) && new Set(first.map(u => u.split('?')[1])).size === 1, `one window for all three: ${first.join(' ')}`);
    assert.strictEqual(await page.locator('[data-testid=range] a[aria-current]').count(), 0);
    // the periods say what the band says, for that window: green before, red, amber, green — the last one ends with the window, not "now"
    const periods = await page.locator('[data-testid=periods] tbody tr').evaluateAll(rs => rs.map(r => [r.querySelector('[data-state]') ? r.querySelector('[data-state]').dataset.state : r.cells[0].textContent, r.cells[2].textContent]));
    assert.deepStrictEqual(periods.map(x => x[0]), ['green', 'amber', 'red', '기록 시작 전']);
    assert.ok(periods.every(x => x[1] !== '지금'), JSON.stringify(periods));
    const fixedTimers = await page.evaluate(() => window.__mmp.timers.size);
    await page.click('[data-testid=chart-now]'); await gone('[data-testid=chart-fixed]'); await seen('[data-testid=chart-band] rect');
    assert.strictEqual(await hash(), `#/signals/${sigs[A]}`);
    assert.strictEqual(await page.evaluate(() => window.__mmp.timers.size), fixedTimers + 2, 'the sliding range has its two timers (values, changes); the fixed one had neither');
    assert.strictEqual((await page.locator('[data-testid=periods] tbody tr >> nth=0').innerText()).includes('지금'), true, 'a sliding range reaches now');
    // the head names the signal's open alert
    await seen('[data-testid=signal-alert]');
    assert.strictEqual(await page.innerText('[data-testid=signal-alert]'), `열린 알림 #${A2} · 위험 · 미확인`);
    // an address that cannot be used says so and shows the usual range
    await go(`#/signals/${sigs[A]}?from=yesterday&to=2026-01-01T00:00:00Z`); await seen('[data-testid=chart-fixed-bad]');
    assert.strictEqual(await page.locator('[data-testid=range] a[aria-current]').innerText(), '24시간');

    // --- handover: what is open, what ended in these hours, the platform; names always, note text only when asked for
    await go('#/alerts?tab=handover'); await seen('[data-testid=handover-open] li');
    assert.match(await page.innerText('[data-testid=handover-title]'), /^인계 · .* 기준 \(Asia\/Seoul\) · 지난 12시간$/);
    const openLines = await page.locator('[data-testid=handover-open] li').allInnerTexts();
    assert.deepStrictEqual(openLines.map(l => /^#(\d+)/.exec(l)[1]), [B, A2, C], 'the order of the console');
    assert.match(openLines[2], /^#\d+ 위험 · pump-c \(line-1\) · .*에 열림\(.*\) · 확인됨 · op2 · .*까지 \(.* 남음\) · 메모 1건$/);
    assert.match(openLines[0], /미확인 · 담당 admin · 메모 1건$/);
    assert.match(await page.innerText('[data-testid=handover-closed]'), new RegExp(`지난 12시간 안에 끝난 알림 1건\\s+#${A} 위험 · pump-a \\(line-1\\) · .* ~ .* \\(2시간 0분\\) · 해결\\(회복\\) · 메모 1건`));
    assert.ok(!(await page.innerText('[data-testid=handover]')).includes('밸브 교체 중'));
    await page.click('[data-testid=handover-copy]'); await seen('[data-testid=handover-copied]');
    let text = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(text, /^인계 · .*\n사람 이름과 .*사이트 안에서만 쓰세요\.\n\n■ 지금 열린 알림 3건\n- #\d+ 위험 · pump-b/); assert.match(text, /■ 플랫폼\n- 상태 /); assert.ok(!text.includes('밸브'));
    await page.check('[data-testid=handover-notes]');
    assert.match((await page.locator('[data-testid=handover-open] li').allInnerTexts())[2], / · 마지막 메모\(op1, .*\): 밸브 교체 중 14시에 부품 도착$/, 'one line');
    // the clipboard refuses, or is not there: the text is shown, selected
    for (const broken of ['({ writeText: () => Promise.reject(new Error("no")) })', 'undefined']) {
      await page.evaluate(v => Object.defineProperty(navigator, 'clipboard', { value: eval(v), configurable: true }), broken);   // eslint-disable-line no-eval
      await page.click('[data-testid=handover-copy]'); await seen('[data-testid=handover-box]');
      const box = await page.evaluate(() => { const b = document.querySelector('[data-testid=handover-box]'); return { v: b.value, sel: b.selectionEnd - b.selectionStart, focus: document.activeElement === b }; });
      assert.ok(box.focus && box.sel === box.v.length && /밸브 교체 중 14시에 부품 도착/.test(box.v) && /■ 지난 12시간 안에 끝난 알림 1건/.test(box.v), broken);
      await page.click('[data-testid=handover-reload]'); await gone('[data-testid=handover-box]');
    }
    await page.click('nav[aria-label="기간"] a >> nth=0'); await seen('[data-testid=handover-title]:has-text("지난 8시간")');
    assert.strictEqual(await hash(), '#/alerts?tab=handover&h=8');
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
