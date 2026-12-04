'use strict';
// Browser helpers for T-SELF / T-TIMER: build dist when sources changed, launch headless Chromium via playwright-core.
// playwright-core is a dev dependency of this project; Chromium is the one it installs for itself
// (`npx playwright-core install chromium`). EMS_PLAYWRIGHT_CORE (module dir) and EMS_CHROMIUM (executable) override them.
// Tests skip when either is missing.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PW = process.env.EMS_PLAYWRIGHT_CORE || 'playwright-core';
function load() { try { return require(PW); } catch { return null; } }
const pw = load();
const CHROME = process.env.EMS_CHROMIUM || (pw ? pw.chromium.executablePath() : null);
const hasBrowser = !!pw && !!CHROME && fs.existsSync(CHROME);
const skipNoBrowser = hasBrowser ? false : 'playwright-core / Chromium not found (npm ci, then npx playwright-core install chromium; or EMS_PLAYWRIGHT_CORE, EMS_CHROMIUM)';

function newest(dir) {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}
function ensureBuilt() {
  const out = [path.join(ROOT, 'dist/server.cjs'), path.join(ROOT, 'dist/web/app.js')];
  const built = out.every(f => fs.existsSync(f)) ? Math.min(...out.map(f => fs.statSync(f).mtimeMs)) : 0;
  if (built < newest(path.join(ROOT, 'src'))) execFileSync(process.execPath, [path.join(ROOT, 'build/build.mjs'), 'main'], { cwd: ROOT, stdio: 'ignore' });
}

// A launch failure (sandbox, permissions, missing libraries) is reported as such, not as a failed UI assertion.
async function launch() {
  const { chromium } = pw;
  try {
    return await chromium.launch({ executablePath: CHROME, headless: true });
  } catch (e) {
    const first = String(e && e.message || e).split('\n').find(l => l.trim()) || 'unknown error';
    throw new Error(`Chromium could not start (${CHROME}): ${first.slice(0, 300)} — check that this process may launch it (sandbox / execute permission) or point EMS_CHROMIUM at another headless Chromium`);
  }
}
async function loggedInPage(browser, base, login, password) {
  const ctx = await browser.newContext({ timezoneId: 'Asia/Seoul' });
  const r = await ctx.request.post(`${base}/api/v1/login`, { data: { login, password } });
  if (!r.ok()) throw new Error(`login ${r.status()}`);
  return ctx.newPage();
}

module.exports = { hasBrowser, skipNoBrowser, ensureBuilt, launch, loggedInPage, ROOT };
