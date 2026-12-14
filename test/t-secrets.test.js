'use strict';
// B5b: where secrets come from. The DPAPI file is opened by one Windows PowerShell; here that run is a function
// (the real one is exercised on Windows by the CI job that builds the executable).
const test = require('node:test');
const assert = require('node:assert');
const { loadSecrets, SCRIPT, ALLOWED } = require('../src/server/secrets');
const { runPowerShell } = require('../src/server/hostcheck');
const { verdict } = require('../src/server/diag-rules');
const { isEventCode } = require('../src/server/reasons');

const SECRET = 'S3cret-value-that-must-not-appear';
const out = values => `EMS_LANG=FullLanguage\r\nEMS_SECRETS=${Buffer.from(typeof values === 'string' ? values : JSON.stringify({ v: 1, values })).toString('base64')}\r\nEMS_DONE=1\r\n`;
const run = stdout => async () => ({ code: 'ok', exit: 0, ms: 5, stdout });
const base = { platform: 'win32', stat: () => ({}) };
const why = p => p.then(() => null, e => (e.code === 'secrets_unreadable' ? e.reason : `other:${e.message}`));

test('Secrets: the environment by default; a DPAPI file wins over it, name by name', async () => {
  const env = { EMS_DB_USER: 'ems_app', EMS_DB_PASSWORD: 'from-env' };
  const plain = await loadSecrets({ env, ...base, run: () => { throw new Error('PowerShell must not start without a file'); } });
  assert.strictEqual(plain.env, env);
  assert.deepStrictEqual(plain.info, { source: 'env', count: 0, ignored: 0, shadowed: [] });

  const fileEnv = { ...env, EMS_SECRETS_FILE: 'C:\\ProgramData\\EMS\\secrets\\secrets.bin', EMS_SRC_KEEP: 'env-only' };
  let seen = null;
  const r = await loadSecrets({ env: fileEnv, ...base, run: async o => { seen = o; return { code: 'ok', exit: 0, ms: 5, stdout: out({ EMS_DB_PASSWORD: SECRET, EMS_TLS_PFX_PASSWORD: 'pfx', EMS_SRC_READER_PASSWORD: 'rd', EMS_DB_USER: 'not-a-secret-name', PATH: 'x', EMS_SRC_bad: 'x', EMS_SRC_EMPTY: '', EMS_SRC_NUM: 5, EMS_SRC_LONG: 'x'.repeat(4097) }) }; } });
  assert.deepStrictEqual([r.env.EMS_DB_PASSWORD, r.env.EMS_TLS_PFX_PASSWORD, r.env.EMS_SRC_READER_PASSWORD, r.env.EMS_DB_USER, r.env.EMS_SRC_KEEP, r.env.PATH], [SECRET, 'pfx', 'rd', 'ems_app', 'env-only', undefined]);
  assert.deepStrictEqual(r.info, { source: 'dpapi', count: 3, ignored: 6, shadowed: ['EMS_DB_PASSWORD'], names: ['EMS_DB_PASSWORD', 'EMS_TLS_PFX_PASSWORD', 'EMS_SRC_READER_PASSWORD'] }, 'only secret names are taken; what is also a machine variable is named');
  assert.strictEqual(fileEnv.EMS_DB_PASSWORD, 'from-env', 'the environment given is not written');
  assert.ok(!('EMS_TLS_PFX_PASSWORD' in process.env) && !('EMS_SRC_READER_PASSWORD' in process.env), 'nor is process.env');
  // the run: our fixed script, the path through the child's environment, nothing of it on the command line
  assert.strictEqual(seen.script, SCRIPT);
  assert.deepStrictEqual(seen.extraEnv, { EMS_SECRETS_PATH: fileEnv.EMS_SECRETS_FILE });
  assert.ok(!SCRIPT.includes('"') && /Unprotect\(\$b, \$null, 'LocalMachine'\)/.test(SCRIPT) && !/secrets\.bin/.test(SCRIPT));
  // the result reads through to the environment it was given (on Windows that finds a variable whatever its case —
  // here an environment that does the same), lists both, and can be spread
  const winEnv = new Proxy({ ems_db_server: 'db.example', EMS_SECRETS_FILE: 'C:\\x\\s.bin' }, { get: (t, k) => (typeof k === 'string' ? t[Object.keys(t).find(x => x.toLowerCase() === k.toLowerCase())] : undefined) });
  const w = await loadSecrets({ env: winEnv, ...base, run: run(out({ EMS_DB_PASSWORD: SECRET })) });
  assert.deepStrictEqual([w.env.EMS_DB_SERVER, w.env.EMS_DB_PASSWORD, w.env.NOT_SET, 'EMS_DB_PASSWORD' in w.env], ['db.example', SECRET, undefined, true]);
  assert.deepStrictEqual(Object.keys({ ...w.env }).sort(), ['EMS_DB_PASSWORD', 'EMS_SECRETS_FILE', 'ems_db_server']);
  assert.strictEqual({ ...w.env, EMS_DB_PASSWORD: 'over' }.EMS_DB_PASSWORD, 'over');
  for (const n of ['EMS_DB_PASSWORD', 'EMS_TLS_PFX_PASSWORD', 'EMS_SRC_A', 'EMS_SRC_READER_PASSWORD_2']) assert.ok(ALLOWED.test(n), n);
  for (const n of ['EMS_DB_USER', 'EMS_ADMIN_PASSWORD', 'EMS_MIGRATE_PASSWORD', 'EMS_SRC_', 'EMS_SRC_a', 'PATH', ' EMS_DB_PASSWORD']) assert.ok(!ALLOWED.test(n), n);
});

test('Secrets: a configured file that cannot be opened is a refusal with a fixed reason — never the environment instead, never the content', async () => {
  const env = { EMS_SECRETS_FILE: 'C:\\x\\secrets.bin', EMS_DB_PASSWORD: 'from-env' };
  const L = (...lines) => `${lines.join('\r\n')}\r\n`;
  assert.strictEqual(await why(loadSecrets({ env, platform: 'linux', stat: () => ({}), run: run(out({})) })), 'not_windows');
  const no = code => () => { throw Object.assign(new Error(code), { code }); };
  assert.strictEqual(await why(loadSecrets({ env, platform: 'win32', stat: no('ENOENT'), run: run(out({})) })), 'file_missing');
  for (const c of ['EACCES', 'EPERM']) assert.strictEqual(await why(loadSecrets({ env, platform: 'win32', stat: no(c), run: run(out({})) })), 'file', 'there, but this account may not look: a permission to give, not a file to write');
  for (const code of ['timeout', 'spawn_failed', 'exit_nonzero', 'output_too_large']) assert.strictEqual(await why(loadSecrets({ env, ...base, run: async () => ({ code, exit: null, ms: 1, stdout: out({ EMS_DB_PASSWORD: SECRET }) }) })), `ps_${code}`);
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=FullLanguage', 'EMS_ERR=dpapi_8009000B')) })), 'dpapi_8009000B');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=FullLanguage', 'EMS_ERR=file')) })), 'file', 'the account cannot read the file');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=ConstrainedLanguage', 'EMS_ERR=load')) })), 'ps_language', 'the language mode is the cause, whatever failed after it');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=FullLanguage', 'EMS_ERR=load')) })), 'load');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=ConstrainedLanguage')) })), 'ps_language', 'stopped by the language mode before anything was tried');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(L('EMS_LANG=FullLanguage', 'EMS_ERR=<script>')) })), 'format', 'an error word that is not ours is not repeated');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run('') })), 'format');
  assert.strictEqual(await why(loadSecrets({ env, ...base, run: run(out({ EMS_DB_PASSWORD: SECRET }).replace('EMS_DONE=1', '')) })), 'format', 'cut off before the end');
  // content that is not what set-secret.ps1 writes: refused as "format", and the error carries none of it
  for (const bad of [`{"v":1,"values":{"EMS_DB_PASSWORD":"${SECRET}"`, `{"v":2,"values":{"EMS_DB_PASSWORD":"${SECRET}"}}`, `{"v":1,"values":["${SECRET}"]}`, `"${SECRET}"`, SECRET]) {
    const e = await loadSecrets({ env, ...base, run: run(out(bad)) }).then(() => null, x => x);
    assert.deepStrictEqual([e.code, e.reason], ['secrets_unreadable', 'format']);
    assert.ok(!JSON.stringify({ m: e.message, s: e.stack, ...e }).includes(SECRET), 'nothing of the content in the error');
  }
  // every reason is one the share text's event filter keeps, and the verdict names the problem
  for (const r of ['not_windows', 'file_missing', 'ps_timeout', 'ps_spawn_failed', 'ps_language', 'dpapi_8009000B', 'load', 'file', 'format', 'secrets_unreadable']) assert.ok(isEventCode(r), r);
  assert.ok(!isEventCode('dpapi_zz') && !isEventCode('ps_' + 'x'.repeat(40)));
  const v = s => verdict({ db: {}, config: { secrets: s } }).map(x => `${x.level}:${x.code}`).filter(x => /secrets/.test(x));
  assert.deepStrictEqual([v({ error: 'dpapi_8009000B' }), v({ source: 'dpapi', count: 2, ignored: 0, shadowed: ['EMS_DB_PASSWORD'] }), v({ source: 'dpapi', count: 2, ignored: 0, shadowed: [] }), v({ source: 'env', count: 0, ignored: 0, shadowed: [] })],
    [['fail:secrets_unreadable'], ['warn:secrets_shadowed'], [], []]);
});

test('Secrets: the PowerShell child gets the path and a minimal environment — no secret of the parent', async () => {
  let got = null;
  const fake = (cmd, args, opts) => { got = { cmd, args, env: opts.env, stdio: opts.stdio }; const { EventEmitter } = require('node:events'); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => {}; setImmediate(() => { c.stdout.emit('data', Buffer.from(out({ EMS_SRC_A: 'a' }))); c.emit('close', 0); }); return c; };
  const env = { SystemRoot: 'C:\\Windows', EMS_SECRETS_FILE: 'C:\\x\\secrets.bin', EMS_DB_PASSWORD: SECRET, EMS_SRC_TOKEN: SECRET, EMS_MIGRATE_PASSWORD: SECRET, USERNAME: 'ems-svc' };
  const r = await loadSecrets({ env, ...base, run: o => runPowerShell({ ...o, spawnFn: fake }) });
  assert.strictEqual(r.env.EMS_SRC_A, 'a');
  assert.ok(/powershell\.exe$/i.test(got.cmd) && got.args.includes('-NonInteractive') && got.args.includes('-NoProfile'));
  assert.strictEqual(got.args[got.args.length - 1], SCRIPT);
  assert.strictEqual(got.env.EMS_SECRETS_PATH, 'C:\\x\\secrets.bin');
  assert.ok(!JSON.stringify(got.env).includes(SECRET) && !JSON.stringify(got.args).includes(SECRET), 'no secret in the child\'s environment or arguments');
  assert.deepStrictEqual(got.stdio, ['ignore', 'pipe', 'ignore']);
});

test('Secrets: a stop while PowerShell runs ends the child at once', async () => {
  const { EventEmitter } = require('node:events');
  let killed = 0;
  const hang = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => { killed++; }; return c; };
  const ac = new AbortController();
  const t0 = Date.now();
  const p = loadSecrets({ env: { EMS_SECRETS_FILE: 'C:\\x\\s.bin' }, ...base, signal: ac.signal, run: o => runPowerShell({ ...o, spawnFn: hang }) });
  setTimeout(() => ac.abort(), 50);
  assert.strictEqual(await why(p), 'ps_aborted');
  assert.ok(killed === 1 && Date.now() - t0 < 2000);
});
