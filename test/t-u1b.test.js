'use strict';
// U1b: the signal detail chart in a real browser — what is drawn (not only that an <svg> exists), ranges in the URL,
// a refresh that keeps the picture, late answers, a narrow screen, the service filter.
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, client, catIds, ADMIN_PW, sleep, sql } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const MIN = 60e3; const HOUR = 3600e3;

test('U1b: values, thresholds, state band, sample gaps; ranges; refresh keeps the picture; narrow screen', { skip: skipNoDb || skipNoBrowser, timeout: 240e3 }, async () => {
  ensureBuilt();
  const pool = await freshDb('u1b');
  const app = await startApp(pool);   // the engine is not started: the data stays as written here
  const browser = await launch();
  let hold = false; let page;
  try {
    const c = await client(app.base);
    const cats = await catIds(c);
    const grp = await c.post('/api/v1/admin/service_groups', { name: 'svc-line-a' });
    const mk = async (name, extra = {}) => {
      const tg = await c.post('/api/v1/admin/targets', { name: `tg-${name}` });
      return c.post('/api/v1/admin/signals', { name, category_id: cats.app, target_id: tg.id, metric: 'cpu', unit: '%', ...extra });
    };
    const a = await mk('chart-a', { service_group_id: grp.id }); const b = await mk('chart-b'); const off = await mk('chart-off');
    await c.post('/api/v1/admin/policies', { signal_id: a.id, direction: 'high', amber_on: 80, red_on: 500, enter_n: 1, exit_n: 1 });
    const now = Date.now(); const at = ms => new Date(ms);
    // raw: every 30 s through the last 50 minutes, silent from -30 to -12 min (stale is 300 s), one failed sample at -5 min, a peak of 90
    const raw = [];
    for (let t = now - 50 * MIN; t < now - 20e3; t += 30e3) {
      if (t > now - 30 * MIN && t < now - 12 * MIN) continue;
      const fail = Math.abs(t - (now - 5 * MIN)) < 15e3;
      raw.push([t, fail ? null : Math.abs(t - (now - 40 * MIN)) < 15e3 ? 90 : 40 + ((t / 30e3) % 7), fail ? 1 : 0]);
    }
    const tvp = new sql.Table('sample_raw'); tvp.create = false;
    tvp.columns.add('signal_id', sql.Int, { nullable: false }); tvp.columns.add('observed_utc', sql.DateTime2(3), { nullable: false }); tvp.columns.add('generation', sql.Int, { nullable: false });
    tvp.columns.add('config_version', sql.Int, { nullable: false }); tvp.columns.add('value', sql.Float, { nullable: true }); tvp.columns.add('quality', sql.TinyInt, { nullable: false });
    for (const [t, v, q] of raw) tvp.rows.add(a.id, at(t), 1, 1, v, q);
    tvp.rows.add(b.id, at(now - 10 * MIN), 1, 1, 7, 0); tvp.rows.add(b.id, at(now - 9 * MIN), 1, 1, 8, 0);
    await pool.request().bulk(tvp);
    // hourly: the last 6 days, one hour with a spike of 400, one hour without samples
    const h0 = Math.floor(now / HOUR) * HOUR; const hours = [];
    for (let i = 1; i <= 6 * 24; i++) hours.push(`(${a.id}, '${at(h0 - i * HOUR).toISOString().slice(0, 19)}', 1, ${i === 30 ? 0 : 60}, ${i === 30 ? 'NULL' : 3000}, ${i === 30 ? 'NULL' : 40}, ${i === 30 ? 'NULL' : i === 50 ? 400 : 60}, 0, 0, 1)`);
    await pool.request().query(`INSERT sample_hourly (signal_id, hour_utc, config_version, ok_count, value_sum, value_min, value_max, target_fail_count, collector_fail_count, is_final) VALUES ${hours.join(',')};
      UPDATE setting SET value = '${at(h0).toISOString()}' WHERE [key] = 'finalized_before_utc';
      INSERT state_transition (signal_id, from_state, to_state, gray_kind, at_utc, reason_code, kind) VALUES
        (${a.id}, 'gray', 'green', NULL, '${at(now - 3 * 24 * HOUR).toISOString()}', NULL, 'shown'),
        (${a.id}, 'green', 'amber', NULL, '${at(now - 40 * MIN).toISOString()}', 'threshold', 'shown'),
        (${a.id}, 'amber', 'green', NULL, '${at(now - 39 * MIN).toISOString()}', NULL, 'shown'),
        (${b.id}, 'gray', 'red', NULL, '${at(now - 20 * MIN).toISOString()}', NULL, 'shown');
      UPDATE signal SET enabled = 0 WHERE id = ${off.id}`);

    page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    await page.clock.install();
    const seen = (sel, timeout = 10000) => page.locator(sel).first().waitFor({ timeout });
    const hash = () => page.evaluate(() => location.hash);
    const drawn = () => page.evaluate(() => {
      const q = s => document.querySelector(`[data-testid=${s}]`); const d = s => (q(s) ? q(s).getAttribute('d') || '' : '');
      const ch = q('chart');
      return { step: ch.dataset.step, points: Number(ch.dataset.points), moves: (d('chart-line').match(/M/g) || []).length, lineLen: d('chart-line').length, band: [...q('chart-band').querySelectorAll('rect')].map(r => r.dataset.key),
        minmax: d('chart-minmax').length, tf: d('chart-tf').length, elements: ch.querySelectorAll('svg.plot *').length, th: [...ch.querySelectorAll('.th-text')].map(x => x.textContent),
        legend: q('chart-legend').textContent, rule: q('chart-rule') ? q('chart-rule').textContent : '', plotW: ch.querySelector('svg.plot').getBoundingClientRect().width };
    });

    // --- 1. the default range (24 h) falls back to raw here (few samples); what is drawn says what happened
    await page.goto(`${app.base}/#/signals/${a.id}?range=1h`); await seen('[data-testid=chart][data-step=raw] svg.plot');
    const one = await drawn();
    assert.strictEqual(one.points, raw.length);
    assert.ok(one.moves >= 3 && one.lineLen > 200, `the line is broken at the silence and at the failure (${one.moves} pieces)`);
    assert.ok(one.tf > 0, 'the failed sample has its mark');
    assert.deepStrictEqual([...new Set(one.band)].sort(), ['amber', 'gap', 'green'], 'the one-minute Amber is in the band, the silence is laid over it');
    assert.deepStrictEqual(one.th, ['주의 80'], 'the near threshold is a line with its word');
    assert.ok(/80% 이상이면 주의/.test(one.rule) && /위험 기준 500.*위쪽 밖/.test(one.rule), `the far threshold is named, not drawn: ${one.rule}`);
    assert.ok(/표본 없음/.test(one.legend) && /주의/.test(one.legend));
    // keyboard: the chart is focusable and the arrow keys read a point out
    await page.focus('svg.plot'); await page.keyboard.press('End');
    await page.waitForFunction(() => /값 \d/.test(document.querySelector('[data-testid=chart-readout]').textContent));

    // --- 2. ranges are addresses: 7 days is hourly (band + mean), back returns to the hour
    await page.click('[data-testid=range] a:text-is("7일")');
    await seen('[data-testid=chart][data-step=hour] [data-testid=chart-minmax]');
    assert.strictEqual(await hash(), `#/signals/${a.id}?range=7d`);
    const week = await drawn();
    assert.ok(week.points >= 140 && week.minmax > 1000 && week.moves >= 2, `hourly: a band per hour and a mean line broken at the empty hour (${week.moves})`);
    assert.ok(week.band.includes('none') && week.band.includes('green') && week.band.includes('gap'), `no record before the first change, a gap for the empty hours: ${[...new Set(week.band)]}`);
    assert.strictEqual(await page.locator('[data-testid=chart-prov]').count(), 1, 'time after the closed boundary is marked provisional');
    await page.goBack(); await seen('[data-testid=chart][data-step=raw]');
    assert.strictEqual(await hash(), `#/signals/${a.id}?range=1h`);
    assert.strictEqual(await page.locator('[data-testid=range] a[aria-current]').innerText(), '1시간');

    // --- 3. a refresh keeps the picture while the new answers are on their way, then replaces it; a failed one says so
    hold = true; let fail = false; let calls = 0;
    await page.route('**/api/v1/signals/*/series*', async r => { calls++; if (fail) return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }); while (hold) await sleep(50); return r.continue().catch(() => {}); });
    await pool.request().input('s', sql.Int, a.id).input('t', sql.DateTime2(3), at(Date.now() - 5e3)).query('INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, @t, 1, 1, 55, 0)');
    const before = calls;
    await page.clock.fastForward(31e3);   // the 30 s refresh fires once (not far enough for the request time limit of 10 s to pass as well)
    for (let i = 0; i < 100 && calls === before; i++) await sleep(50);
    assert.ok(calls > before, 'the refresh asked again');
    await sleep(300);
    assert.strictEqual((await drawn()).points, raw.length, 'the earlier picture stays while the answer is late');
    hold = false;
    await page.waitForFunction(n => Number(document.querySelector('[data-testid=chart]').dataset.points) === n, raw.length + 1, { timeout: 10000 }).catch(async () => assert.fail(`not replaced: ${(await drawn()).points}`));
    fail = true;
    await page.clock.fastForward(31e3); await seen('[data-testid=chart-stale]');
    assert.ok((await drawn()).lineLen > 200, 'a failed refresh keeps the picture and says so');
    fail = false;
    // a refresh of which only the states fail: the pair on the screen stays one window (values and band of the same answer)
    await page.clock.fastForward(31e3); await page.waitForFunction(() => !document.querySelector('[data-testid=chart-stale]'), null, { timeout: 10000 });
    const pair = await drawn();
    await page.route('**/api/v1/signals/*/states*', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }));
    await pool.request().input('s', sql.Int, a.id).input('t', sql.DateTime2(3), at(Date.now() - 2e3)).query('INSERT sample_raw (signal_id, observed_utc, generation, config_version, value, quality) VALUES (@s, @t, 1, 1, 56, 0)');
    await page.clock.fastForward(31e3); await seen('[data-testid=chart-stale]');
    const kept = await drawn();
    assert.deepStrictEqual([kept.points, kept.band], [pair.points, pair.band], 'new values are not drawn against the earlier band');
    await page.unroute('**/api/v1/signals/*/states*');

    // --- 4. another range starts empty (no picture of the hour under the 30-day heading); a late answer for the range
    //        you left never lands; going straight to another signal shows only that signal
    hold = true;
    await page.click('[data-testid=range] a:text-is("30일")');
    await seen('[data-testid=chart] [role=status]');
    assert.strictEqual(await page.locator('svg.plot').count(), 0, 'no earlier picture under a new range');
    // back to the hour while the 30-day answer is still out: empty again, not the picture that was there before
    await page.goBack(); await sleep(200);
    assert.deepStrictEqual([await hash(), await page.locator('svg.plot').count()], [`#/signals/${a.id}?range=1h`, 0]);
    await page.evaluate(h => { location.hash = h; }, `#/signals/${b.id}?range=1h`);
    await sleep(200); assert.strictEqual(await page.locator('svg.plot').count(), 0);
    hold = false;
    await page.waitForFunction(() => { const e = document.querySelector('[data-testid=chart]'); return e && e.dataset.points === '2'; }, null, { timeout: 10000 });
    await sleep(500);
    assert.strictEqual((await drawn()).points, 2, 'the late 30-day answer of the other signal did not land');
    assert.deepStrictEqual([...new Set((await drawn()).band)].sort(), ['gap', 'none', 'red']);
    assert.ok(/chart-b/.test(await page.locator('main h1').innerText()));
    await page.unroute('**/api/v1/signals/*/series*');

    // --- 5. a signal that is switched off still has its page; one that does not exist says so
    await page.evaluate(h => { location.hash = h; }, `#/signals/${off.id}`); await seen('[data-testid=signal-off]');
    assert.ok(/chart-off/.test(await page.locator('[data-testid=signal-head]').innerText()));
    await page.evaluate(() => { location.hash = '#/signals/987654'; }); await seen('[role=alert]:has-text("987654")');

    // --- 6. 320 px: no page-wide scroll, the chart fits, the number of drawn elements is bounded
    await page.setViewportSize({ width: 320, height: 800 });
    await page.evaluate(h => { location.hash = h; }, `#/signals/${a.id}?range=7d`); await seen('[data-testid=chart][data-step=hour] [data-testid=chart-minmax]');
    await sleep(300);
    const narrow = await drawn(); const sw = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(sw.sw <= sw.cw, `no page-wide scroll (${sw.sw} > ${sw.cw})`);
    assert.ok(narrow.plotW <= 320, `the chart fits its box (${narrow.plotW})`);
    assert.ok(narrow.elements < 400 && narrow.minmax > 500, `${narrow.elements} elements for ${narrow.points} points`);
    await page.setViewportSize({ width: 1280, height: 800 });

    // --- 7. the signal list filters by service
    {
      await page.evaluate(() => { location.hash = '#/signals'; }); await seen('[data-testid=signals-count]');
      await page.selectOption('[data-testid=svc-filter]', String(grp.id));
      await page.waitForFunction(g => location.hash === `#/signals?svc=${g}`, grp.id);
      assert.deepStrictEqual(await page.locator('main tbody tr td:nth-child(2) a').allInnerTexts(), ['chart-a']);
      await page.selectOption('[data-testid=svc-filter]', 'none');
      assert.deepStrictEqual((await page.locator('main tbody tr td:nth-child(2) a').allInnerTexts()).sort(), ['chart-b'], 'signals without a service (the platform\'s own is no service\'s to have)');
    }
    await sleep(200);
    assert.deepStrictEqual(await page.evaluate(() => window.__mmp.fetches.size), 0, 'nothing left in flight');
  } finally { hold = false; await browser.close(); await app.close(); await pool.close(); }
});
