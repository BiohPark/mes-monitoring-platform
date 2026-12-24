'use strict';
// R1: the product is MMP. Its earlier name (three letters, written here in pieces) may not come back in any tracked
// file - in its path or its text, as a word or a prefix, in any case. Allowed: ordinary English words that contain
// the letters, camelCase joins that only look like it, the changelog's history (the rename entry and what is below
// it), one line of the storage gate's measured history, and the lock file's integrity digests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const OLD = 'e' + 'ms';
const WORDS = /^(items?|problems?|systems?|themselves|schemes?|elems?|stems?)$/i;
// identifiers where a word ending in "e" or "em" meets "Ms" (milliseconds) or a capitalised word (alignItems: the CSS property)
const JOINS = /^(graceMs|timeMs|aliveMs|cycleMs|staleMs|mtimeMs|lastFullSaveMs|lastCycleMs|systemSignal|alignItems)$/;

function tracked() {
  try { return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean); } catch { /* not a git checkout: walk the tree */ }
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
    if (/^(\.git|\.cache|\.claude|\.handoff|node_modules|dist|logs|HANDOFF\.md|mise\.local\.toml)$/.test(e.name)) continue;
    const p = d ? `${d}/${e.name}` : e.name;
    if (e.isDirectory()) walk(p); else out.push(p);
  } };
  walk('');
  return out;
}
const hitsIn = (text, where) => {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(new RegExp(`[A-Za-z]*${OLD}[A-Za-z]*`, 'gi'))) if (!WORDS.test(m[0]) && !JOINS.test(m[0])) hits.push(`${where}:${i + 1}: ${m[0]}`);
  });
  return hits;
};

test('R1 the earlier product name is gone from tracked files (paths and text)', () => {
  const files = tracked();
  assert.ok(files.length > 100 && files.includes('src/server/main.js') && files.includes('ops/install.ps1'), `inventory: ${files.length} files`);
  const hits = [];
  for (const f of files) {
    hits.push(...hitsIn(f, '(path)').map(h => `${h} in ${f}`));
    if (/\.(png|ico|woff2?|pfx|bin)$/.test(f)) continue;
    let text = fs.readFileSync(path.join(root, f), 'utf8');   // an unreadable tracked file fails the test
    if (f === 'package-lock.json') text = text.split('\n').filter(l => !/"integrity":/.test(l)).join('\n');
    if (f === 'CHANGELOG.md') {   // everything above the rename entry is new text and is checked; the entry and the history below are not
      const at = text.indexOf('\n- **R1 the product is called MMP**');
      assert.ok(at > 0, 'the rename entry is in the changelog');
      text = text.slice(0, at);
    }
    if (f === 'docs/storage-gate.md') text = text.split('\n').filter(l => !l.includes(`'${OLD}_ingest_writer'`)).join('\n');
    hits.push(...hitsIn(text, f));
  }
  assert.deepStrictEqual(hits, []);
});

test('R1 the name check itself: what it must catch and what it must let through', () => {
  const U = OLD.toUpperCase();
  for (const bad of ['getE' + 'ms', 'e' + 'mServer', `${U}_DB_HOST`, `${OLD}.exe`, `Get-${OLD[0].toUpperCase()}${OLD.slice(1)}Run`, `e${'M'}s.exe`, `window.__${OLD}`, `${OLD}ci-svc`, `the ${U} system`]) assert.strictEqual(hitsIn(bad, 'x').length > 0, true, bad);
  for (const ok of ['items', 'problems.push', 'align-items', 'systemSignal', 'lastFullSaveMs', 'themselves', 'file systems']) assert.deepStrictEqual(hitsIn(ok, 'x'), [], ok);
});
