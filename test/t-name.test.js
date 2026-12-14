'use strict';
// R1: the product is MMP. Its earlier name (three letters, written here in pieces) may not come back in any tracked
// text file - as a word, a prefix, in any case. Allowed: ordinary English words that contain the letters, the
// changelog's history, the measured history of the storage gate, and the lock file's digests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const OLD = 'e' + 'ms';
const WORDS = /^(items?|problems?|systems?|themselves|schemes?|elems?|poems?|stems?|gems?|[a-z]*tems)$/i;   // (words ending in -tems: items, systems)
const SKIP = new Set(['package-lock.json', 'CHANGELOG.md', 'docs/storage-gate.md']);

test('R1 the earlier product name is gone from tracked files', () => {
  let files;
  try { files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return; }   // (a source archive without git: nothing to list)
  const hits = [];
  for (const f of files) {
    if (SKIP.has(f) || /\.(png|ico|woff2?|pfx|bin)$/.test(f)) continue;
    let text; try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(new RegExp(`[A-Za-z]*${OLD}[A-Za-z]*`, 'gi'))) {
        const w = m[0];
        if (WORDS.test(w)) continue;
        const at = w.toLowerCase().indexOf(OLD);
        const as = w.slice(at, at + 3);
        // camelCase joins that only look like it: lastCycleMs (…e + Ms), systemSignal (…em + S…)
        if (as === 'eMs' || as === 'emS') continue;
        hits.push(`${f}:${i + 1}: ${w}`);
      }
    });
  }
  assert.deepStrictEqual(hits, []);
});
