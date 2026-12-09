'use strict';
// Platform log: JSON lines to stdout and a size-rotated file. Callers pass codes, never error messages or secrets.
const fs = require('node:fs');
const path = require('node:path');

function createLogger({ dir, file = 'ems.log', maxBytes = 5 * 1048576, keep = 5, stdout = true } = {}) {
  let size = 0; let p = null;
  if (dir) {
    // a log folder that cannot be made: stdout only (the start goes on; diagnostics report the folder as not writable)
    try { fs.mkdirSync(dir, { recursive: true }); p = path.join(dir, file); } catch { p = null; }
  }
  if (p) {
    try { size = fs.statSync(p).size; } catch { size = 0; }
  }
  function rotate() {
    for (let i = keep - 1; i >= 1; i--) { try { fs.renameSync(`${p}.${i}`, `${p}.${i + 1}`); } catch { /* missing */ } }
    try { fs.renameSync(p, `${p}.1`); } catch { /* missing */ }
    size = 0;
  }
  // the last events stay in memory for the diagnostics page (the same fields as the file: names and codes, never messages)
  const recent = [];
  function log(obj) {
    const o = { at: new Date().toISOString(), ...obj };
    recent.push(o); if (recent.length > RECENT) recent.shift();
    const line = JSON.stringify(o) + '\n';
    if (stdout) process.stdout.write(line);
    if (!p) return;
    if (size + line.length > maxBytes) rotate();
    try { fs.appendFileSync(p, line); size += line.length; } catch { /* logging must never stop the platform */ }
  }
  log.recent = () => recent.slice();
  log.file = p;
  return log;
}
const RECENT = 300;

module.exports = { createLogger };
