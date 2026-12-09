'use strict';
// CI: migrations listed in db/migrations/FROZEN.json can no longer change ({ "frozen": { "001_init.sql": "<sha256>" } }).
// Before the pilot candidate the list is empty and 001 may still be rewritten (master plan A1′); at the candidate every
// file is listed, and from then on a change is a new numbered file. A file once listed must stay listed (BASE, the commit
// before this push or the pull request's base, is read for that).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DIR = path.join(__dirname, '../../db/migrations');
const now = JSON.parse(fs.readFileSync(path.join(DIR, 'FROZEN.json'), 'utf8')).frozen || {};
const errors = [];
for (const [name, hash] of Object.entries(now)) {
  const f = path.join(DIR, name);
  if (!fs.existsSync(f)) { errors.push(`${name} is frozen but missing`); continue; }
  const got = crypto.createHash('sha256').update(fs.readFileSync(f, 'utf8')).digest('hex');
  if (got !== hash) errors.push(`${name} is frozen but changed (${got} != ${hash})`);
}
const base = process.env.BASE;
if (base) {
  let before = {};
  try { before = JSON.parse(execFileSync('git', ['show', `${base}:db/migrations/FROZEN.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).frozen || {}; } catch { /* no list yet at BASE */ }
  for (const [name, hash] of Object.entries(before)) if (now[name] !== hash) errors.push(`${name} was frozen at ${base.slice(0, 7)} and is no longer frozen with the same hash`);
}
if (errors.length) { for (const e of errors) console.log(`::error::${e}`); process.exit(1); }
console.log(JSON.stringify({ event: 'frozen_ok', frozen: Object.keys(now) }));
