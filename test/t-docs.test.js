'use strict';
// D1: the documents do not point at things that are not there. Relative links resolve; the mmp.exe flags and ops
// scripts they name exist; every MMP_* variable the server reads is in the reference (docs/operations.md).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const DOCS = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CHANGELOG.md', ...fs.readdirSync(path.join(root, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`),
  ...fs.readdirSync(path.join(root, 'docs/adr')).filter(f => f.endsWith('.md')).map(f => `docs/adr/${f}`)];
// links are looked for in prose only: fenced blocks and inline code may hold `](` that is not a link
const prose = text => text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
// GitHub's anchor of a heading: lower case, punctuation dropped, spaces to hyphens
const anchors = text => new Set(text.split('\n').filter(l => /^#{1,6} /.test(l)).map(l => l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')));

test('D1 relative links in the documents resolve (files and headings)', () => {
  const bad = [];
  for (const doc of DOCS) {
    const text = prose(read(doc));
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const href = m[1];
      if (/^(https?:|mailto:)/.test(href)) continue;
      const [file, hash] = href.split('#');
      const target = file ? path.join(path.dirname(doc), file) : doc;
      if (!fs.existsSync(path.join(root, target))) { bad.push(`${doc}: ${href}`); continue; }
      if (hash && fs.statSync(path.join(root, target)).isFile() && !anchors(read(target)).has(hash)) bad.push(`${doc}: ${href} (no such heading)`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

test('D1 the release folder\'s documents link only to what the release carries', () => {
  const shipped = new Set(['docs/operations.md', 'docs/site-guide.md', 'docs/trial-checklist.md', 'CHANGELOG.md']);
  const bad = [];
  for (const doc of ['docs/operations.md', 'docs/site-guide.md', 'docs/trial-checklist.md']) {
    for (const m of prose(read(doc)).matchAll(/\]\(([^)\s#]+)(#[^)]*)?\)/g)) {
      if (/^(https?:|mailto:)/.test(m[1])) continue;
      const target = path.join(path.dirname(doc), m[1]).split(path.sep).join('/');
      if (!shipped.has(target)) bad.push(`${doc}: ${m[1]}`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

test('D1 flags and scripts named in the documents exist; variables the server reads are documented', () => {
  const main = read('src/server/main.js');
  const scripts = new Set(fs.readdirSync(path.join(root, 'ops')));
  const bad = [];
  for (const doc of ['README.md', 'AGENTS.md', 'docs/site-guide.md', 'docs/operations.md', 'docs/trial-checklist.md']) {
    const text = read(doc);
    // (the executable and the development entry take the same flags)
    // every '--flag' literal in the entry's and the config client's code (comment lines left out)
    const code = [main, read('src/server/configcli.js'), read('src/server/envfile.js')].join('\n').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    const supported = new Set([...code.matchAll(/'(--[a-z-]+)'/g)].map(m => m[1]));
    for (const m of text.matchAll(/(?:mmp\.exe'?|server\.cjs)\s+((?:--[a-z-]+[ \t]*)+)/g)) for (const flag of m[1].trim().split(/\s+/)) if (!supported.has(flag)) bad.push(`${doc}: ${flag}`);
    // a -Parameter written on the same line as an ops script must be one of that script's parameters
    for (const line of text.split('\n')) {
      const sc = /ops[\\/]([a-z-]+\.ps1)((?:\s+(?:-[A-Za-z]+|[^-\s`|#][^\s`|#]*))*)/.exec(line);
      if (!sc || !scripts.has(sc[1])) continue;
      const params = new Set([...read(`ops/${sc[1]}`).matchAll(/\$([A-Za-z]+)\b(?=[^\n]*[,\n)]|\s*=)/g)].map(m => m[1].toLowerCase()));
      for (const pm of sc[2].matchAll(/\s-([A-Za-z]+)/g)) if (!params.has(pm[1].toLowerCase()) && !['executionpolicy', 'file', 'algorithm'].includes(pm[1].toLowerCase())) bad.push(`${doc}: ${sc[1]} -${pm[1]}`);
    }
    for (const m of text.matchAll(/ops[\\/]([a-z-]+\.ps1)/g)) if (!scripts.has(m[1])) bad.push(`${doc}: ops/${m[1]}`);
    for (const m of text.matchAll(/npm run ([a-z0-9:_-]+)/g)) if (!(m[1] in require('../package.json').scripts)) bad.push(`${doc}: npm run ${m[1]}`);
  }
  // what the server reads from its environment (internal child-process variables are not settings)
  const INTERNAL = new Set(['MMP_PROBE_EXE', 'MMP_SECRETS_PATH']);
  const ops = read('docs/operations.md');
  const vars = new Set();
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') && [...fs.readFileSync(path.join(d, e.name), 'utf8').matchAll(/\b(?:env|e)\.(MMP_[A-Z0-9_]+)\b/g)].forEach(m => vars.add(m[1]))));
  walk(path.join(root, 'src/server'));
  assert.ok(vars.size > 20, `variables found: ${vars.size}`);
  for (const v of vars) if (!INTERNAL.has(v) && !new RegExp(`\\b${v}\\b`).test(ops)) bad.push(`docs/operations.md does not mention ${v}`);
  assert.deepStrictEqual(bad, []);
});

test('B6b the checklist names only share codes and steps the scripts know', () => {
  const common = read('ops/common.ps1');
  const text = read('docs/trial-checklist.md');
  const bad = [];
  for (const m of text.matchAll(/`step ([a-z_]+) (ok|skip|warn|fail)(?: ([a-z_0-9]+|…))?`/g)) {
    if (!common.includes(`'${m[1]}'`)) bad.push(`step ${m[1]}`);
    if (m[3] && m[3] !== '…' && !common.includes(`'${m[3]}'`)) bad.push(`code ${m[3]}`);
  }
  for (const m of text.matchAll(/^\| `(sql_[a-z_]+)` \|/gm)) if (!common.includes(`'${m[1]}'`)) bad.push(`code ${m[1]}`);
  assert.deepStrictEqual(bad, []);
  assert.ok(text.match(/`step [a-z_]+ /g).length >= 5);
});
