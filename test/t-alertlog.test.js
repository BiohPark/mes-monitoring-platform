'use strict';
// The alert file rotates by size and never loses or splits a line (S-34).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAlertLog, settingsOf } = require('../src/server/alertlog');

const MIB = 1048576;
const lines = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);

test('alert file: rotates at max_bytes, keeps `keep` old files, whole lines only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-alog-'));
  const append = createAlertLog({ logDir: dir });
  const cfg = { file: 'alerts.log', max_bytes: MIB, keep: 2 };
  const f = path.join(dir, 'alerts.log');
  const big = n => JSON.stringify({ n, pad: 'x'.repeat(MIB / 2) });
  for (let n = 1; n <= 9; n++) await append(cfg, big(n));
  // two lines fill a file (each a little over half the limit): 1-2 | 3-4 | 5-6 | 7-8 | 9, and only two old files stay
  const read = p => lines(p).map(l => JSON.parse(l).n);
  assert.deepStrictEqual(read(f), [9]);
  assert.deepStrictEqual(read(`${f}.1`), [7, 8]);
  assert.deepStrictEqual(read(`${f}.2`), [5, 6]);
  assert.ok(!fs.existsSync(`${f}.3`), 'older files are removed');
  for (const p of [f, `${f}.1`, `${f}.2`]) assert.ok(fs.readFileSync(p, 'utf8').endsWith('\n'), 'every line is whole');
});

test('alert file: a rename that fails keeps writing to the same file and says so once a minute', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-alog-'));
  const events = []; let clock = 0; let broken = true;
  const io = { ...fs.promises, rename: async (a, b) => { if (broken) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fs.promises.rename(a, b); } };
  const append = createAlertLog({ logDir: dir, log: e => events.push(e), io, now: () => clock });
  const cfg = { max_bytes: MIB, keep: 3 };
  const f = path.join(dir, 'alerts.log');
  const big = n => JSON.stringify({ n, pad: 'x'.repeat(MIB) });
  await append(cfg, big(1));
  await append(cfg, big(2)); await append(cfg, big(3));
  assert.deepStrictEqual(lines(f).map(l => JSON.parse(l).n), [1, 2, 3], 'nothing is lost while the file cannot be renamed');
  assert.deepStrictEqual(events, [{ event: 'alert_log_rotate_failed', code: 'EBUSY' }], 'said once');
  clock += 61000;
  await append(cfg, big(4));
  assert.strictEqual(events.length, 2, 'and again after a minute');
  broken = false;
  await append(cfg, big(5));
  assert.deepStrictEqual(lines(f).map(l => JSON.parse(l).n), [5], 'rotated at the next write once the rename works');
  assert.deepStrictEqual(lines(`${f}.1`).map(l => JSON.parse(l).n), [1, 2, 3, 4]);
});

test('alert file: settings of a channel row — a name inside the log folder, limits with defaults', () => {
  assert.deepStrictEqual(settingsOf({}), { file: 'alerts.log', max_bytes: 10 * MIB, keep: 5 });
  assert.deepStrictEqual(settingsOf(null), { file: 'alerts.log', max_bytes: 10 * MIB, keep: 5 });
  assert.strictEqual(settingsOf({ file: '../../etc/passwd' }).file, 'passwd', 'never a path');
  assert.strictEqual(settingsOf({ file: 'C:\\x\\a.log' }).file, 'a.log');
  assert.strictEqual(settingsOf({ file: '..' }).file, 'alerts.log');
  assert.deepStrictEqual(settingsOf({ file: 'site.log', max_bytes: 5, keep: 500 }), { file: 'site.log', max_bytes: 10 * MIB, keep: 5 }, 'out of range: the default');
  assert.deepStrictEqual(settingsOf({ max_bytes: 2 * MIB, keep: 1 }), { file: 'alerts.log', max_bytes: 2 * MIB, keep: 1 });
});

test('alert file: a live file that cannot be renamed costs no old file, however often it is tried', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-alog-'));
  const f = path.join(dir, 'alerts.log');
  let locked = false;
  const io = { ...fs.promises, rename: async (a, b) => { if (locked && a === f) throw Object.assign(new Error('busy'), { code: 'EPERM' }); return fs.promises.rename(a, b); } };
  const append = createAlertLog({ logDir: dir, io });
  const cfg = { max_bytes: MIB, keep: 2 };
  const big = n => JSON.stringify({ n, pad: 'x'.repeat(MIB) });
  for (let n = 1; n <= 3; n++) await append(cfg, big(n));   // 1 | 2 | 3: two old files
  const old = () => [1, 2].map(i => lines(`${f}.${i}`).map(l => JSON.parse(l).n));
  assert.deepStrictEqual(old(), [[2], [1]]);
  locked = true;
  for (let n = 4; n <= 9; n++) await append(cfg, big(n));
  assert.deepStrictEqual(old(), [[2], [1]], 'the old files are untouched while the live file is held by someone else');
  assert.deepStrictEqual(lines(f).map(l => JSON.parse(l).n), [3, 4, 5, 6, 7, 8, 9]);
  // a staging file left by a run that died after moving the live file aside is finished by the next rotation
  locked = false;
  fs.renameSync(f, `${f}.rotating`);
  await append(cfg, big(10)); await append(cfg, big(11));
  assert.deepStrictEqual(lines(f).map(l => JSON.parse(l).n), [11]);
  assert.deepStrictEqual(old(), [[10], [3, 4, 5, 6, 7, 8, 9]]);
  assert.ok(!fs.existsSync(`${f}.rotating`));
});
