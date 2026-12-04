'use strict';
// T-TIMER: open and close the wall display N times. Timers and in-flight fetches go back to the baseline and
// the JS heap growth stays under a bound (after forced GC).
const test = require('node:test');
const assert = require('node:assert');
const { skipNoDb, freshDb, startApp, ADMIN_PW, sleep } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage } = require('./browser');

const N = 25;
const HEAP_LIMIT = 3 * 1024 * 1024;

test('T-TIMER: no timer, fetch or memory left behind by the wall display', { skip: skipNoDb || skipNoBrowser, timeout: 180e3 }, async t => {
  ensureBuilt();
  const pool = await freshDb('timer');
  const app = await startApp(pool);
  const browser = await launch();
  t.diagnostic(`browser ${browser.version()}`);
  try {
    app.engine.start();
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    const cdp = await page.context().newCDPSession(page);
    const heap = async () => { await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage'); return (await cdp.send('Runtime.getHeapUsage')).usedSize; };
    const counts = () => page.evaluate(() => ({ timers: window.__ems.timers.size, fetches: window.__ems.fetches.size }));
    const toAdmin = async () => {
      await page.evaluate(() => { location.hash = '#/admin'; });
      await page.waitForFunction(() => !document.querySelector('[data-testid=wall]') && document.querySelector('nav'));
    };
    const toWall = async () => {
      await page.evaluate(() => { location.hash = '#/wall/wall-rotate'; });
      await page.waitForSelector('[data-testid=wall] .tiles, [data-testid=wall] table, [data-testid=wall] section', { timeout: 10000 });
    };
    await page.goto(`${app.base}/#/admin`);
    await page.waitForSelector('nav');
    for (let i = 0; i < 3; i++) { await toWall(); await toAdmin(); }   // warm-up (code paths, caches)
    await sleep(500);
    const base = await counts();
    const heap0 = await heap();

    let wallTimers = 0;
    for (let i = 0; i < N; i++) {
      await toWall();
      wallTimers = Math.max(wallTimers, (await counts()).timers);
      await toAdmin();
    }
    assert.ok(wallTimers > base.timers, `the wall adds its own timers while open (${wallTimers} > ${base.timers})`);
    await sleep(500);
    const after = await counts();
    assert.strictEqual(after.timers, base.timers, `timers back to baseline after ${N} open/close`);
    assert.ok(after.fetches <= base.fetches, `no fetch left in flight (${after.fetches})`);
    const growth = (await heap()) - heap0;
    t.diagnostic(`open/close ${N}x · timers base ${base.timers} / wall max ${wallTimers} / after ${after.timers} · fetches base ${base.fetches} / after ${after.fetches} · heap growth ${Math.round(growth / 1024)} KiB (limit ${HEAP_LIMIT / 1024})`);
    assert.ok(growth < HEAP_LIMIT, `heap growth ${Math.round(growth / 1024)} KiB < ${HEAP_LIMIT / 1024} KiB`);
  } finally { await browser.close(); await app.close(); await pool.close(); }
});
