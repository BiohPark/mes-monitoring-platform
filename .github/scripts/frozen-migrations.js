'use strict';
// CI: migrations listed in db/migrations/FROZEN.json can no longer change ({ "frozen": { "001_init.sql": "<sha256>" } }).
// Before the pilot candidate the list is empty and 001 may still be rewritten (master plan A1′); at the candidate every
// file is listed, and from then on a change is a new numbered file. A file once listed must stay listed (BASE, the commit
// before this push or the pull request's base, is read for that), and once anything is frozen every .sql file is
// append-only.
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
// BASE: the commit before this push or the pull request's base; when there is none (a new branch, a manual run) the
// merge base with origin/main. No base at all is an error, not a pass.
const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let base = process.env.BASE || '';
if (!base) { try { base = git(['merge-base', 'HEAD', 'origin/main']); } catch { base = ''; } }
// on main itself the merge base is HEAD: compare with the commit before it, or nothing would ever be compared
try { if (base && base === git(['rev-parse', 'HEAD'])) base = git(['rev-parse', 'HEAD^']); } catch { /* the first commit */ }
let known = false; try { git(['cat-file', '-e', `${base}^{commit}`]); known = !!base; } catch { known = false; }
if (!known) errors.push(`no base commit to compare with (${base || 'BASE unset and no origin/main'})`);
else {
  const has = p => { try { git(['cat-file', '-e', `${base}:${p}`]); return true; } catch { return false; } };
  const before = has('db/migrations/FROZEN.json') ? (JSON.parse(git(['show', `${base}:db/migrations/FROZEN.json`])).frozen || {}) : {};
  for (const [name, hash] of Object.entries(before)) if (now[name] !== hash) errors.push(`${name} was frozen at ${base.slice(0, 7)} and is no longer frozen with the same hash`);
  // once anything is frozen, every migration file is append-only: a file added after the freeze but not listed yet still
  // may not be edited or removed
  if (Object.keys(before).length) {
    // -z: paths as they are (no quoting of unusual names); a rename is a delete of the .sql file plus an add
    const f = git(['diff', '--name-status', '--no-renames', '-z', base, 'HEAD', '--', 'db/migrations']).split('\0');
    for (let i = 0; i + 1 < f.length; i += 2) if (f[i] && f[i] !== 'A' && /\.sql$/i.test(f[i + 1])) errors.push(`${f[i]} ${f[i + 1]}: migrations are append-only after the freeze`);
  }
}
if (errors.length) { for (const e of errors) console.log(`::error::${e}`); process.exit(1); }
console.log(JSON.stringify({ event: 'frozen_ok', frozen: Object.keys(now) }));
