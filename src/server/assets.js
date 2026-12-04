'use strict';
// Static web assets: embedded as SEA assets in the single executable, read from dist/web in development.
const path = require('node:path');
const fs = require('node:fs');

let sea = null;
try { sea = require('node:sea'); } catch { sea = null; }
const inSea = !!(sea && sea.isSea());

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
const cache = new Map();

function readAsset(name) {
  if (cache.has(name)) return cache.get(name);
  let buf = null;
  if (inSea) {
    try { buf = Buffer.from(sea.getAsset(`web/${name}`)); } catch { buf = null; }
  } else {
    const p = path.join(__dirname, 'web', name);
    if (fs.existsSync(p)) buf = fs.readFileSync(p);
  }
  if (buf) cache.set(name, buf);
  return buf;
}

const typeOf = name => TYPES[path.extname(name)] || 'application/octet-stream';
module.exports = { readAsset, typeOf, inSea };
