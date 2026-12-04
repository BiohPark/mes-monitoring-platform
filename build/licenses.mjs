// THIRD_PARTY_LICENSES from what is actually bundled (esbuild metafiles), including transitive packages.
// Allowed: MIT · Apache-2.0 · BSD-2-Clause · BSD-3-Clause · ISC. Anything else (or no license) fails the build.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOWED = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC']);

// SPDX expression: OR → any allowed side, AND → every side allowed. Parentheses and WITH exceptions are not accepted.
export function allowed(expr) {
  if (!expr || /\bWITH\b|[()]/.test(expr.replace(/^\((.*)\)$/, '$1'))) return false;
  const e = expr.replace(/^\((.*)\)$/, '$1').trim();
  if (/\sOR\s/.test(e)) return e.split(/\s+OR\s+/).some(allowed);
  if (/\sAND\s/.test(e)) return e.split(/\s+AND\s+/).every(allowed);
  return ALLOWED.has(e);
}

function licenseOf(pj) {
  if (typeof pj.license === 'string') return pj.license;
  if (pj.license && pj.license.type) return pj.license.type;
  if (Array.isArray(pj.licenses)) return pj.licenses.map(l => l.type || l).join(' OR ');
  return '';
}

// package roots from metafile inputs: node_modules/a/..., node_modules/@s/a/..., nested node_modules too
export function packagesFrom(metas, root) {
  const dirs = new Set();
  for (const m of metas) for (const input of Object.keys(m.inputs)) {
    const i = input.lastIndexOf('node_modules/');
    if (i < 0) continue;
    const rest = input.slice(i + 13).split('/');
    const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    dirs.add(path.join(root, input.slice(0, i + 13), name));
  }
  return [...dirs].sort();
}

export function collect(dirs, extra = []) {
  const rows = [];
  for (const d of dirs) {
    const pj = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
    const lf = fs.readdirSync(d).find(f => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    rows.push({ name: pj.name, version: pj.version, license: licenseOf(pj), text: lf ? fs.readFileSync(path.join(d, lf), 'utf8').trim() : '' });
  }
  return [...rows, ...extra];
}

export function check(rows) { return rows.filter(r => !allowed(r.license)); }

export function render(rows) {
  const head = `THIRD_PARTY_LICENSES\nGenerated at build time from the bundled packages. Allowed: ${[...ALLOWED].join(', ')}.\n\n` +
    rows.map(r => `- ${r.name}@${r.version} — ${r.license}`).join('\n') + '\n';
  return head + rows.map(r => `\n${'='.repeat(72)}\n${r.name}@${r.version} (${r.license})\n${'='.repeat(72)}\n${r.text || '(no license file in package; license field only)'}\n`).join('');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // usage: licenses.mjs [--root DIR] [--runtime-license FILE]   (reads DIR/dist/meta-*.json, writes DIR/dist/THIRD_PARTY_LICENSES)
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const root = path.resolve(arg('--root') || path.join(import.meta.dirname, '..'));
  const metas = ['meta-server.json', 'meta-web.json'].filter(f => fs.existsSync(path.join(root, 'dist', f))).map(f => JSON.parse(fs.readFileSync(path.join(root, 'dist', f), 'utf8')));
  const extra = [];
  const rt = arg('--runtime-license');   // the Node.js runtime LICENSE that ships inside the executable
  if (rt && fs.existsSync(rt)) extra.push({ name: 'node (runtime)', version: process.version.slice(1), license: 'MIT', text: fs.readFileSync(rt, 'utf8').trim() });
  const rows = collect(packagesFrom(metas, root), extra);
  fs.writeFileSync(path.join(root, 'dist', 'THIRD_PARTY_LICENSES'), render(rows));
  const bad = check(rows);
  console.log(JSON.stringify({ event: 'licenses', packages: rows.length, by_license: rows.reduce((a, r) => ((a[r.license] = (a[r.license] || 0) + 1), a), {}), rejected: bad.map(r => `${r.name}@${r.version}:${r.license || 'none'}`) }));
  if (bad.length) { console.error('license check failed'); process.exit(1); }
}
