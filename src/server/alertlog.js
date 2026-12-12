'use strict';
// The alert file of the log channel: one JSON line per notification, rotated by size (S-34).
// When the file has reached max_bytes, alerts.log -> alerts.log.1 -> ... -> alerts.log.<keep> (the oldest is removed) and
// the line goes to a new file; a line is never split. A rename that fails (on Windows another process may hold the
// file open) is not a lost notification and costs no old file: the line is appended to the file as it is and the
// rotation is tried again at the next write.
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;

const DEFAULTS = { file: 'alerts.log', max_bytes: 10 * 1048576, keep: 5 };
const LIMITS = { max_bytes: [1048576, 1073741824], keep: [1, 50] };
const intIn = (v, [lo, hi], d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
// what a channel row means (a row written around the API still gets sane values)
function settingsOf(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const ok = n => typeof n === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(n) && !n.startsWith('.');
  const base = path.win32.basename(String(c.file || ''));   // the last part, whichever separator was used
  const name = ok(c.file) ? c.file : ok(base) ? base : DEFAULTS.file;
  return { file: name, max_bytes: intIn(c.max_bytes, LIMITS.max_bytes, DEFAULTS.max_bytes), keep: intIn(c.keep, LIMITS.keep, DEFAULTS.keep) };
}

// The live file is moved aside first (alerts.log -> alerts.log.rotating). Only when that worked are the old files
// shifted: a live file that cannot be renamed fails here before anything is removed, however often it is tried.
// A staging file left by a run that died in between is finished first.
async function rotate(file, keep, io = fsp) {
  const staging = `${file}.rotating`;
  const exists = async p => { try { await io.stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const shiftIn = async () => {
    await io.rm(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      try { await io.rename(`${file}.${i}`, `${file}.${i + 1}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await io.rename(staging, `${file}.1`);
  };
  if (await exists(staging)) await shiftIn();
  await io.rename(file, staging);
  await shiftIn();
}

// createAlertLog({ logDir, log, io, now }) -> append(cfg, line): resolves when the line is in the file. One writer at a
// time is the caller's business (the sender works through its queue one row at a time).
function createAlertLog({ logDir, log = () => {}, io = fsp, now = () => Date.now() }) {
  let warned = -Infinity;
  return async function append(cfg, line) {
    const c = settingsOf(cfg);
    const file = path.join(logDir, c.file);
    await io.mkdir(logDir, { recursive: true });
    let size = 0;
    try { size = (await io.stat(file)).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (size >= c.max_bytes) {
      try { await rotate(file, c.keep, io); } catch (e) {
        if (now() - warned >= 60000) { warned = now(); log({ event: 'alert_log_rotate_failed', code: e.code || e.name }); }
      }
    }
    await io.appendFile(file, line.endsWith('\n') ? line : line + '\n');
  };
}

module.exports = { createAlertLog, settingsOf, rotate, DEFAULTS, LIMITS };
