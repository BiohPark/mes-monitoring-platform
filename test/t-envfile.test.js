'use strict';
// C1: settings in one file (mmp.env). The parser and the precedence (no database), then the real process started with
// no setting in its environment.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse, locate, load, SETTINGS } = require('../src/server/envfile');
const { skipNoDb, freshDb, runtimeLogin, spawnMmp, dbEnv, freePort } = require('./helpers');
const { ensureBuilt } = require('./browser');

const P = text => parse(Buffer.from(text, 'utf8'));
const bad = text => { try { P(text); return null; } catch (e) { return `${e.code}:${e.reason}:${e.line || '-'}`; } };

test('C1 mmp.env: what a line may be, and what is refused with its line and a reason - never a name or a value', () => {
  assert.deepStrictEqual(P('\uFEFF# MMP settings\r\n\r\nMMP_DB_SERVER = sql.plant.example \r\n  MMP_PORT=8481\n  # indented comment\nMMP_DB_CA_FILE=C:\\certs\\ca #1 = old.pem\nMMP_TLS_PFX=\n').values,
    { MMP_DB_SERVER: 'sql.plant.example', MMP_PORT: '8481', MMP_DB_CA_FILE: 'C:\\certs\\ca #1 = old.pem' }, 'BOM, CRLF, blanks, the first "=" splits, "#" inside a value is text, an empty value is "not set"');
  assert.strictEqual(bad('MMP_DB_SERVER=a\nnot a setting line\n'), 'env_file_invalid:not_name_value:2');
  assert.strictEqual(bad('=value\n'), 'env_file_invalid:not_name_value:1');
  assert.strictEqual(bad('MMP_NO_SUCH=1\n'), 'env_file_invalid:unknown_name:1');
  assert.strictEqual(bad('PATH=C:\\x\n'), 'env_file_invalid:unknown_name:1');
  assert.strictEqual(bad('MMP_PORT=1\nMMP_PORT=2\n'), 'env_file_invalid:repeated_name:2');
  assert.strictEqual(bad('MMP_DB_NAME="mmp"\n'), 'env_file_invalid:quoted_value:1');
  assert.strictEqual(bad("MMP_DB_NAME='mmp'\n"), 'env_file_invalid:quoted_value:1');
  for (const n of ['MMP_DB_PASSWORD', 'MMP_TLS_PFX_PASSWORD', 'MMP_ADMIN_PASSWORD', 'MMP_MIGRATE_PASSWORD', 'MMP_DBA_PASSWORD', 'MMP_SRC_READER_PASSWORD', 'MMP_SRC_X']) assert.strictEqual(bad(`# c\n${n}=hunter2hunter2\n`), 'env_file_secret:secret_name:2', n);
  assert.strictEqual(bad('MMP_PORT=1\0\n'), 'env_file_invalid:encoding:-');
  assert.strictEqual((() => { try { parse(Buffer.from([0xff, 0xfe, 0x4d, 0x00])); } catch (e) { return e.reason; } })(), 'encoding', 'UTF-16');
  assert.strictEqual((() => { try { parse(Buffer.from([0x4d, 0x4d, 0x50, 0xc3, 0x28])); } catch (e) { return e.reason; } })(), 'encoding', 'not UTF-8');
  assert.strictEqual((() => { try { parse(Buffer.alloc(64 * 1024 + 1, 0x23)); } catch (e) { return e.reason; } })(), 'too_large');
  // a refusal carries nothing of the file's content
  for (const t of ['MMP_PORT=1\nplant-secret-host=x\n', 'MMP_SRC_TOKEN=tok-abcdef\n', 'MMP_DB_NAME="plantdb"\n']) { try { P(t); assert.fail('accepted'); } catch (e) { assert.ok(!/plant|tok-/.test(JSON.stringify({ ...e, message: e.message })), t); } }
  assert.ok(SETTINGS.includes('MMP_SECRETS_FILE') && !SETTINGS.includes('MMP_MIGRATIONS_DIR') && !SETTINGS.includes('MMP_DB_PASSWORD'));
});

test('C1 mmp.env: where it is looked for, and that it is the whole truth for settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-env-'));
  const file = path.join(dir, 'mmp.env');
  fs.writeFileSync(file, 'MMP_DB_SERVER=from-file\nMMP_PORT=9001\n');
  const A = extra => ['node', 'main', ...extra];
  assert.strictEqual(locate({ argv: A([]), env: {} }), null);
  assert.deepStrictEqual(locate({ argv: A(['--settings', file]), env: {} }), { file, explicit: true });
  assert.deepStrictEqual(locate({ argv: A([]), env: { MMP_SETTINGS_FILE: file } }), { file, explicit: true });
  assert.strictEqual(locate({ argv: A(['--no-settings']), env: { MMP_SETTINGS_FILE: file } }), null, '--no-settings: a tool run gets exactly what its caller gave');
  assert.throws(() => locate({ argv: A(['--settings']), env: {} }), e => e.code === 'env_file_missing' && e.reason === 'no_path');
  assert.throws(() => locate({ argv: A(['--settings', '--diagnose']), env: {} }), e => e.reason === 'no_path');
  // the installation's standard place, on Windows in the single executable only, and only when the file is there
  const std = 'C:\\ProgramData\\MMP\\config\\mmp.env';
  const win = extra => locate({ argv: A([]), env: { ProgramData: 'C:\\ProgramData' }, sea: true, platform: 'win32', ...extra });
  assert.strictEqual(win({ exists: () => false }), null);
  assert.strictEqual(win({ exists: () => true }).explicit, false);
  assert.strictEqual(win({ exists: f => f === std }).file, std, 'exactly the installation\'s file');
  assert.strictEqual(locate({ argv: A([]), env: {}, sea: false, platform: 'win32', exists: () => true }), null, 'development: nothing is picked up by itself');

  // settings from the file only; secrets and everything else from the environment
  const env = { PATH: '/bin', MMP_DB_SERVER: 'stale-machine', MMP_TLS_PFX: 'C:\\old.pfx', mmp_hosts: 'old.example', MMP_DB_PASSWORD: 'pw-from-env', MMP_SRC_READER_USER: 'reader', MMP_MIGRATE_USER: 'owner', MMP_MIGRATIONS_DIR: '/dev/migrations' };
  const r = load({ argv: A(['--settings', file]), env: { ...env, mmp_src_lower: 'x' } });
  assert.deepStrictEqual({ ...r.env }, { PATH: '/bin', MMP_DB_PASSWORD: 'pw-from-env', MMP_SRC_READER_USER: 'reader', MMP_MIGRATE_USER: 'owner', MMP_MIGRATIONS_DIR: '/dev/migrations', mmp_src_lower: 'x', MMP_DB_SERVER: 'from-file', MMP_PORT: '9001' },
    'a stale machine MMP_TLS_PFX does not come back; names are matched whatever their case');
  // a view, not a copy: what is not a setting is asked of the environment itself (on Windows that lookup ignores case)
  assert.strictEqual(r.env.MMP_DB_PASSWORD, 'pw-from-env'); assert.strictEqual(r.env.MMP_TLS_PFX, undefined); assert.strictEqual(r.env.mmp_db_server, 'from-file'); assert.strictEqual('MMP_HOSTS' in r.env, false); assert.strictEqual('PATH' in r.env, true);
  assert.deepStrictEqual(r.info, { source: 'env_file', file, names: 2, shadowed: ['MMP_DB_SERVER', 'MMP_HOSTS', 'MMP_TLS_PFX'] });
  assert.deepStrictEqual(load({ argv: A([]), env }).info, { source: 'environment', file: null, names: 0, shadowed: [] });
  assert.strictEqual(load({ argv: A([]), env }).env, env, 'no file: the environment as it is');
  assert.throws(() => load({ argv: A(['--settings', path.join(dir, 'nope.env')]), env }), e => e.code === 'env_file_missing' && e.reason === 'no_file');
  fs.writeFileSync(file, 'MMP_PORT=1\nMMP_DB_PASSWORD=x\n');
  assert.throws(() => load({ argv: A(['--settings', file]), env }), e => e.code === 'env_file_secret' && e.line === 2 && e.file === file);
});

test('C1 the real process: started from a settings file alone; a bad file is a refusal written where the log is looked for', { skip: skipNoDb, timeout: 180000 }, async () => {
  ensureBuilt();
  const pool = await freshDb('envf');
  const rt = await runtimeLogin('envf', 'mmp_t_envf');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-envf-'));
  const cfgDir = path.join(root, 'config'); fs.mkdirSync(cfgDir);
  const file = path.join(cfgDir, 'mmp.env');
  const logs = path.join(root, 'my logs'); const run = path.join(root, 'run');
  const port = await freePort();
  const d = dbEnv();
  const write = extra => fs.writeFileSync(file, ['# test', `MMP_DB_SERVER=${d.MMP_DB_SERVER}`, `MMP_DB_PORT=${d.MMP_DB_PORT}`, 'MMP_DB_NAME=mmp_t_envf', `MMP_DB_USER=${rt.login}`, 'MMP_DB_TRUST_CERT=1', `MMP_PORT=${port}`, `MMP_LOG_DIR=${logs}`, `MMP_RUN_DIR=${run}`, ...extra].join('\r\n') + '\r\n');
  // the child's environment: the password and what the system needs - no setting. A wrong setting in it is ignored.
  const bare = { PATH: process.env.PATH, MMP_DB_PASSWORD: rt.password, MMP_DB_SERVER: 'no-such-host.invalid', MMP_LOG_DIR: '', MMP_RUN_DIR: '' };
  const start = args => { const e = spawnMmp({}, args); return e; };
  try {
    write([]);
    // (spawnMmp merges its own log / run folders into the environment: with a file they are ignored)
    const e = spawnMmp(bare, ['--settings', file]);
    const ready = await e.wait('ready', 60000);
    assert.strictEqual(ready.port, port, 'the port from the file');
    assert.ok(e.events.some(x => x.event === 'env_shadowed' && x.count >= 1), 'the ignored machine settings are said');
    assert.ok(fs.existsSync(path.join(logs, 'mmp.log')), 'the log folder from the file (a path with a space)');
    assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status < 600, true);
    e.child.kill('SIGTERM'); await e.exited;
    // --diagnose says where the settings came from, and how many were shadowed (a count: the names stay on the machine)
    const dg = spawnMmp(bare, ['--diagnose', '--settings', file]); let out = ''; dg.child.stdout.on('data', x => { out += x; }); await dg.exited;
    assert.match(out, /^config\.source: env_file$/m); assert.match(out, /^config\.env_file_names: 8$/m); assert.match(out, /^config\.env_shadowed: [1-9]/m); assert.match(out, /^verdict\.warn: .*env_shadowed/m);
    assert.ok(!out.includes('no-such-host') && !out.includes(root));
    // a bad file: exit 5, the reason and the line in the log beside the file's folder (root\logs), nothing of its content
    write(['MMP_SRC_READER_PASSWORD=plant-secret-1234']);
    const r1 = spawnMmp(bare, ['--settings', file]);
    assert.strictEqual(await r1.exited, 5);
    const ev = r1.events.find(x => x.event === 'env_file_secret');
    assert.deepStrictEqual([ev.reason, ev.line], ['secret_name', 10]);
    assert.ok(!JSON.stringify(r1.events).includes('plant-secret'));
    assert.match(fs.readFileSync(path.join(root, 'logs', 'mmp.log'), 'utf8'), /"env_file_secret"/, 'written beside the settings folder, where the installation\'s log is');
    write(['MMP_NOPE=1']);
    const r2 = spawnMmp(bare, ['--settings', file]); assert.strictEqual(await r2.exited, 5); assert.ok(r2.events.some(x => x.event === 'env_file_invalid' && x.reason === 'unknown_name'));
    const r3 = spawnMmp(bare, ['--settings', path.join(cfgDir, 'gone.env')]); assert.strictEqual(await r3.exited, 5); assert.ok(r3.events.some(x => x.event === 'env_file_missing'));
    // --diagnose on a bad file reports it and still answers (exit 0)
    const d2 = spawnMmp(bare, ['--diagnose', '--settings', file]); let o2 = ''; d2.child.stdout.on('data', x => { o2 += x; });
    assert.strictEqual(await d2.exited, 0); assert.match(o2, /^config\.env_file_error: env_file_invalid unknown_name line=10$/m); assert.match(o2, /^verdict\.fail: .*env_file_unusable/m);
    // --no-settings: a tool run uses exactly its caller's environment
    // (the file named by the variable is one the executable refuses: read at all, and the run would end with exit 5)
    write(['MMP_NOPE=1']);
    const st = spawnMmp({ ...rt.env, MMP_SETTINGS_FILE: file, MMP_DB_NAME: 'mmp_t_envf' }, ['--schema-status', '--no-settings']); let o3 = ''; st.child.stdout.on('data', x => { o3 += x; });
    assert.strictEqual(await st.exited, 0); assert.match(o3, /^applied_max: \d+$/m); assert.match(o3, /^pending: 0$/m);
    assert.strictEqual(await spawnMmp({ ...rt.env, MMP_SETTINGS_FILE: file, MMP_DB_NAME: 'mmp_t_envf' }, ['--schema-status']).exited, 5, 'without the flag the bad file is a refusal');
    // --version alone answers whatever the file; together with another mode it is that mode, and the refusal stands
    assert.strictEqual(await spawnMmp({ MMP_SETTINGS_FILE: file }, ['--version']).exited, 0);
    assert.strictEqual(await spawnMmp({ ...rt.env, MMP_SETTINGS_FILE: file }, ['--version', '--schema-status']).exited, 5);
    void start;
  } finally { await pool.close(); }
});
