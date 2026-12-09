'use strict';
// CI: start the built bundle the way production does — after `--migrate-only` (schema owner), as a login that is only a
// member of ems_runtime (S-25). Creates that login with a fresh random password (never printed), then runs smoke.js.
// usage: node smoke-runtime.js <database> <smoke.js args...>
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runtimeLogin } = require('../../test/helpers');

const [db, ...args] = process.argv.slice(2);
runtimeLogin('ci_smoke', db).then(rt => {
  const child = spawn(process.execPath, [path.join(__dirname, 'smoke.js'), ...args], { stdio: 'inherit', env: { ...process.env, ...rt.env } });
  child.on('exit', code => { process.exitCode = code; });
}, e => { console.error(JSON.stringify({ event: 'runtime_login_failed', code: e.code || e.name, number: e.number })); process.exitCode = 1; });
