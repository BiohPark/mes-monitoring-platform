'use strict';
// S-27: graceful stop on Windows. Task Scheduler's Stop-ScheduledTask kills the process (no SIGTERM), so an operator
// (ops/stop.ps1) asks for a stop by creating <run dir>/stop.<run_id>, the id read from run.json. run.json is written
// (atomically) at start, before the database is reached, so a stop also works while EMS still waits for its database.
// Stop files of earlier runs are removed at start: a request meant for one run can never stop the next one.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createControl({ dir, log = () => {}, pollMs = 1000, onStop }) {
  fs.mkdirSync(dir, { recursive: true });
  const runId = crypto.randomBytes(16).toString('hex');
  const runFile = path.join(dir, 'run.json');
  const stopFile = path.join(dir, `stop.${runId}`);
  const rm = f => { try { fs.unlinkSync(f); } catch { /* already gone */ } };
  for (const f of fs.readdirSync(dir)) if (/^stop\./.test(f)) { rm(path.join(dir, f)); log({ event: 'stop_ignored_stale' }); }
  const tmp = `${runFile}.${runId}.tmp`;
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
    // after a clean stop: remove this run's files (run.json only if it is still ours)
    clear() {
      clearInterval(timer); rm(stopFile);
      try { if (JSON.parse(fs.readFileSync(runFile, 'utf8')).run_id === runId) rm(runFile); } catch { /* gone or replaced */ }
    },
  };
}

module.exports = { createControl };
