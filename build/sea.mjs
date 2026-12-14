// Single executable: inject the bundled server + web assets (SEA blob) into an official Node.js binary.
// The blob is made without snapshot/code cache so one blob works for every target platform (cross-injection from macOS).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gate } from './licenses.mjs';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, '.cache');
const target = process.argv[2];   // win-x64 | darwin-arm64
const NODE = process.version;     // the blob format must match the runtime it is injected into
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
if (!['win-x64', 'darwin-arm64'].includes(target)) throw new Error('target: win-x64 | darwin-arm64');
for (const f of ['mmp.exe', 'mmp']) fs.rmSync(path.join(dist, f), { force: true });
const pre = gate({ root, write: false });
if (!pre.ok) { console.log(JSON.stringify({ event: 'licenses', ...pre })); console.error('sea failed: license check (run the build first)'); process.exit(1); }
// the bundle in dist/ must be this product's and of this source tree (a dist/ left from before a rename or an older
// commit would be packed under the new name, with valid checksums)
let stamped = null; try { stamped = JSON.parse(fs.readFileSync(path.join(dist, 'build-stamp.json'), 'utf8')); } catch { stamped = null; }
if (!stamped || stamped.product !== 'mmp') { console.error('sea failed: dist/ holds no bundle of this product (run `npm run build` first)'); process.exit(1); }
fs.mkdirSync(cache, { recursive: true });

const sha256 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function download(url, file) {
  if (fs.existsSync(file)) return file;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download ${url} → ${r.status}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return file;
}

// official runtime, checked against the release's SHASUMS256.txt
async function runtime() {
  const base = `https://nodejs.org/dist/${NODE}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const archive = target === 'win-x64' ? `node-${NODE}-win-x64.zip` : `node-${NODE}-darwin-arm64.tar.gz`;
  const file = await download(`${base}/${archive}`, path.join(cache, archive));
  const want = sums.split('\n').find(l => l.endsWith(`  ${archive}`))?.split(' ')[0];
  if (!want || want !== sha256(file)) { fs.rmSync(file); throw new Error(`checksum mismatch: ${archive}`); }
  const out = path.join(cache, archive.replace(/\.(zip|tar\.gz)$/, ''));
  if (!fs.existsSync(out)) {
    if (target !== 'win-x64') execFileSync('tar', ['-xzf', file, '-C', cache]);
    else if (process.platform === 'win32') {
      // Windows' own bsdtar reads zip (the runner image no longer has unzip; Git Bash's GNU tar does not read zip)
      execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', cache]);
    } else execFileSync('unzip', ['-q', file, '-d', cache]);
  }
  const bin = target === 'win-x64' ? path.join(out, 'node.exe') : path.join(out, 'bin', 'node');
  return { bin, license: path.join(out, 'LICENSE'), archive, archive_sha256: want };
}

const t0 = Date.now();
const rt = await runtime();
const lic = gate({ root, runtimeLicense: rt.license });
console.log(JSON.stringify({ event: 'licenses', ...lic }));
if (!lic.ok) { console.error('sea failed: license check'); process.exit(1); }
const assets = {};
for (const f of fs.readdirSync(path.join(dist, 'web'))) assets[`web/${f}`] = path.join(dist, 'web', f);
const migDir = path.join(root, 'db/migrations');
const migs = (fs.existsSync(migDir) ? fs.readdirSync(migDir) : []).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort();
for (const f of migs) assets[`migrations/${f}`] = path.join(root, 'db/migrations', f);
fs.writeFileSync(path.join(dist, 'migrations-index.json'), JSON.stringify(migs));
assets['migrations/index.json'] = path.join(dist, 'migrations-index.json');
assets['grants.sql'] = path.join(root, 'db/grants.sql');   // runtime permissions, re-run by --migrate-only
const cfg = { main: path.join(dist, 'server.cjs'), output: path.join(dist, 'sea-prep.blob'), disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets };
fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify(cfg, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', path.join(dist, 'sea-config.json')], { stdio: 'inherit' });

const exe = path.join(dist, target === 'win-x64' ? 'mmp.exe' : 'mmp');
fs.copyFileSync(rt.bin, exe);
fs.chmodSync(exe, 0o755);
const postject = path.join(root, 'node_modules/postject/dist/cli.js');
if (target === 'darwin-arm64') {
  execFileSync('codesign', ['--remove-signature', exe]);
  execFileSync(process.execPath, [postject, exe, 'NODE_SEA_BLOB', cfg.output, '--sentinel-fuse', FUSE, '--macho-segment-name', 'NODE_SEA']);
  execFileSync('codesign', ['--sign', '-', exe]);
} else {
  // the official node.exe Authenticode signature no longer matches after injection; the result is an unsigned exe
  execFileSync(process.execPath, [postject, exe, 'NODE_SEA_BLOB', cfg.output, '--sentinel-fuse', FUSE, '--overwrite']);
}
const info = { target, node: NODE, runtime: rt.archive, runtime_sha256: rt.archive_sha256, exe: path.basename(exe), size_bytes: fs.statSync(exe).size, sha256: sha256(exe), blob_bytes: fs.statSync(cfg.output).size, assets: Object.keys(assets), build_ms: Date.now() - t0 };
fs.writeFileSync(path.join(dist, `build-info-${target}.json`), JSON.stringify(info, null, 2));
fs.copyFileSync(rt.license, path.join(dist, 'NODE_LICENSE'));
console.log(JSON.stringify(info));
