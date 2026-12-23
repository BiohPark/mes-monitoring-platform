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
    // bundled: dist/server.cjs next to dist/web; unbundled (tests): src/server -> dist/web
    for (const dir of [path.join(__dirname, 'web'), path.join(__dirname, '..', '..', 'dist', 'web')]) {
      const p = path.join(dir, name);
      // a file, not a folder: GET // asks for the folder itself (the single executable has no folders and answers with the page)
      if (p.startsWith(dir + path.sep) && fs.statSync(p, { throwIfNoEntry: false })?.isFile()) { buf = fs.readFileSync(p); break; }
    }
  }
  if (buf) cache.set(name, buf);
  return buf;
}

const typeOf = name => TYPES[path.extname(name)] || 'application/octet-stream';
module.exports = { readAsset, typeOf, inSea };
