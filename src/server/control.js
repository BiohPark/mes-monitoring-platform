'use strict';
// S-27: graceful stop on Windows. Task Scheduler's Stop-ScheduledTask kills the process (no SIGTERM), so an operator
// (ops/stop.ps1) asks for a stop by creating <run dir>/stop.<run_id>, the id read from <run dir>/run.<run_id>.json.
// That file is written (atomically) at start, before the database is reached, so a stop also works while EMS still waits
// for its database. Each process has its own file: a second start (refused later by the database locks) never overwrites
// the running one's. At start, files of processes that are gone and stop files without a live run are removed, so a request
// meant for one run can never stop the next one.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function createControl({ dir, log = () => {}, pollMs = 1000, onStop }) {
  fs.mkdirSync(dir, { recursive: true });
  const runId = crypto.randomBytes(16).toString('hex');
  const runFile = path.join(dir, `run.${runId}.json`);
  const stopFile = path.join(dir, `stop.${runId}`);
  const rm = f => { try { fs.unlinkSync(f); } catch { /* already gone */ } };
  const live = new Set();
  for (const f of fs.readdirSync(dir)) {
    const m = /^run\.(?:([0-9a-f]{32})\.)?json$/.exec(f);
    if (!m) continue;
    let pid = null; try { pid = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).pid; } catch { /* unreadable: stale */ }
    if (m[1] && Number.isInteger(pid) && alive(pid)) live.add(m[1]); else rm(path.join(dir, f));   // run.json: from before per-run files
  }
  for (const f of fs.readdirSync(dir)) {
    const m = /^stop\.(.*)$/.exec(f);
    if (m && !live.has(m[1])) { rm(path.join(dir, f)); log({ event: 'stop_ignored_stale' }); }
  }
  const tmp = `${runFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ run_id: runId, pid: process.pid, started_utc: new Date().toISOString() }) + '\n');
  fs.renameSync(tmp, runFile);
  let fired = false;
  const timer = setInterval(() => {
    if (fired || !fs.existsSync(stopFile)) return;
    fired = true; clearInterval(timer);
    onStop('stop_file');
  }, pollMs);
  return {
    runId, runFile, stopFile,
    // after a stop or a refused start: remove this run's files only
    clear() { clearInterval(timer); rm(stopFile); rm(runFile); },
  };
}

module.exports = { createControl };
