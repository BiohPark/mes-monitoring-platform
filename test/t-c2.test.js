'use strict';
// C2: a settings file prepared before the installation. `--check-settings` judges that one file and touches nothing else.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkSettings } = require('../src/server/settingscheck');
const { SETTINGS } = require('../src/server/envfile');
const { REASONS, EVENT_WORDS } = require('../src/server/reasons');
const { ensureBuilt } = require('./browser');

const root = path.join(__dirname, '..');
const W = { platform: 'win32' };
const base = ['MMP_DB_SERVER=db1.plant.example'];
const check = (lines, opts = W) => checkSettings(Buffer.from([...base, ...lines].join('\r\n'), 'utf8'), opts);
const said = (lines, opts) => check(lines, opts).problems.map(p => `${p.reason} ${p.name} ${p.line}`);

test('C2 what a settings file may say: numbers, switches, paths, the certificate, the web port', () => {
  assert.deepStrictEqual(said([]), []);
  assert.deepStrictEqual(checkSettings(Buffer.from('# nothing\n'), W).problems, [{ reason: 'required_missing', name: 'MMP_DB_SERVER', line: null }]);
  assert.deepStrictEqual(checkSettings(Buffer.from('MMP_DB_SERVER=\n'), W).problems, [{ reason: 'required_missing', name: 'MMP_DB_SERVER', line: 1 }], 'an empty value is no value, and its line is said');
  for (const n of ['MMP_PORT', 'MMP_DB_PORT']) {
    for (const v of ['0', '65536', 'abc', '8480.5', '-1', '1e3', '0x50']) assert.deepStrictEqual(said([`${n}=${v}`]), [`port_invalid ${n} 2`], v);
    for (const v of ['1', '65535']) assert.deepStrictEqual(said([`${n}=${v}`]), []);
  }
  for (const n of ['MMP_SHUTDOWN_MS', 'MMP_LOCK_CHECK_MS', 'MMP_TLS_CHECK_MS', 'MMP_MIGRATE_LOCK_MS']) { assert.deepStrictEqual(said([`${n}=5s`]), [`number_invalid ${n} 2`]); assert.deepStrictEqual(said([`${n}=5000`]), []); }
  for (const n of ['MMP_DB_TRUST_CERT', 'MMP_PLAIN_HTTP', 'MMP_HSTS', 'MMP_COOKIE_SECURE']) { for (const v of ['true', 'yes', '2']) assert.deepStrictEqual(said([`${n}=${v}`]), [`switch_invalid ${n} 2`], v); assert.deepStrictEqual(said([`${n}=0`]), []); }
  assert.deepStrictEqual(said(['MMP_DB_TRUST_CERT=1', 'MMP_DB_CA_FILE=C:\\certs\\ca.pem']), ['db_cert_config_conflict MMP_DB_CA_FILE 3']);
  assert.deepStrictEqual(said(['MMP_DB_TRUST_CERT=0', 'MMP_DB_CA_FILE=C:\\certs\\ca.pem']), []);
  // the web port: the server's own rule (tlsMode)
  assert.deepStrictEqual(said(['MMP_HOST=0.0.0.0']), ['plain_http_refused MMP_HOST 2']);
  assert.deepStrictEqual(said(['MMP_HOST=0.0.0.0', 'MMP_PLAIN_HTTP=1']), ['plain_http_needs_proxy MMP_PROXY null']);
  assert.deepStrictEqual(said(['MMP_HOST=0.0.0.0', 'MMP_TLS_PFX=C:\\x\\m.pfx', 'MMP_PLAIN_HTTP=1']), ['tls_config_conflict MMP_PLAIN_HTTP 4']);
  for (const ok of [['MMP_HOST=0.0.0.0', 'MMP_TLS_PFX=C:\\x\\m.pfx'], ['MMP_HOST=0.0.0.0', 'MMP_PLAIN_HTTP=1', 'MMP_PROXY=192.0.2.10'], ['MMP_HOST=127.0.0.1']]) assert.deepStrictEqual(said(ok), []);
});

test('A1 the directory settings of a prepared file: refused here, though MMP would start and only close that sign-in', () => {
  const ok = ['MMP_LDAP_URL=ldaps://dc1.plant.example', 'MMP_LDAP_DOMAIN=PLANT'];
  assert.deepStrictEqual(said(ok), []);
  assert.deepStrictEqual(said([...ok, 'MMP_LDAP_CA_FILE=C:\\ProgramData\\MMP\\config\\dc.pem', 'MMP_LDAP_MAX_FAILURES=5', 'MMP_LDAP_FAILURE_MINUTES=60']), []);
  assert.deepStrictEqual(said(['MMP_LDAP_DOMAIN=PLANT']), ['required_missing MMP_LDAP_URL null']);
  assert.deepStrictEqual(said(['MMP_LDAP_URL=dc1.plant.example', 'MMP_LDAP_DOMAIN=plant.example']), ['ldap_url_invalid MMP_LDAP_URL 2', 'ldap_domain_invalid MMP_LDAP_DOMAIN 3']);
  assert.deepStrictEqual(said([...ok, 'MMP_LDAP_MAX_FAILURES=0', 'MMP_LDAP_FAILURE_MINUTES=30m']), ['number_invalid MMP_LDAP_MAX_FAILURES 4', 'number_invalid MMP_LDAP_FAILURE_MINUTES 5']);
  assert.deepStrictEqual(said([...ok, 'MMP_LDAP_CA_FILE=dc.pem']), ['path_not_full MMP_LDAP_CA_FILE 4']);
  assert.deepStrictEqual(said([...ok, 'MMP_HOST=0.0.0.0', 'MMP_PLAIN_HTTP=1', 'MMP_PROXY=192.0.2.10']), ['ldap_needs_https MMP_LDAP_URL 2']);
});

test('C2 paths are full, and the folders whose permissions are replaced hold nothing else', () => {
  for (const n of ['MMP_TLS_PFX', 'MMP_DB_CA_FILE', 'MMP_SECRETS_FILE', 'MMP_LOG_DIR', 'MMP_RUN_DIR']) {
    for (const v of ['data\\x', 'C:data\\x', '\\data\\x', '.\\x', '%ProgramData%\\x', '\\\\srv\\share\\x', '/data/x']) assert.deepStrictEqual(said([`${n}=${v}`]), [`path_not_full ${n} 2`], `${n}=${v}`);
    assert.deepStrictEqual(said([`${n}=D:\\mmp data\\x`]), []); assert.deepStrictEqual(said([`${n}=D:/mmp/x`]), []);
  }
  for (const v of ['C:\\', 'C:\\ProgramData', 'c:\\programdata\\mmp', 'C:\\ProgramData\\MMP\\', 'C:/ProgramData/MMP/config', 'C:\\ProgramData\\MMP\\config\\logs', 'C:\\Windows\\Temp', 'C:\\Program Files', 'C:\\Program Files\\MMP', 'C:\\Program Files\\MMP\\ops', 'C:\\ProgramData\\MMP\\logs\\..']) {
    assert.deepStrictEqual(said([`MMP_LOG_DIR=${v}`]), ['path_collision MMP_LOG_DIR 2'], v); assert.deepStrictEqual(said([`MMP_RUN_DIR=${v}`]), ['path_collision MMP_RUN_DIR 2'], v);
  }
  assert.deepStrictEqual(said(['MMP_SECRETS_FILE=D:\\mmp\\secrets\\s.bin', 'MMP_LOG_DIR=D:\\mmp\\secrets']), ['path_collision MMP_LOG_DIR 3']);
  assert.deepStrictEqual(said(['MMP_TLS_PFX=D:\\mmp\\m.pfx', 'MMP_RUN_DIR=D:\\mmp']), ['path_collision MMP_RUN_DIR 3']);
  assert.deepStrictEqual(said(['MMP_SECRETS_FILE=D:\\mmp\\secrets\\s.bin', 'MMP_LOG_DIR=D:\\mmp\\secrets-logs', 'MMP_RUN_DIR=D:\\mmp\\run']), [], 'a name that only begins the same is another folder');
  // the standard folders, when the file does not name them: the setting that lies in one is the one to correct
  for (const n of ['MMP_SECRETS_FILE', 'MMP_DB_CA_FILE', 'MMP_TLS_PFX']) for (const d of ['logs', 'run\\x']) assert.deepStrictEqual(said([`${n}=C:\\ProgramData\\MMP\\${d}\\f`]), [`path_collision ${n} 2`], `${n} ${d}`);
  assert.deepStrictEqual(said(['MMP_DB_CA_FILE=C:\\ProgramData\\MMP\\logs\\ca.pem', 'MMP_LOG_DIR=D:\\logs']), []);
  // the folder of the secrets file gets permissions of its own as well
  for (const v of ['D:\\s.bin', 'C:\\s.bin', 'C:\\ProgramData\\s.bin', 'C:\\ProgramData\\MMP\\s.bin', 'C:\\Windows\\s.bin', 'C:\\Windows\\System32\\s.bin', 'C:\\Users\\s.bin', 'C:\\Program Files\\s.bin', 'C:\\Program Files\\MMP\\s.bin']) assert.deepStrictEqual(said([`MMP_SECRETS_FILE=${v}`]), ['path_collision MMP_SECRETS_FILE 2'], v);
  for (const v of ['C:\\ProgramData\\MMP\\secrets\\s.bin', 'C:\\ProgramData\\MMP\\config\\s.bin', 'D:\\mmp\\s.bin']) assert.deepStrictEqual(said([`MMP_SECRETS_FILE=${v}`]), [], v);
  assert.deepStrictEqual(said(['MMP_LOG_DIR=D:\\']), ['path_collision MMP_LOG_DIR 2'], 'a whole drive');
  assert.deepStrictEqual(said(['MMP_RUN_DIR=C:\\Program Files (x86)']), ['path_collision MMP_RUN_DIR 2']);
  assert.deepStrictEqual(said(['MMP_SECRETS_FILE=C:\\ProgramData\\MMP\\config\\mmp.env']), ['path_collision MMP_SECRETS_FILE 2']);
});

test('C2 a file both readers would not understand the same way, or that would not fit once installed, is refused', () => {
  const p = text => checkSettings(Buffer.from(text, 'utf8'), W).problems.map(x => `${x.reason} ${x.line}`);
  for (const c of ['\r', '\u0085', '\u2028', '\x07']) assert.deepStrictEqual(p(`MMP_DB_SERVER=a\nMMP_DB_NAME=b${c}c\n`), ['encoding 2'], JSON.stringify(c));
  assert.deepStrictEqual(p('MMP_DB_SERVER=a\n\tMMP_DB_NAME\t=\tb c\t\r\n'), [], 'tabs around are blanks');
  const pad = n => `MMP_DB_SERVER=a\n#${'x'.repeat(n)}\n`;
  assert.deepStrictEqual(p(pad(64 * 1024 - 100)), ['too_large null']); assert.deepStrictEqual(p(pad(60 * 1024)), []);
});

test('C2 the example is a file that passes, and it explains every setting', () => {
  const text = fs.readFileSync(path.join(root, 'examples/mmp.env.example'), 'utf8');
  for (const platform of ['win32', 'linux']) assert.deepStrictEqual(checkSettings(Buffer.from(text), { platform }).problems, []);
  const names = [...text.matchAll(/^#?(MMP_[A-Z_]+)=/gm)].map(m => m[1]);
  assert.deepStrictEqual([...new Set(names)].sort(), [...SETTINGS].sort());
  // ways (b) and (c), as the comments say to switch them on: (a) off, the lines of the way without their #
  const way = letter => { let on = false; return text.split(/\r?\n/).map(l => { const m = /^# \(([abc])\)/.exec(l); if (m) on = m[1] === letter; else if (/^# /.test(l)) on = false; return /^#?MMP_(HOST|TLS_PFX|PLAIN_HTTP|PROXY)=/.test(l) ? (on ? '' : '#') + l.replace(/^#/, '') : l; }).join('\n'); };
  for (const w of ['a', 'b', 'c']) assert.deepStrictEqual(checkSettings(Buffer.from(way(w)), W).problems, [], w);
});

test('C2 --check-settings: that one file, an exit code, our own words - nothing opened, written or repeated', () => {
  ensureBuilt();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmp-c2-'));
  const cfg = path.join(dir, 'config'); fs.mkdirSync(cfg);
  const file = path.join(cfg, 'mmp.env');
  const broken = path.join(dir, 'broken.env'); fs.writeFileSync(broken, 'MMP_NOPE=1\n');
  const run = (args, env = {}) => { const r = spawnSync(process.execPath, [path.join(root, 'dist/server.cjs'), '--check-settings', ...args], { cwd: cfg, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30000 }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  fs.writeFileSync(file, `MMP_DB_SERVER=plant-secret-host\nMMP_LOG_DIR=${path.join(dir, 'secretlogs')}\nMMP_TLS_PFX=${path.join(dir, 'not-there.pfx')}\n`);
  // the installation's own settings file is broken: it is not asked
  const ok = run([file], { MMP_SETTINGS_FILE: broken, MMP_LOG_DIR: path.join(dir, 'envlogs') });
  assert.deepStrictEqual([ok.code, ok.err], [0, '']);
  assert.match(ok.out, /^settings: ok\nsha256: [0-9a-f]{64}\n$/);
  assert.strictEqual(run(['mmp.env', '--no-settings']).code, 0, 'a relative path, and the flag the scripts add');
  fs.writeFileSync(file, 'MMP_DB_SERVER=plant-secret-host\nMMP_PORT=plant-secret-port\nMMP_LOG_DIR=plant-secret-dir\n');
  const bad = run([file]);
  assert.strictEqual(bad.code, 5); assert.match(bad.out, /^settings: refused\nsha256: [0-9a-f]{64}\ncode: settings_invalid\nproblem: port_invalid MMP_PORT line 2\nproblem: path_not_full MMP_LOG_DIR line 3\n$/);
  fs.writeFileSync(file, 'MMP_DB_SERVER=a\nMMP_DB_PASSWORD=plant-secret-pw\n');
  const sec = run([file]); assert.strictEqual(sec.code, 5); assert.match(sec.out, /code: env_file_secret\nproblem: secret_name line 2\n$/);
  fs.writeFileSync(file, 'MMP_DB_SERVER=a\nPLANT_SECRET_NAME=1\n');
  const unk = run([file]); assert.strictEqual(unk.code, 5); assert.match(unk.out, /code: env_file_invalid\nproblem: unknown_name line 2\n$/);
  const gone = run([path.join(cfg, 'plant-secret-gone.env')]); assert.deepStrictEqual([gone.code, gone.out], [5, 'settings: refused\ncode: env_file_missing\nproblem: no_file\n']);
  const none = run([]); assert.deepStrictEqual([none.code, none.out], [5, 'settings: refused\ncode: env_file_missing\nproblem: no_path\n']);
  const folder = run([cfg]); assert.strictEqual(folder.code, 5); assert.match(folder.out, /code: env_file_unreadable\n/);
  for (const r of [bad, sec, unk, gone, none, folder]) { assert.strictEqual(r.err, ''); assert.ok(!/plant.?secret|mmp-c2-/i.test(r.out), r.out); }
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['broken.env', 'config'], 'no log or run folder was made'); assert.deepStrictEqual(fs.readdirSync(cfg), ['mmp.env']);
});

test('C2 every word the check can say may be repeated in a share block', () => {
  const src = fs.readFileSync(path.join(root, 'src/server/settingscheck.js'), 'utf8');
  const codes = fs.readFileSync(path.join(root, 'ops/common.ps1'), 'utf8').match(/\$script:MmpCodes = @\(([\s\S]*?)\n\nfunction/)[1];
  const words = [...src.matchAll(/add\('([a-z_]+)'/g)].map(m => m[1]);
  assert.ok(words.length >= 7);
  for (const w of [...words, 'settings_invalid', 'plain_http_refused', 'plain_http_needs_proxy', 'tls_config_conflict']) { assert.ok(codes.includes(`'${w}'`), `common.ps1: ${w}`); assert.ok(EVENT_WORDS.has(w) || REASONS.has(w), `reasons.js: ${w}`); }
});
