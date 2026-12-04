'use strict';
// T-LIC: a build that bundles a package outside the allow-list must fail; allowed expressions pass.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const lic = path.join(root, 'build/licenses.mjs');

function fakeProject(pkgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-lic-'));
  const inputs = {};
  for (const [name, license] of pkgs) {
    const d = path.join(dir, 'node_modules', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(license === null ? { name, version: '1.0.0' } : { name, version: '1.0.0', license }));
    fs.writeFileSync(path.join(d, 'index.js'), 'module.exports = 1;');
    inputs[`node_modules/${name}/index.js`] = { bytes: 1, imports: [] };
  }
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist/meta-server.json'), JSON.stringify({ inputs, outputs: {} }));
  return dir;
}
const run = dir => spawnSync(process.execPath, [lic, '--root', dir], { encoding: 'utf8' });

test('allowed licenses pass and the list is written', () => {
  const dir = fakeProject([['a-mit', 'MIT'], ['b-apache', 'Apache-2.0'], ['c-bsd', 'BSD-3-Clause'], ['d-isc', 'ISC'], ['e-dual', '(MIT OR GPL-3.0)']]);
  const r = run(dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'dist/THIRD_PARTY_LICENSES'), 'utf8'), /a-mit@1\.0\.0 — MIT/);
});

for (const [name, license] of [['gpl', 'GPL-3.0-only'], ['agpl', 'AGPL-3.0'], ['lgpl', 'LGPL-2.1'], ['none', null], ['and', 'MIT AND GPL-2.0'], ['zero', '0BSD']]) {
  test(`build fails with ${license === null ? 'no license' : license}`, () => {
    const r = run(fakeProject([['ok-pkg', 'MIT'], [`bad-${name}`, license]]));
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, new RegExp(`bad-${name}@1\\.0\\.0`));
  });
}
