'use strict';
// CI: start a built EMS (bundle or single executable) and wait for one log event on stdout, then stop it.
// usage: node smoke.js <event> <timeout_ms> [--get URL] -- <command> [args...]
//   bundle with a DB:   node smoke.js ready 60000 --get http://127.0.0.1:18480/ -- node dist/server.cjs
//   exe without a DB:   node smoke.js db_connect_failed 30000 -- dist/ems.exe   (proves the executable boots and loads its code)
// The platform logs codes only, so the printed lines carry no secrets.
const { spawn } = require('node:child_process');

const sep = process.argv.indexOf('--');
const [event, timeout] = process.argv.slice(2, 4);
const gi = process.argv.indexOf('--get');
const url = gi > 0 && gi < sep ? process.argv[gi + 1] : null;
const [cmd, ...args] = process.argv.slice(sep + 1);
if (!event || !(Number(timeout) > 0) || sep < 0 || !cmd) { console.error('usage: smoke.js <event> <timeout_ms> [--get URL] -- <command> [args...]'); process.exit(2); }

const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
const seen = [];
let done = false;
const finish = (ok, why) => {
  if (done) return; done = true;
  clearTimeout(timer);
  child.kill();
  console.log(JSON.stringify({ event: ok ? 'smoke_ok' : 'smoke_failed', want: event, why, last: seen.slice(-8) }));
  process.exitCode = ok ? 0 : 1;
};
const timer = setTimeout(() => finish(false, 'timeout'), Number(timeout));
let buf = '';
child.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let o = null; try { o = JSON.parse(line); } catch { /* not a log line */ }
    seen.push(o ? o.event : line.slice(0, 120));
    if (o && o.event === event) {
      if (!url) return finish(true, 'event');
      fetch(url).then(r => finish(r.ok, `GET ${url} -> ${r.status}`), e => finish(false, `GET ${url} -> ${e.code || e.name}`));
    }
  }
});
child.stderr.on('data', d => seen.push(String(d).split('\n')[0].slice(0, 120)));
child.on('exit', code => finish(false, `exited ${code}`));
child.on('error', e => finish(false, `spawn ${e.code || e.name}`));
