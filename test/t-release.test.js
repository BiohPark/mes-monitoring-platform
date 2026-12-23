'use strict';
// B6 (S-18, RC-5): the release folder — SHA256SUMS matches every file, the SBOM lists exactly what the bundle contains
// (the THIRD_PARTY_LICENSES list) plus the Node runtime, and no development tool.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const { ensureBuilt } = require('./browser');

test('B6 release folder: checksums, SBOM, no dev tools', { timeout: 120000 }, async () => {
  ensureBuilt();
  const { release, purl } = await import('../build/release.mjs');
  assert.strictEqual(purl('@azure/core-auth', '1.2.3'), 'pkg:npm/%40azure/core-auth@1.2.3');
  // a stand-in project: the real bundle's metafiles and packages, a stand-in executable
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-rel-'));
  fs.mkdirSync(path.join(tmp, 'dist'));
  for (const f of ['meta-server.json', 'meta-web.json', 'THIRD_PARTY_LICENSES', 'build-stamp.json']) fs.copyFileSync(path.join(dist, f), path.join(tmp, 'dist', f));
  fs.writeFileSync(path.join(tmp, 'dist', 'NODE_LICENSE'), 'node license text');
  fs.writeFileSync(path.join(tmp, 'dist', 'mmp.exe'), 'not really an executable');
  const exeSha = crypto.createHash('sha256').update('not really an executable').digest('hex');
  fs.writeFileSync(path.join(tmp, 'dist', 'build-info-win-x64.json'), JSON.stringify({ node: 'v24.0.0', sha256: exeSha, runtime_sha256: 'r'.repeat(64) }));
  fs.cpSync(path.join(root, 'ops'), path.join(tmp, 'ops'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'docs')); for (const d of ['operations.md', 'site-guide.md', 'trial-checklist.md']) fs.copyFileSync(path.join(root, 'docs', d), path.join(tmp, 'docs', d));
  fs.copyFileSync(path.join(root, 'CHANGELOG.md'), path.join(tmp, 'CHANGELOG.md'));
  fs.cpSync(path.join(root, 'examples'), path.join(tmp, 'examples'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'examples', 'plant.env'), 'MMP_DB_SERVER=db1.plant.example\n');   // filled in and left there
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'), 'junction');

  const r = release({ root: tmp, target: 'win-x64' });
  const out = path.join(tmp, 'dist', 'release');
  // every file but the list itself is in the list, with its hash; nothing else is in the folder
  const listed = fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => /^([0-9a-f]{64}) {2}(.+)$/.exec(l));
  assert.ok(listed.every(Boolean), 'sha256sum format');
  const names = listed.map(m => m[2]);
  assert.deepStrictEqual(names, names.slice().sort(), 'sorted');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)).map(x => `${e.name}/${x}`) : [e.name]));
  assert.deepStrictEqual(walk(out).filter(f => f !== 'SHA256SUMS').sort(), names);
  for (const m of listed) assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(out, ...m[2].split('/')))).digest('hex'), m[1], m[2]);
  for (const want of ['mmp.exe', 'THIRD_PARTY_LICENSES', 'NODE_LICENSE', 'ops/install-task.ps1', 'ops/migrate.ps1', 'ops/stop.ps1', 'ops/set-secret.ps1', 'docs/operations.md', 'docs/site-guide.md', 'docs/trial-checklist.md', 'examples/trial.mmp.json', 'ops/trial.ps1', 'examples/demo.mmp.json', 'examples/demo.values.json', 'sbom.cdx.json', 'build-info.json']) assert.ok(names.includes(want), want);
  assert.strictEqual(r.files, names.length + 1);
  assert.ok(names.includes('examples/mmp.env.example') && !names.includes('examples/plant.env'), 'the examples by name');

  // the SBOM: exactly the packages THIRD_PARTY_LICENSES lists (same name, version, license), plus node; no dev tool
  const bom = JSON.parse(fs.readFileSync(path.join(out, 'sbom.cdx.json'), 'utf8'));
  assert.strictEqual(bom.bomFormat, 'CycloneDX'); assert.strictEqual(bom.specVersion, '1.5');
  assert.deepStrictEqual(bom.metadata.component.hashes, [{ alg: 'SHA-256', content: exeSha }]);
  const lib = bom.components.filter(c => c.type === 'library').map(c => `${c.name}@${c.version} — ${c.licenses[0].expression}`).sort();
  const third = fs.readFileSync(path.join(dist, 'THIRD_PARTY_LICENSES'), 'utf8').split(/\n={72}\n/)[0].split('\n').filter(l => /^- /.test(l)).map(l => l.slice(2)).filter(l => !/^node \(runtime\)/.test(l)).sort();
  assert.deepStrictEqual(lib, third);
  assert.ok(bom.components.every(c => c.purl && c.licenses && c.licenses.length));
  assert.deepStrictEqual(bom.components.filter(c => c.type === 'platform').map(c => c.name), ['node']);
  const dev = Object.keys(require('../package.json').devDependencies);
  assert.deepStrictEqual(bom.components.filter(c => dev.includes(c.name)).map(c => c.name), []);
  const bi = JSON.parse(fs.readFileSync(path.join(out, 'build-info.json'), 'utf8'));
  assert.strictEqual(bi.exe_sha256, exeSha); assert.strictEqual(bi.packages, lib.length);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Windows PowerShell 5.1 reads a script without a byte-order mark in the machine's code page: a non-ASCII character
// (an em dash) can end a string early and the whole script fails to parse. The shipped scripts stay ASCII.
test('B6 ops scripts are ASCII only', () => {
  for (const f of fs.readdirSync(path.join(root, 'ops')).filter(f => /\.ps1$/.test(f))) {
    const bad = [...fs.readFileSync(path.join(root, 'ops', f), 'utf8')].findIndex(c => c.charCodeAt(0) > 127);
    assert.strictEqual(bad, -1, `${f}: a non-ASCII character at ${bad}`);
  }
});
