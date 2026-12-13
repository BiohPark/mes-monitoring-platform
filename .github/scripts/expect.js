'use strict';
// CI: run a built EMS and say how it must end.
// usage: node expect.js [--exit <code> --event <name> [--reason <r>]] [--or-event <name>] [--saw <name>] [--timeout <ms>] -- <command> [args...]
//   --exit/--event   the process must end by itself with this exit code after logging this event (a start refusal)
//   --or-event       ... or it is enough that this event is logged (the process is then stopped): either outcome passes
//   --saw            this event must also have been logged
// Log lines carry codes only, so what is printed here has no secrets.
const { spawn } = require('node:child_process');

const sep = process.argv.indexOf('--');
const opt = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 && i < sep ? process.argv[i + 1] : null; };
const [cmd, ...args] = process.argv.slice(sep + 1);
const want = { exit: opt('exit'), event: opt('event'), reason: opt('reason'), or: opt('or-event'), saw: opt('saw') };
if (sep < 0 || !cmd || (!want.event && !want.or)) { console.error('usage: expect.js [--exit <code> --event <name>] [--or-event <name>] [--saw <name>] -- <command>'); process.exit(2); }

const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
const events = []; let done = false; let buf = '';
const finish = (ok, why) => {
  if (done) return; done = true; clearTimeout(timer);
  if (child.exitCode == null) child.kill();
  console.log(JSON.stringify({ event: ok ? 'expect_ok' : 'expect_failed', why, want, last: events.slice(-10).map(e => [e.event, e.reason].filter(Boolean).join(':')) }));
  process.exitCode = ok ? 0 : 1;
};
const sawOk = () => !want.saw || events.some(e => e.event === want.saw);
const timer = setTimeout(() => finish(false, 'timeout'), Number(opt('timeout') || 60000));
child.stdout.on('data', d => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let o = null; try { o = JSON.parse(line); } catch { continue; }
    if (o && typeof o.event === 'string') events.push({ event: o.event, reason: o.reason });
    if (o && want.or && o.event === want.or) finish(sawOk(), sawOk() ? `event ${want.or}` : `missing ${want.saw}`);
  }
});
child.stderr.on('data', () => {});
child.on('error', e => finish(false, `spawn ${e.code || e.name}`));
child.on('close', code => {
  if (done) return;
  const hit = want.event && events.find(e => e.event === want.event && (!want.reason || e.reason === want.reason));
  if (!hit) return finish(false, `exited ${code} without ${want.event || want.or}`);
  if (String(code) !== String(want.exit)) return finish(false, `exit code ${code}, wanted ${want.exit}`);
  finish(sawOk(), sawOk() ? `exit ${code} after ${want.event}` : `missing ${want.saw}`);
});
