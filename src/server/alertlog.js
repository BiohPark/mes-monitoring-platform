'use strict';
// The alert file of the log channel: one JSON line per notification, rotated by size (S-34).
// When the file has reached max_bytes, alerts.log -> alerts.log.1 -> ... -> alerts.log.<keep> (the oldest is removed) and
// the line goes to a new file; a line is never split. A rename that fails (on Windows another process may hold the
// file open) is not a lost notification and costs no old file: the line is appended to the file as it is and the
// rotation is tried again at the next write.
// A write that fails half way (disk full) is taken back: the file is cut to where it was, so the retry does not follow
// half a line. A file that ends without a line end all the same (a run that died while writing) gets one first: the
// torn line stays a line of its own and the new one is whole.
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;

const DEFAULTS = { file: 'alerts.log', max_bytes: 10 * 1048576, keep: 5 };
const LIMITS = { max_bytes: [1048576, 1073741824], keep: [1, 50] };
// a name inside the log folder: no path, not the platform's own log, no staging name, no name a rotation gives its old
// files (alerts.log.1: another channel's rotation would remove it), nothing Windows treats as a device
const fileNameOk = n => typeof n === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(n) && !n.startsWith('.') && !n.endsWith('.')
  && !/^ems\.log(\.|$)/i.test(n) && !/\.rotating$/i.test(n) && !/\.\d+$/.test(n) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(n);
const intIn = (v, [lo, hi], d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
// what a channel row means (a row written around the API still gets sane values)
function settingsOf(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const ok = fileNameOk;
  const base = path.win32.basename(String(c.file || ''));   // the last part, whichever separator was used
  const name = ok(c.file) ? c.file : ok(base) ? base : DEFAULTS.file;
  return { file: name, max_bytes: intIn(c.max_bytes, LIMITS.max_bytes, DEFAULTS.max_bytes), keep: intIn(c.keep, LIMITS.keep, DEFAULTS.keep) };
}

// The live file is moved aside first (alerts.log -> alerts.log.rotating). Only when that worked are the old files
// shifted: a live file that cannot be renamed fails here before anything is touched, however often it is tried.
// Shifting stops at the first free number, so a retry after a failure half way (an old file held open) moves only what
// still has to move — the oldest file is removed once, when every number is taken, never again on a retry.
// A staging file left behind (a failure half way, a run that died) is finished first, at the next write.
const exists = async (io, p) => { try { await io.stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
async function shiftIn(file, keep, io) {
  let gap = 1;
  while (gap <= keep && await exists(io, `${file}.${gap}`)) gap++;
  if (gap > keep) { await io.rm(`${file}.${keep}`, { force: true }); gap = keep; }
  for (let i = gap - 1; i >= 1; i--) await io.rename(`${file}.${i}`, `${file}.${i + 1}`);
  await io.rename(`${file}.rotating`, `${file}.1`);
}
// full: the live file has reached its size (otherwise only a staging file left behind is finished)
async function rotate(file, keep, io = fsp, full = true) {
  if (await exists(io, `${file}.rotating`)) await shiftIn(file, keep, io);
  if (!full) return;
  await io.rename(file, `${file}.rotating`);
  await shiftIn(file, keep, io);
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
    const full = size >= c.max_bytes;
    if (full || await exists(io, `${file}.rotating`).catch(() => false)) {
      try { await rotate(file, c.keep, io, full); } catch (e) {
        if (now() - warned >= 60000) { warned = now(); log({ event: 'alert_log_rotate_failed', code: e.code || e.name }); }
      }
    }
    const text = line.endsWith('\n') ? line : line + '\n';
    const fh = await io.open(file, 'a+');
    try {
      const at = (await fh.stat()).size;
      let lead = '';
      if (at > 0) { const b = Buffer.alloc(1); await fh.read(b, 0, 1, at - 1); if (b[0] !== 10) lead = '\n'; }
      try { await fh.appendFile(lead + text); } catch (e) { await fh.truncate(at).catch(() => {}); throw e; }
    } finally { await fh.close().catch(() => {}); }
  };
}

module.exports = { createAlertLog, settingsOf, rotate, fileNameOk, DEFAULTS, LIMITS };
