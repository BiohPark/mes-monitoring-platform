'use strict';
// S-27 natural exit. Runs WITHOUT --test-force-exit (npm test runs this folder separately): a timer, socket or pool left
// open by the test or by the server shows up as a hang here instead of being hidden.
// The built server runs as the runtime login with a collection hanging in flight; a stop file for its run id must end it
// with exit code 0 on its own (no shutdown_timeout), without recording the cancelled collection as a failure.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sql, skipNoDb, freshDb, runtimeLogin, spawnEms, sleep } = require('../helpers');
const { ensureBuilt } = require('../browser');
const runOf = dir => { const f = fs.readdirSync(dir).filter(x => /^run\.[0-9a-f]{32}\.json$/.test(x)); assert.strictEqual(f.length, 1, f.join(',')); return JSON.parse(fs.readFileSync(path.join(dir, f[0]), 'utf8')); };
const { createFakeTarget } = require('../../tools/fake-target');

test('Stop file: in-flight collection cancelled, clean exit 0, stale stop files ignored; SIGTERM the same', { skip: skipNoDb, timeout: 120e3 }, async () => {
  ensureBuilt();
  const sa = await freshDb('exit');
  const rt = await runtimeLogin('exit', 'ems_t_exit');
  const hang = createFakeTarget(); hang.setMode('hang'); const hp = await hang.listen();
  const ok = createFakeTarget(); const op = await ok.listen();
  const children = [];
  try {
    await sa.request().query("UPDATE setting SET value = '1' WHERE [key] = 'cycle_s'");
    const cat = (await sa.request().query("SELECT id FROM signal_category WHERE code = 'app'")).recordset[0].id;
    const mk = async (name, port, timeout) => {
      const tid = (await sa.request().query(`INSERT target (name) OUTPUT inserted.id VALUES (N't-${name}')`)).recordset[0].id;
      const src = (await sa.request().input('c', sql.NVarChar(sql.MAX), JSON.stringify({ url: `http://127.0.0.1:${port}/health` })).input('t', sql.Int, timeout)
        .query(`INSERT source (source_type, path, name, config_json, interval_s, timeout_ms, max_rows, max_bytes) OUTPUT inserted.id VALUES ('http_check', 'agentless', N'${name}', @c, 1, @t, 100, 1048576)`)).recordset[0].id;
      return (await sa.request().input('c', sql.Int, cat).input('t', sql.Int, tid).input('s', sql.Int, src)
        .query(`INSERT signal (name, category_id, target_id, metric, source_id) OUTPUT inserted.id VALUES (N'${name}', @c, @t, 'up', @s)`)).recordset[0].id;
    };
    const hangSig = await mk('exit-hang', hp, 20000);
    const okSig = await mk('exit-ok', op, 2000);

    // a stop file left by an earlier run must not stop this one
    const p = spawnEms({ ...rt.env, EMS_PORT: '0' }); children.push(p);
    fs.mkdirSync(p.runDir, { recursive: true });
    fs.writeFileSync(path.join(p.runDir, 'stop.0123456789abcdef0123456789abcdef'), '');
    const ready = await p.wait('ready', 30000);
    assert.ok(p.events.some(e => e.event === 'stop_ignored_stale'));
    const run = runOf(p.runDir);
    assert.strictEqual(run.run_id, ready.run_id);
    // a second start in the same run folder is refused by the database and leaves the running one's file alone
    const twin = spawnEms({ ...rt.env, EMS_PORT: '0', EMS_RUN_DIR: p.runDir }); children.push(twin);
    await twin.wait('instance_running', 30000);
    assert.strictEqual(await twin.exited, 3);
    assert.strictEqual(runOf(p.runDir).run_id, run.run_id, 'the running platform keeps its run file');

    // work in progress: the hanging request is open and the good signal has been saved at least twice
    for (let i = 0; i < 100 && !(hang.hits > 0 && (await sa.request().input('s', sql.Int, okSig).query('SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = @s')).recordset[0].n >= 2); i++) await sleep(100);
    assert.ok(hang.hits > 0, 'the hanging collection is in flight');
    assert.ok((await sa.request().input('s', sql.Int, okSig).query('SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = @s')).recordset[0].n >= 2, 'collection is running');
    await sleep(1200);   // let the next cycles start, so the stop can land while one is running

    const asked = Date.now();
    fs.writeFileSync(path.join(p.runDir, `stop.${run.run_id}`), '');
    const code = await p.exited;
    const took = Date.now() - asked;
    assert.strictEqual(code, 0, p.events.map(e => e.event).join(','));
    assert.ok(took < 10000, `stopped in ${took} ms`);
    const done = p.events.find(e => e.event === 'shutdown_complete');
    assert.ok(done && done.reason === 'stop_file');
    assert.ok(!p.events.some(e => e.event === 'shutdown_timeout' || e.event === 'cycle_failed' || e.event === 'signal_eval_failed'));
    assert.deepStrictEqual(fs.readdirSync(p.runDir), [], 'the run file and the stop file are removed');
    // the cancelled collection is not recorded as a failure (its timeout is 20 s, the stop came long before): a cancelled
    // HTTP call would read as http_timeout, a dropped adapter as plat_adapter_error (overrun skips are expected)
    const failed = (await sa.request().input('s', sql.Int, hangSig).query("SELECT COUNT(*) AS n FROM sample_raw WHERE signal_id = @s AND reason_code IN ('http_timeout', 'plat_adapter_error')")).recordset[0].n;
    assert.strictEqual(failed, 0);
    // nothing half-written: every state change of the good signal has its transition
    const st = (await sa.request().input('s', sql.Int, okSig).query('SELECT state FROM signal_state WHERE signal_id = @s')).recordset[0];
    const last = (await sa.request().input('s', sql.Int, okSig).query('SELECT TOP (1) to_state FROM state_transition WHERE signal_id = @s ORDER BY id DESC')).recordset[0];
    assert.strictEqual(last && last.to_state, st.state);

    // a stop while the database is still unreachable (connect keeps retrying) ends at once, exit 0
    const u = spawnEms({ ...rt.env, EMS_DB_PORT: '9', EMS_PORT: '0' }); children.push(u);
    await u.wait('db_connect_failed', 30000);
    const urun = runOf(u.runDir);
    fs.writeFileSync(path.join(u.runDir, `stop.${urun.run_id}`), '');
    assert.strictEqual(await u.exited, 0);
    assert.ok(u.events.some(e => e.event === 'shutdown_complete'));

    // SIGTERM (console, tests, non-Windows) takes the same path
    const q = spawnEms({ ...rt.env, EMS_PORT: '0' }); children.push(q);
    await q.wait('ready', 30000);
    q.child.kill('SIGTERM');
    assert.strictEqual(await q.exited, 0);
    assert.strictEqual(q.events.find(e => e.event === 'shutdown_complete').reason, 'SIGTERM');
  } finally {
    for (const c of children) await c.kill();
    await hang.close(); await ok.close(); await sa.close();
  }
});
