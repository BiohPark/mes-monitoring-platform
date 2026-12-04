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

export const METAS = ['meta-server.json', 'meta-web.json'];

// The gate every build path calls. Both metafiles are required (a missing one would mean "0 packages checked").
// On failure nothing is written and any old THIRD_PARTY_LICENSES is removed.
export function gate({ root, runtimeLicense = null, write = true }) {
  const dist = path.join(root, 'dist');
  const out = path.join(dist, 'THIRD_PARTY_LICENSES');
  const missing = METAS.filter(f => !fs.existsSync(path.join(dist, f)));
  const result = { packages: 0, by_license: {}, rejected: [], missing_metafiles: missing, zero_bsd: [] };
  if (!missing.length) {
    const metas = METAS.map(f => JSON.parse(fs.readFileSync(path.join(dist, f), 'utf8')));
    const extra = [];
    if (runtimeLicense) {
      if (!fs.existsSync(runtimeLicense)) result.missing_metafiles.push('runtime LICENSE');
      else extra.push({ name: 'node (runtime)', version: process.version.slice(1), license: 'MIT', text: fs.readFileSync(runtimeLicense, 'utf8').trim() });
    }
    const rows = collect(packagesFrom(metas, root), extra);
    result.packages = rows.length;
    result.by_license = rows.reduce((a, r) => ((a[r.license || 'none'] = (a[r.license || 'none'] || 0) + 1), a), {});
    result.rejected = check(rows).map(r => `${r.name}@${r.version}:${r.license || 'none'}`);
    result.zero_bsd = rows.filter(r => /\b0BSD\b/.test(r.license)).map(r => `${r.name}@${r.version}`);
    result.rows = rows;
  }
  result.ok = result.missing_metafiles.length === 0 && result.rejected.length === 0;
  if (result.ok && write) fs.writeFileSync(out, render(result.rows));
  if (!result.ok) fs.rmSync(out, { force: true });
  delete result.rows;
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // usage: licenses.mjs [--root DIR] [--runtime-license FILE]   (reads DIR/dist/meta-*.json, writes DIR/dist/THIRD_PARTY_LICENSES)
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const r = gate({ root: path.resolve(arg('--root') || path.join(import.meta.dirname, '..')), runtimeLicense: arg('--runtime-license') });
  console.log(JSON.stringify({ event: 'licenses', ...r }));
  if (!r.ok) { console.error('license check failed'); process.exit(1); }
}
