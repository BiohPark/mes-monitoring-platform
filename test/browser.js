'use strict';
// Browser helpers for T-SELF / T-TIMER: build dist when sources changed, launch headless Chromium via playwright-core.
// playwright-core is a dev dependency of this project; Chromium is the one it installs for itself
// (`npx playwright-core install chromium`). MMP_PLAYWRIGHT_CORE (module dir) and MMP_CHROMIUM (executable) override them.
// Tests skip when either is missing.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PW = process.env.MMP_PLAYWRIGHT_CORE || 'playwright-core';
function load() { try { return require(PW); } catch { return null; } }
const pw = load();
const CHROME = process.env.MMP_CHROMIUM || (pw ? pw.chromium.executablePath() : null);
const hasBrowser = !!pw && !!CHROME && fs.existsSync(CHROME);
const skipNoBrowser = hasBrowser ? false : 'playwright-core / Chromium not found (npm ci, then npx playwright-core install chromium; or MMP_PLAYWRIGHT_CORE, MMP_CHROMIUM)';

function newest(dir) {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}
// Test files run as separate processes at the same time, and the build empties dist/ before it writes: two builds at
// once destroy each other's output. One builds (a lock folder: mkdir is atomic), the others wait and look again.
function ensureBuilt() {
  const out = [path.join(ROOT, 'dist/server.cjs'), path.join(ROOT, 'dist/web/app.js'), path.join(ROOT, 'dist/build-stamp.json')];
  const fresh = () => { try { return Math.min(...out.map(f => fs.statSync(f).mtimeMs)) >= newest(path.join(ROOT, 'src')); } catch { return false; } };
  if (fresh()) return;
  const lock = path.join(ROOT, '.cache', 'build.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const until = Date.now() + 180000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // a lock left by a run that died: older than any build takes
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 120000) { fs.rmdirSync(lock); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error('waited 3 minutes for another build to finish');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  try { if (!fresh()) execFileSync(process.execPath, [path.join(ROOT, 'build/build.mjs'), 'main'], { cwd: ROOT, stdio: 'ignore' }); } finally { try { fs.rmdirSync(lock); } catch { /* gone */ } }
}

// A launch failure (sandbox, permissions, missing libraries) is reported as such, not as a failed UI assertion.
async function launch() {
  const { chromium } = pw;
  try {
    return await chromium.launch({ executablePath: CHROME, headless: true });
  } catch (e) {
    const first = String(e && e.message || e).split('\n').find(l => l.trim()) || 'unknown error';
    throw new Error(`Chromium could not start (${CHROME}): ${first.slice(0, 300)} — check that this process may launch it (sandbox / execute permission) or point MMP_CHROMIUM at another headless Chromium`);
  }
}
async function loggedInPage(browser, base, login, password) {
  const ctx = await browser.newContext({ timezoneId: 'Asia/Seoul' });
  const r = await ctx.request.post(`${base}/api/v1/login`, { data: { login, password } });
  if (!r.ok()) throw new Error(`login ${r.status()}`);
  return ctx.newPage();
}

module.exports = { hasBrowser, skipNoBrowser, ensureBuilt, launch, loggedInPage, ROOT };
