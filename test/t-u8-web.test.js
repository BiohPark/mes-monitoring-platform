'use strict';
// U8 in a real browser: the value beside the signal on a phone, a wall that is read from a distance, the average line on
// its band, words for codes in the administration lists, diagnostics without raw JSON, the handover's folded alerts.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

test('U8: phone lists, wall lists, the chart line, words for codes, diagnostics, the folded handover', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u8web');
  await pool.request().query("UPDATE setting SET value = '600' WHERE [key] = 'self_stale_s'; INSERT heartbeat (at_utc, cycle_ms, sources_run, target_fail, collector_fail, process_start_utc, restart_count) VALUES (SYSUTCDATETIME(), 10, 0, 0, 0, SYSUTCDATETIME(), 0)");
  const app = await startApp(pool);
  const browser = await launch();
  try {
    const c = await client(app.base); const cats = await catIds(c);
    const tg = await c.post('/api/v1/admin/targets', { name: '포장 라인 3호기 제어 서버', kind: 'red' });
    const LONG = 'PACKING_LINE_3_CONTROLLER_RESPONSE_TIME_AVERAGE_OF_FIVE_MINUTES';
    let n = 0; const mk = async (name, unit, st, val, reason) => {
      const s = await c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: `m${++n}`, unit });
      await pool.request().query(`DELETE FROM signal_state WHERE signal_id = ${s.id};
        INSERT signal_state (signal_id, state, since_utc, last_value, last_quality, last_reason_code, last_sample_utc) VALUES (${s.id}, '${st}', DATEADD(minute, -30, SYSUTCDATETIME()), ${val}, 'ok', ${reason ? `'${reason}'` : 'NULL'}, SYSUTCDATETIME())`);
      return s.id;
    };
    const long = await mk(LONG, 'msg/s', 'red', 1234567.891, null);
    const BIG = 'COUNTER'; const big = await mk(BIG, 'transactions/min', 'red', '12345678901234567000', null);
    const lost = await mk('소식 없는 신호', '%', 'gray', 'NULL', 'no_data'); await pool.request().query(`UPDATE signal_state SET gray_kind = 'unknown' WHERE signal_id = ${lost}`);
    const held = await mk('점검 중인 신호', '%', 'red', 91, null);
    await pool.request().query(`UPDATE signal_state SET state = 'gray', gray_kind = 'hold', hold_kind = 'maintenance', raw_state = 'red' WHERE signal_id = ${held};
      WITH h AS (SELECT TOP (150) ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns)
      INSERT sample_hourly (signal_id, config_version, hour_utc, value_min, value_max, value_sum, ok_count, target_fail_count, collector_fail_count, is_final)
      SELECT ${long}, (SELECT config_version FROM signal WHERE id = ${long}), DATEADD(hour, DATEDIFF(hour, '2020-01-01', SYSUTCDATETIME()) - i, '2020-01-01'), 10, 90, 500, 10, 0, 0, 0 FROM h`);

    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const open = async h => { await page.goto('about:blank'); await page.goto(`${app.base}/${h}`); };

    // --- 390 px: the whole value of the signal with the long name is inside its box without scrolling, in every list
    await page.setViewportSize({ width: 390, height: 844 });
    await c.post('/api/v1/admin/boards', { uid: 'lists', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'r', kind: 'red_list' }, { id: 'g', kind: 'unknown_gray_list' }] } });
    for (const [h, box] of [['#/summary', '[data-testid=problems]'], ['#/signals', 'main .scroll'], ['#/board/lists', 'main .scroll']]) {
      await open(h); await seen(`${box} tbody tr`);
      for (const name of [LONG, BIG]) {
      const r = await page.locator(`${box} tbody tr`, { hasText: name }).first().locator('.val').evaluate(e => { const v = e.getBoundingClientRect(); const b = e.closest('.scroll').getBoundingClientRect(); return { left: v.left - b.left, right: b.right - v.right, text: e.textContent, over: e.closest('.scroll').scrollWidth > e.closest('.scroll').clientWidth, shade: getComputedStyle(e.closest('.scroll')).backgroundImage }; });
      assert.ok(r.left >= 0 && r.right >= 0, `${h}: ${JSON.stringify(r)}`);
      assert.ok(r.over && /gradient/.test(r.shade), `${h}: there is more to scroll to, and it shows`);
      }
    }
    assert.deepStrictEqual((await page.locator('main .scroll').nth(1).locator('thead th').allInnerTexts()).slice(0, 3), ['신호', '사유', '시스템'], 'the list of unknowns too');
    // the shade belongs to the edge there is more behind: it is covered at an end by a layer that moves with the content
    const shade = () => page.locator('main .scroll').first().evaluate(e => { const s = getComputedStyle(e); return [s.backgroundAttachment, s.backgroundPositionX, (s.backgroundImage.match(/gradient/g) || []).length]; });
    assert.deepStrictEqual(await shade(), ['local, local, scroll, scroll', '0%, 100%, 0%, 100%', 4]);
    await page.emulateMedia({ media: 'print' }); assert.strictEqual((await shade())[2], 0, 'not on paper');
    await page.emulateMedia({ media: null, forcedColors: 'active' }); assert.strictEqual((await shade())[2], 0, 'not in high contrast');
    await page.emulateMedia({ media: null, forcedColors: null });
    // a heading stands over its own column
    await open('#/signals'); await seen('main tbody tr');
    const cell = await page.locator('main table').first().evaluate((x, name) => { const heads = [...x.querySelectorAll('thead th')].map(e => e.textContent); const r = [...x.querySelectorAll('tbody tr')].find(e => e.textContent.includes(name)); return Object.fromEntries(heads.map((k, i) => [k, r.children[i].textContent])); }, LONG);
    assert.strictEqual(cell['신호'], LONG); assert.match(cell['값'], /msg\/s$/); assert.strictEqual(cell['시스템'], '포장 라인 3호기 제어 서버');
    await page.setViewportSize({ width: 1366, height: 900 });

    // --- the average line on what it is drawn over: the panel, the provisional shade, the min-max band
    await open(`#/signals/${long}?range=7d`); await seen('[data-testid=chart-minmax]'); await seen('[data-testid=chart-prov]');
    const ratios = await page.evaluate(() => {
      const css = (sel, k) => getComputedStyle(document.querySelector(sel))[k];
      const rgb = s => s.match(/[\d.]+/g).slice(0, 3).map(Number);
      const over = (top, a, under) => top.map((x, i) => x * a + under[i] * (1 - a));
      const lum = x => { const [r, g, b] = x.map(v => { const q = v / 255; return q <= 0.03928 ? q / 12.92 : ((q + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const panel = rgb(getComputedStyle(document.querySelector('[data-testid=chart]').closest('.widget')).backgroundColor);
      const hb = [rgb(css('.hb', 'fill')), Number(css('.hb', 'fillOpacity'))]; const pv = [rgb(css('.prov', 'fill')), Number(css('.prov', 'fillOpacity'))];
      const line = rgb(css('.ln', 'stroke')); const shade = over(pv[0], pv[1], panel);
      return { panel: ratio(line, panel), shade: ratio(line, shade), band: ratio(line, over(hb[0], hb[1], panel)), both: ratio(line, over(hb[0], hb[1], shade)), bandOnPanel: ratio(over(hb[0], hb[1], panel), panel), bandOnShade: ratio(over(hb[0], hb[1], shade), shade) };
    });
    for (const [k, v] of Object.entries(ratios)) assert.ok(v >= 3, `${k}: ${v.toFixed(2)}`);
    assert.match(await page.innerText('[data-testid=chart-legend]'), /잠정\(늦게 온 표본/);
    await page.click('[data-testid=chart-samples] summary');
    assert.match(await page.innerText('[data-testid=chart-samples] tbody'), /\(잠정\)/, 'short in the table');

    // --- the daily values keep the unit they were read with, and are read again when the signal gets another one
    const caption = () => page.innerText('[data-testid=daily] caption');
    assert.match(await caption(), /msg\/s/);
    let letGo; const wait = new Promise(r => { letGo = r; }); await page.route('**/daily', async r => { await wait; await r.continue(); });
    const again = page.waitForRequest(/\/daily$/, { timeout: 20000 });
    const was = (await c.get('/api/v1/admin/signals')).find(s => s.id === long);
    await c.put(`/api/v1/admin/signals/${long}`, { unit: 'kbyte', version: was.version });
    await again; assert.match(await caption(), /msg\/s/, 'old values under the old unit until the new ones are here');
    letGo(); await page.waitForFunction(() => !/msg\/s/.test((document.querySelector('[data-testid=daily] caption') || {}).textContent || ''), null, { timeout: 10000 });
    assert.match(await caption(), /kbyte/);
    await page.unroute('**/daily');
    // the first answer, read before the change, comes after the list already has the new unit: read again, once
    const rows = await c.get(`/api/v1/signals/${long}/daily`); let asks = 0; let late; const held1 = new Promise(r => { late = r; });
    await page.route('**/daily', async r => { if (++asks > 1) return r.continue(); await held1; return r.fulfill({ json: rows.map(x => ({ ...x, unit: 'msg/s' })) }); });
    await open(`#/signals/${long}`); await seen('[data-testid=signal-now]:has-text("kbyte")'); late();
    await page.locator('[data-testid=daily] caption', { hasText: 'kbyte' }).waitFor({ timeout: 8000 }); assert.strictEqual(asks, 2);
    await page.unroute('**/daily');
    // an answer that keeps saying the old unit is asked for once more, not for ever
    asks = 0; await page.route('**/daily', r => { asks++; return r.fulfill({ json: rows.map(x => ({ ...x, unit: 'msg/s' })) }); });
    await open(`#/signals/${long}`); await seen('[data-testid=daily] caption:has-text("msg/s")'); await seen('[data-testid=signal-now]:has-text("kbyte")'); await page.waitForTimeout(1000); assert.strictEqual(asks, 2);
    await page.unroute('**/daily');
    await c.put(`/api/v1/admin/signals/${long}`, { unit: 'msg/s', version: (await c.get('/api/v1/admin/signals')).find(s => s.id === long).version });

    // --- administration: a source, a channel, a board by their words; what a site typed as a target's kind stays as typed
    await c.post('/api/v1/admin/sources', { name: 'src-1', source_type: 'http_check', interval_s: 60, timeout_ms: 1000, config_json: { url: 'http://plant.example/' } });
    for (const [tab, has, not] of [['sources', /HTTP 확인/, /http_check/], ['channels', /파일\(log\)/, /\blog\b(?!\))/], ['boards', /보드/, /\bboard\b/]]) {
      await open(`#/admin/${tab}`); await seen('main table tbody tr');
      const text = (await page.locator('main table').first().locator('tbody td:not(:first-child)').allInnerTexts()).join(' | ');
      assert.match(text, has, tab); assert.doesNotMatch(text, not, tab);
    }
    await pool.request().query("UPDATE source SET source_type = 'legacy_check' WHERE name = 'src-1'");   // (a type this version has no word for)
    await open('#/admin/sources'); assert.match(await page.locator('main table tbody tr', { hasText: 'src-1' }).innerText(), /(^|\s)legacy_check(\s|$)/, 'as it is stored, not a key of the word list');
    await pool.request().query("UPDATE source SET source_type = 'http_check' WHERE name = 'src-1'");
    await open('#/admin/targets'); await seen('main table tbody tr');
    assert.match(await page.locator('main table tbody tr', { hasText: '포장 라인' }).innerText(), /\bred\b/);

    // --- diagnostics: names and values, no braces (an event keeps its JSON: t-u5-web)
    await open('#/admin/diagnostics'); await seen('[data-testid=diagnostics] .kv');
    const kv = (await page.locator('[data-testid=diagnostics] .kv').allInnerTexts()).join('\n');
    assert.doesNotMatch(kv, /[{}]|\[object|undefined/); assert.match(kv, /스키마\s+\S+ \S+/);
    assert.match(kv, /pending 없음/, 'an empty list is "none", not "unknown"');

    // --- the handover: 5 plain recoveries of one signal are one entry (all of them inside it), a touched one is a line
    await pool.request().query(`WITH h AS (SELECT TOP (6) ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns)
      INSERT alert (dedup_key, signal_id, status, opened_utc, resolved_utc, resolved_reason, reason_code, ack_by, note_count)
      SELECT 'k', ${long}, 'resolved', DATEADD(minute, -10 * (7 - i) - 2, SYSUTCDATETIME()), DATEADD(minute, -10 * (7 - i), SYSUTCDATETIME()), 'recovered', NULL, CASE WHEN i = 3 THEN 'op1' END, 0 FROM h ORDER BY i`);
    const ids = (await pool.request().query("SELECT id FROM alert WHERE dedup_key = 'k' ORDER BY opened_utc")).recordset.map(r => Number(r.id));
    assert.ok(ids[0] < ids[5]);
    await open('#/alerts?tab=handover'); await seen('[data-testid=handover-closed] details');
    assert.match(await page.innerText('[data-testid=handover-closed] h3'), /끝난 알림 6건$/);
    const top = await page.locator('[data-testid=handover-closed] > ul > li').allInnerTexts();
    assert.strictEqual(top.length, 2);
    assert.match(top[0], new RegExp(`^위험 · ${LONG} \\(.*\\) · 5번 되풀이\\(#\\d+ ~ #\\d+\\) · .* ~ .* · 열려 있던 시간 합계 10분, 가장 긴 것 2분 · 모두 해결\\(회복\\)`));
    assert.match(top[1], /· 확인 op1$/);
    assert.ok(top[0].includes(`(#${ids[0]} ~ #${ids[5]})`), top[0]);
    const [, from, to] = /#\d+\) · (.+?) ~ (.+?) · 열려/.exec(top[0]); assert.ok(from < to, `${from} ${to}`);
    await page.click('[data-testid=handover-closed] summary');
    assert.strictEqual(await page.locator('[data-testid=handover-closed] details li').count(), 5);
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); });
    await page.click('[data-testid=handover-copy]'); await seen('[data-testid=handover-box]');
    const copied = await page.inputValue('[data-testid=handover-box]');
    assert.match(copied, /- 위험 · PACKING.*5번 되풀이/); assert.doesNotMatch(copied, /object Object/);
    // paper says what the copied text says, also with the entry unfolded
    assert.ok(await page.locator('[data-testid=handover-closed] details[open]').isVisible());
    await page.emulateMedia({ media: 'print' }); assert.ok(!(await page.locator('[data-testid=handover-closed] details').isVisible())); await page.emulateMedia({ media: null });
    // more than the page reads: the title, the entry and the copied text say so; and what was unfolded does not stay
    // unfolded under another signal's entry; an old alert keeps the target it was about
    const other = await c.post('/api/v1/admin/targets', { name: '옛 대상' });
    await pool.request().query(`WITH h AS (SELECT TOP (201) ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns a CROSS JOIN sys.all_columns b)
      INSERT alert (dedup_key, signal_id, status, opened_utc, resolved_utc, resolved_reason, note_count)
      SELECT '${big}:${other.id}:m2', ${big}, 'resolved', DATEADD(second, -400 + i, SYSUTCDATETIME()), DATEADD(second, -399 + i, SYSUTCDATETIME()), 'recovered', 0 FROM h ORDER BY i`);
    await page.click('[data-testid=handover-reload]'); await page.locator('[data-testid=handover-closed] h3', { hasText: '200건 넘음' }).waitFor({ timeout: 10000 });
    const cut = await page.locator('[data-testid=handover-closed] > ul > li').allInnerTexts();
    assert.strictEqual(cut.length, 1); assert.match(cut[0], /^위험 · COUNTER \(옛 대상\) · 200번 되풀이.* · 읽은 200건 안에서 셈/);
    assert.strictEqual(await page.locator('[data-testid=handover-closed] details[open]').count(), 0);
    await page.click('[data-testid=handover-copy]'); await seen('[data-testid=handover-box]');
    assert.match(await page.inputValue('[data-testid=handover-box]'), /200건 넘음\(번호가 큰 200건만\)[\s\S]*읽은 200건 안에서 셈/);
    const oldId = (await pool.request().query("SELECT MAX(id) AS id FROM alert")).recordset[0].id;
    assert.strictEqual((await c.get(`/api/v1/alerts/${oldId}`)).target_name, '옛 대상');
    // two more old targets on one page: the largest number a target can have, and one that is gone
    await pool.request().query(`SET IDENTITY_INSERT target ON; INSERT target (id, name) VALUES (2147483647, N'끝 번호 대상'); SET IDENTITY_INSERT target OFF;
      INSERT alert (dedup_key, signal_id, status, opened_utc, resolved_utc, resolved_reason, note_count) SELECT x.k, ${big}, 'resolved', SYSUTCDATETIME(), SYSUTCDATETIME(), 'recovered', 0 FROM (VALUES ('${big}:2147483647:m2'), ('${big}:1999999999:m2'), ('${big}:9999999999:m2')) x(k)`);
    const named = Object.fromEntries((await c.get('/api/v1/alerts?status=resolved&limit=4')).map(a => [a.dedup_key.split(':')[1], a.target_name]));
    assert.deepStrictEqual([named[2147483647], named[1999999999], named[other.id], named[9999999999]], ['끝 번호 대상', '#1999999999', '옛 대상', '포장 라인 3호기 제어 서버'], 'a number no target can have: not a key of ours');
    const row0 = (await c.get('/api/v1/alerts?status=resolved&limit=1'))[0]; assert.ok(!('target_now' in row0));

    // --- the wall at 1920 px, two lists side by side: letters that are read from a distance, and nothing leaves its cell
    await c.post('/api/v1/admin/boards', { uid: 'w-two', kind: 'board', title: 't', definition_json: { widgets: [{ id: 'a', kind: 'signal_table', w: 6 }, { id: 'b', kind: 'problem_list', w: 6 }] } });
    await c.post('/api/v1/admin/users', { login: 'wall8', role: 'wall', password: 'wall-password-1234', wall_board_uid: 'w-two' });
    const wall = await loggedInPage(browser, app.base, 'wall8', 'wall-password-1234');
    // (somebody signed in with their own account also sees the state under a maintenance there, a wall account does not)
    // and once more with far more signals than fit: they are cut and counted, nothing runs out of its box
    for (const many of [false, true]) {
    if (many) for (let i = 0; i < 60; i++) await mk(`벽에 다 들어가지 않는 신호 ${i}`, '%', 'red', i, null);
    for (const [who, w, h, px] of [[wall, 1920, 1080, 18], [page, 1920, 1080, 18], [wall, 1366, 768, 16], [page, 1366, 768, 16], [page, 3840, 2160, 28]]) {
      await who.setViewportSize({ width: w, height: h }); await who.goto('about:blank'); await who.goto(`${app.base}/${who === page ? '#/wall/w-two' : ''}`);
      await who.locator(`[data-testid=wall] ${many ? '[data-testid=list-left]' : who === page ? '.raw-state' : 'tbody tr'}`).first().waitFor({ timeout: 10000 }); await who.locator('[data-testid=wall] [data-testid=problems] tbody tr').first().waitFor({ timeout: 10000 });
      if (many) await who.locator('[data-testid=wall] [data-testid=list-left]').nth(1).waitFor({ timeout: 20000 });   // (the summary and the signal list are read apart)
      const m = await who.evaluate(() => ({ px: parseFloat(getComputedStyle(document.querySelector('.wall td')).fontSize),
        out: [...document.querySelectorAll('.wall td, .wall th')].filter(e => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().right > e.getBoundingClientRect().right + 1; }).map(e => e.textContent),
        boxes: [...document.querySelectorAll('.wall .widget, .wall .scroll')].filter(e => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().bottom > document.querySelector('.wall-body').getBoundingClientRect().bottom + 1).map(e => [e.className, e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight]),
        cut: document.querySelectorAll('.wall [data-testid=list-left]').length }));
      assert.ok(m.px >= px, `${w}: ${m.px}px`); assert.deepStrictEqual([m.out, m.boxes], [[], []], String(w)); if (many) assert.ok(m.cut >= 2, `${w}: what does not fit is counted`);
    }
    }
    await wall.context().close();
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
