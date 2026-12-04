// Bundle the server (one CommonJS file) and the web app (static assets), write esbuild metafiles for the license list.
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { gate } from './licenses.mjs';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const entry = process.argv[2] || 'main';   // main | t0
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'web'), { recursive: true });

const server = await esbuild.build({
  entryPoints: [path.join(root, `src/server/${entry}.js`)], bundle: true, platform: 'node', target: 'node24', format: 'cjs',
  outfile: path.join(dist, 'server.cjs'), metafile: true, legalComments: 'none', minify: false, logLevel: 'warning',
  external: ['node:*'],
  alias: { '@azure/identity': path.join(root, 'build/stubs/azure-identity.cjs') },   // SQL logins only — see stub
});
const web = await esbuild.build({
  entryPoints: [path.join(root, `src/web/${entry}.jsx`)], bundle: true, platform: 'browser', target: 'es2022', format: 'iife',
  outfile: path.join(dist, 'web/app.js'), metafile: true, minify: true, legalComments: 'none', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
});
for (const f of fs.readdirSync(path.join(root, 'src/web'))) if (/\.(html|css|svg)$/.test(f)) fs.copyFileSync(path.join(root, 'src/web', f), path.join(dist, 'web', f));
fs.writeFileSync(path.join(dist, 'meta-server.json'), JSON.stringify(server.metafile));
fs.writeFileSync(path.join(dist, 'meta-web.json'), JSON.stringify(web.metafile));
const kb = f => Math.round(fs.statSync(f).size / 1024);
const sizes = { server_kb: kb(path.join(dist, 'server.cjs')), web_kb: kb(path.join(dist, 'web/app.js')) };
// license gate: a bundle with a package outside the allow-list (or a missing metafile) is not a build
const lic = gate({ root });
console.log(JSON.stringify({ event: 'licenses', ...lic }));
if (!lic.ok) {
  fs.rmSync(dist, { recursive: true, force: true });
  console.error('build failed: license check');
  process.exit(1);
}
console.log(JSON.stringify({ event: 'bundled', entry, ...sizes }));
