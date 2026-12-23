// B6 (S-18, RC-5): the release folder — what an installation copies, a SHA-256 list of every file in it, and a CycloneDX
// SBOM of what is inside the executable (the packages the bundle actually contains, and the Node runtime).
// Run after `npm run build` and `npm run sea:<target>`:  node build/release.mjs win-x64
// Writes dist/release/. Publishing it (a GitHub release, a tag) stays a separate, deliberate step.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { METAS, packagesFrom, collect } from './licenses.mjs';

const sha256 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// a purl for an npm package: scoped names keep their @ encoded (pkg:npm/%40scope/name@1.0.0)
export const purl = (name, version) => `pkg:npm/${name.startsWith('@') ? '%40' + name.slice(1) : name}@${version}`;

export function sbom({ rows, node, version, commit, built_utc, exeSha256 }) {
  const components = rows.map(r => ({ type: 'library', name: r.name, version: r.version, purl: purl(r.name, r.version), licenses: [{ expression: r.license }] }));
  components.push({ type: 'platform', name: 'node', version: node.replace(/^v/, ''), purl: `pkg:generic/node@${node.replace(/^v/, '')}`, licenses: [{ license: { id: 'MIT' } }] });
  return {
    bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
    metadata: {
      timestamp: built_utc,
      component: { type: 'application', name: 'mmp', version: `${version}+${commit}`, ...(exeSha256 ? { hashes: [{ alg: 'SHA-256', content: exeSha256 }] } : {}) },
    },
    components: components.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// "<sha256>  <name>" per file, sorted by name, names with forward slashes
export function sums(dir, names) {
  return names.slice().sort().map(n => `${sha256(path.join(dir, ...n.split('/')))}  ${n}`).join('\n') + '\n';
}

export function release({ root, target = 'win-x64' }) {
  const dist = path.join(root, 'dist');
  const out = path.join(dist, 'release');
  const exe = target === 'win-x64' ? 'mmp.exe' : 'mmp';
  const info = JSON.parse(fs.readFileSync(path.join(dist, `build-info-${target}.json`), 'utf8'));
  const stamp = JSON.parse(fs.readFileSync(path.join(dist, 'build-stamp.json'), 'utf8'));   // the stamp the bundle carries (build.mjs)
  if (stamp.dirty) console.warn('release: the build was made from a tree with uncommitted changes');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'ops'), { recursive: true });
  fs.mkdirSync(path.join(out, 'docs'), { recursive: true });
  const files = [];
  const put = (from, name) => { fs.copyFileSync(from, path.join(out, ...name.split('/'))); files.push(name); };
  put(path.join(dist, exe), exe);
  put(path.join(dist, 'THIRD_PARTY_LICENSES'), 'THIRD_PARTY_LICENSES');
  put(path.join(dist, 'NODE_LICENSE'), 'NODE_LICENSE');
  for (const f of fs.readdirSync(path.join(root, 'ops')).filter(f => /\.ps1$/.test(f)).sort()) put(path.join(root, 'ops', f), `ops/${f}`);
  for (const d of ['operations.md', 'site-guide.md', 'trial-checklist.md']) put(path.join(root, 'docs', d), `docs/${d}`);   // (they link only to each other)
  put(path.join(root, 'CHANGELOG.md'), 'CHANGELOG.md');
  fs.mkdirSync(path.join(out, 'examples'), { recursive: true });
  // by name: a filled-in settings or values file somebody left there names a site and must not travel with a release
  for (const f of ['demo.mmp.json', 'demo.values.json', 'mmp.env.example', 'trial.mmp.json']) put(path.join(root, 'examples', f), `examples/${f}`);
  const metas = METAS.map(f => JSON.parse(fs.readFileSync(path.join(dist, f), 'utf8')));
  const rows = collect(packagesFrom(metas, root));
  fs.writeFileSync(path.join(out, 'sbom.cdx.json'), JSON.stringify(sbom({ rows, node: info.node, ...stamp, exeSha256: info.sha256 }), null, 2) + '\n');
  files.push('sbom.cdx.json');
  const bi = { version: stamp.version, commit: stamp.commit, dirty: stamp.dirty, built_utc: stamp.built_utc, target, node: info.node, runtime_sha256: info.runtime_sha256, exe_sha256: info.sha256, packages: rows.length };
  fs.writeFileSync(path.join(out, 'build-info.json'), JSON.stringify(bi, null, 2) + '\n');
  files.push('build-info.json');
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), sums(out, files));
  return { dir: out, files: files.length + 1, ...bi };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = release({ root: path.resolve(import.meta.dirname, '..'), target: process.argv[2] || 'win-x64' });
  console.log(JSON.stringify({ event: 'release', ...r }));
}
