'use strict';
// T-LIC: a build that bundles a package outside the allow-list must fail; allowed expressions pass.
// Both metafiles (server + web) are required; the build and SEA paths call the gate and stop before writing outputs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const lic = path.join(root, 'build/licenses.mjs');

function addPkg(dir, name, license) {
  const d = path.join(dir, 'node_modules', name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(license === null ? { name, version: '1.0.0' } : { name, version: '1.0.0', license }));
  fs.writeFileSync(path.join(d, 'index.js'), 'module.exports = 1;');
}
function fakeProject(pkgs, metas = ['server', 'web']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-lic-'));
  const inputs = {};
  for (const [name, license] of pkgs) { addPkg(dir, name, license); inputs[`node_modules/${name}/index.js`] = { bytes: 1, imports: [] }; }
  fs.mkdirSync(path.join(dir, 'dist'));
  if (metas.includes('server')) fs.writeFileSync(path.join(dir, 'dist/meta-server.json'), JSON.stringify({ inputs, outputs: {} }));
  if (metas.includes('web')) fs.writeFileSync(path.join(dir, 'dist/meta-web.json'), JSON.stringify({ inputs: {}, outputs: {} }));
  return dir;
}
const run = dir => spawnSync(process.execPath, [lic, '--root', dir], { encoding: 'utf8' });
const listOf = dir => path.join(dir, 'dist/THIRD_PARTY_LICENSES');

test('allowed licenses pass and the list is written', () => {
  const dir = fakeProject([['a-mit', 'MIT'], ['b-apache', 'Apache-2.0'], ['c-bsd', 'BSD-3-Clause'], ['d-isc', 'ISC'], ['e-dual', '(MIT OR GPL-3.0)']]);
  const r = run(dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(listOf(dir), 'utf8'), /a-mit@1\.0\.0 — MIT/);
});

for (const [name, license] of [['gpl', 'GPL-3.0-only'], ['agpl', 'AGPL-3.0'], ['lgpl', 'LGPL-2.1'], ['none', null], ['and', 'MIT AND GPL-2.0'], ['zero', '0BSD']]) {
  test(`build fails with ${license === null ? 'no license' : license}`, () => {
    const dir = fakeProject([['ok-pkg', 'MIT'], [`bad-${name}`, license]]);
    fs.writeFileSync(listOf(dir), 'stale list from an earlier build');
    const r = run(dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, new RegExp(`bad-${name}@1\\.0\\.0`));
    assert.ok(!fs.existsSync(listOf(dir)), 'no THIRD_PARTY_LICENSES after a failed check');
  });
}

for (const [label, metas] of [['server metafile missing', ['web']], ['web metafile missing', ['server']], ['both metafiles missing', []]]) {
  test(`check fails: ${label}`, () => {
    const dir = fakeProject([['ok-pkg', 'MIT']], metas);
    const r = run(dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /"missing_metafiles":\["meta-/);
    assert.ok(!fs.existsSync(listOf(dir)));
  });
}

// A throwaway copy of the build scripts with a fake package in the bundle; esbuild is linked from this repo.
function buildProject(license) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-build-'));
  fs.cpSync(path.join(root, 'build'), path.join(dir, 'build'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules'));
  for (const p of ['esbuild', '@esbuild']) fs.symlinkSync(path.join(root, 'node_modules', p), path.join(dir, 'node_modules', p));
  addPkg(dir, 'mixed-in', license);
  fs.mkdirSync(path.join(dir, 'src/server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src/web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/server/main.js'), "module.exports = require('mixed-in');\n");
  fs.writeFileSync(path.join(dir, 'src/web/main.jsx'), 'document.title = "x";\n');
  fs.mkdirSync(path.join(dir, 'db/migrations'), { recursive: true });
  return dir;
}
const node = (dir, ...args) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });

test('build path: GPL in the bundle -> exit 1, no bundle, no list', () => {
  const dir = buildProject('GPL-3.0-only');
  const r = node(dir, 'build/build.mjs', 'main');
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /mixed-in@1\.0\.0:GPL-3\.0-only/);
  assert.ok(!fs.existsSync(path.join(dir, 'dist/server.cjs')));
  assert.ok(!fs.existsSync(listOf(dir)));
});

test('build path: control with MIT -> exit 0 and the list names the package', () => {
  const dir = buildProject('MIT');
  const r = node(dir, 'build/build.mjs', 'main');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(listOf(dir), 'utf8'), /mixed-in@1\.0\.0 — MIT/);
});

for (const target of ['win-x64', 'darwin-arm64']) {
  test(`SEA path (${target}): GPL in the metafiles -> exit 1 before any download, no executable`, () => {
    const dir = buildProject('GPL-3.0-only');
    fs.mkdirSync(path.join(dir, 'dist/web'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist/meta-server.json'), JSON.stringify({ inputs: { 'node_modules/mixed-in/index.js': {} }, outputs: {} }));
    fs.writeFileSync(path.join(dir, 'dist/meta-web.json'), JSON.stringify({ inputs: {}, outputs: {} }));
    const r = node(dir, 'build/sea.mjs', target);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(path.join(dir, 'dist', target === 'win-x64' ? 'ems.exe' : 'ems')));
    assert.ok(!fs.existsSync(path.join(dir, '.cache')), 'stopped before the runtime download');
  });
}

test('SEA path: missing metafiles -> exit 1, no executable', () => {
  const dir = buildProject('MIT');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  const r = node(dir, 'build/sea.mjs', 'win-x64');
  assert.strictEqual(r.status, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'dist/ems.exe')));
});
