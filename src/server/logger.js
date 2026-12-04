'use strict';
// Platform log: JSON lines to stdout and a size-rotated file. Callers pass codes, never error messages or secrets.
const fs = require('node:fs');
const path = require('node:path');

function createLogger({ dir, file = 'ems.log', maxBytes = 5 * 1048576, keep = 5, stdout = true } = {}) {
  let size = 0; let p = null;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    p = path.join(dir, file);
    try { size = fs.statSync(p).size; } catch { size = 0; }
  }
  function rotate() {
    for (let i = keep - 1; i >= 1; i--) { try { fs.renameSync(`${p}.${i}`, `${p}.${i + 1}`); } catch { /* missing */ } }
    try { fs.renameSync(p, `${p}.1`); } catch { /* missing */ }
    size = 0;
  }
  return function log(obj) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n';
    if (stdout) process.stdout.write(line);
    if (!p) return;
    if (size + line.length > maxBytes) rotate();
    try { fs.appendFileSync(p, line); size += line.length; } catch { /* logging must never stop the platform */ }
  };
}

module.exports = { createLogger };
