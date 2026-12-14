'use strict';
// T-SELF: (1) collection loop stops while the web server stays up -> the browser shows 「데이터가 멈춤」 and clears it on restart.
// (2) the process is killed and started again (the Windows Task Scheduler's job; simulated here by a respawn)
// -> restart_count + 1 and a plat_heartbeat_gap transition on the platform self signal.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { sql, skipNoDb, freshDb, startApp, client, sleep, runtimeLogin, ADMIN_PW } = require('./helpers');
const { skipNoBrowser, ensureBuilt, launch, loggedInPage, ROOT } = require('./browser');
const { markStopped } = require('../src/server/db');

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms, what) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout: ${what}`); await sleep(200); } };

test('T-SELF: stale band, restart count and heartbeat gap', { skip: skipNoDb || skipNoBrowser, timeout: 120e3 }, async t => {
  ensureBuilt();
  const pool = await freshDb('self');
  await pool.request().query("UPDATE setting SET value = '8' WHERE [key] = 'self_stale_s'; UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");
  const browser = await launch();
  t.diagnostic(`browser ${browser.version()}`);
  let child = null; let app = null;
  try {
    // (1) loop stopped, API alive
    app = await startApp(pool);
    app.engine.start();
    const page = await loggedInPage(browser, app.base, 'admin', ADMIN_PW);
    await page.goto(`${app.base}/#/board/t1-summary`);
    await page.waitForSelector('nav');
    await sleep(3000);
    assert.strictEqual(await page.locator('[data-testid=stale-band]').count(), 0, 'no band while the loop runs');
    app.engine.stop();
    const band = page.locator('[data-testid=stale-band]');
    await band.waitFor({ timeout: 25000 });
    const bandText = await band.innerText();
    t.diagnostic(`loop stopped -> band "${bandText}"`);
    assert.match(bandText, /^수집이 멈췄습니다 — 마지막 사이클 \d\d:\d\d:\d\d$/);
    app.engine.start();
    await band.waitFor({ state: 'detached', timeout: 25000 });
    t.diagnostic('loop restarted -> band gone');
    app.engine.stop();
    await page.context().close();
    await app.close(); app = null;
    await markStopped(pool);   // as the real shutdown does: otherwise its fresh heartbeat refuses the next start (instance_running)

    // (2) kill and respawn the built server
    const lastRc = (await pool.request().query('SELECT TOP (1) restart_count FROM heartbeat ORDER BY id DESC')).recordset[0].restart_count;
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-self-'));
    const rt = await runtimeLogin('self', 'mmp_t_self');   // the server refuses a privileged login (S-25)
    const env = { PATH: process.env.PATH, ...rt.env, MMP_LOG_DIR: logDir, MMP_RUN_DIR: path.join(logDir, 'run') };
    const run = async () => {
      const port = await freePort();
      const t = new Date();
      child = spawn(process.execPath, [path.join(ROOT, 'dist/server.cjs')], { env: { ...env, MMP_PORT: String(port) }, stdio: 'ignore' });
      const hb = await until(async () => (await pool.request().input('t', sql.DateTime2(3), t).query('SELECT TOP (1) restart_count, process_start_utc FROM heartbeat WHERE process_start_utc >= @t ORDER BY id DESC')).recordset[0], 30000, 'first heartbeat');
      return { port, t, rc: hb.restart_count };
    };
    const first = await run();
    assert.strictEqual(first.rc, lastRc + 1);
    child.kill('SIGKILL');
    await new Promise(r => child.once('exit', r));
    await sleep(13000);                          // longer than self_stale_s and than the crash window (2 cycles + 10 s)
    const second = await run();
    assert.strictEqual(second.rc, first.rc + 1, 'restart_count increments');
    const self = (await pool.request().query("SELECT s.id FROM signal s JOIN signal_category c ON c.id = s.category_id WHERE c.code = 'platform' AND s.metric = 'self'")).recordset[0].id;
    const gap = (await pool.request().input('s', self).input('t', sql.DateTime2(3), second.t)
      .query("SELECT to_state, value FROM state_transition WHERE signal_id = @s AND reason_code = 'plat_heartbeat_gap' AND at_utc >= @t")).recordset;
    assert.strictEqual(gap.length, 1, 'heartbeat gap recorded on the self signal');
    assert.strictEqual(gap[0].to_state, 'red');
    assert.ok(gap[0].value >= 9, `gap ${gap[0].value} s`);
    t.diagnostic(`SIGKILL + respawn: restart_count ${first.rc} -> ${second.rc} · plat_heartbeat_gap ${gap[0].to_state} ${gap[0].value} s`);
    const c = await client(`http://127.0.0.1:${second.port}`);
    assert.strictEqual((await c.get('/api/v1/summary')).platform.restart_count, second.rc);
  } finally {
    if (child && child.exitCode == null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
    if (app) await app.close();
    await browser.close(); await pool.close();
  }
});
