'use strict';
// The alert file rotates by size and never loses or splits a line (S-34).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAlertLog, settingsOf, fileNameOk } = require('../src/server/alertlog');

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

test('alert file: an old file held open costs one step of history at most, and the staging file is finished at the next write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-alog-'));
  const f = path.join(dir, 'alerts.log');
  let held = null;
  const io = { ...fs.promises, rename: async (a, b) => { if (held && a === held) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fs.promises.rename(a, b); } };
  const append = createAlertLog({ logDir: dir, io });
  const cfg = { max_bytes: MIB, keep: 3 };
  const big = n => JSON.stringify({ n, pad: 'x'.repeat(MIB) });
  const read = p => lines(p).map(l => JSON.parse(l).n);
  for (let n = 1; n <= 4; n++) await append(cfg, big(n));   // 1 | 2 | 3 | 4: every number taken
  assert.deepStrictEqual([read(`${f}.1`), read(`${f}.2`), read(`${f}.3`)], [[3], [2], [1]]);
  held = `${f}.1`;   // a reader holds the newest old file
  for (let n = 5; n <= 12; n++) await append(cfg, big(n));
  // the oldest went once (it was its turn); after that nothing more is removed however often the rotation is retried
  assert.deepStrictEqual([read(`${f}.1`), read(`${f}.3`)], [[3], [2]]);
  assert.ok(!fs.existsSync(`${f}.2`), 'the free number waits for the held file');
  assert.deepStrictEqual(read(`${f}.rotating`), [4], 'the file moved aside is kept');
  assert.deepStrictEqual(read(f), [5, 6, 7, 8, 9, 10, 11, 12], 'and every line since is in the live file');
  held = null;
  await append(cfg, big(13));
  assert.ok(!fs.existsSync(`${f}.rotating`));
  assert.deepStrictEqual([read(f), read(`${f}.1`), read(`${f}.2`), read(`${f}.3`)], [[13], [5, 6, 7, 8, 9, 10, 11, 12], [4], [3]], 'finished in order when the reader let go: only the oldest (2) made room');
  // a staging file left by a run that died is finished at the next write, not a whole file later
  fs.renameSync(f, `${f}.rotating`);
  await append(cfg, JSON.stringify({ n: 14 }));
  assert.ok(!fs.existsSync(`${f}.rotating`));
  assert.deepStrictEqual([read(f), read(`${f}.1`)], [[14], [13]]);
});

test('alert file: names that are not a plain file in the log folder are refused', () => {
  for (const n of ['alerts.log', 'site-1.alerts', 'a.b_c-d']) assert.ok(fileNameOk(n), n);
  for (const n of ['ems.log', 'EMS.LOG', 'ems.log.1', 'alerts.log.1', 'x.07', 'x.rotating', 'NUL', 'nul.log', 'CON', 'com1', 'LPT9.txt', 'trailing.', '.hidden', '..', 'a/b', 'a\\b', '', 'x'.repeat(65), null, 5]) assert.ok(!fileNameOk(n), String(n));
  assert.strictEqual(settingsOf({ file: 'ems.log' }).file, 'alerts.log');
  assert.strictEqual(settingsOf({ file: 'NUL' }).file, 'alerts.log');
});

test('alert file: a write that fails half way is taken back; a torn last line does not swallow the next one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-alog-'));
  const f = path.join(dir, 'alerts.log');
  let fail = false;
  const io = { ...fs.promises, open: async (...a) => { const fh = await fs.promises.open(...a); if (fail) { const w = fh.appendFile.bind(fh); fh.appendFile = async d => { await w(String(d).slice(0, 5)); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }; } return fh; } };
  const append = createAlertLog({ logDir: dir, io });
  await append({}, JSON.stringify({ n: 1 }));
  fail = true;
  await assert.rejects(append({}, JSON.stringify({ n: 2 })), e => e.code === 'ENOSPC');
  fail = false;
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"n":1}\n', 'the half line is gone');
  await append({}, JSON.stringify({ n: 2 }));
  assert.deepStrictEqual(lines(f), ['{"n":1}', '{"n":2}']);
  // a run that died while writing left half a line: it stays a line of its own
  fs.appendFileSync(f, '{"n":3,"pa');
  await append({}, JSON.stringify({ n: 4 }));
  assert.deepStrictEqual(lines(f), ['{"n":1}', '{"n":2}', '{"n":3,"pa', '{"n":4}']);
});
