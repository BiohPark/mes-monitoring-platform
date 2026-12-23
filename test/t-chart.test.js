'use strict';
// U1b chart arithmetic (src/web/chart.mjs): nothing hidden, nothing made up.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const load = () => import(pathToFileURL(path.join(__dirname, '../src/web/chart.mjs')).href);
const T0 = Date.parse('2026-12-01T00:00:00Z'); const MIN = 60e3; const HOUR = 3600e3; const DAY = 24 * HOUR;
const iso = t => new Date(t).toISOString();

test('chart: a failed sample and a silence break the line; a lone value is a point', async () => {
  const c = await load();
  const pts = [[0, 1, 'ok'], [1, 2, 'ok'], [2, null, 'target_fail'], [3, 4, 'ok'], [4, 5, 'ok'], [20, 6, 'ok'], [21, null, 'collector_fail']].map(([m, v, q]) => ({ t: iso(T0 + m * MIN), v, q }));
  const runs = c.rawRuns(pts, 300);
  assert.deepStrictEqual(runs.map(r => r.map(p => p.v)), [[1, 2], [4, 5], [6]], 'not joined across the failure, nor across 16 minutes of silence (stale 300 s)');
  assert.deepStrictEqual(c.rawRuns(pts, 3600).map(r => r.length), [2, 3], 'a longer stale limit joins the silence, never the failure');
  const dom = c.yDomain(pts.map(p => p.v), null);
  assert.ok(dom.lo < 1 && dom.hi > 6 && !('NaN' in dom), 'null is not a zero on the scale');
  assert.strictEqual(c.yDomain([null, null], null), null, 'no value: no scale');
  const d = c.linePath(runs, T0, T0 + HOUR, 600, dom, 200);
  assert.strictEqual((d.match(/M/g) || []).length, 2); assert.strictEqual(c.lonePoints(runs, T0, T0 + HOUR, 600, dom, 200).length, 1);
  const marks = c.failMarks([...pts, { t: iso(T0 + 2 * MIN + 1000), v: null, q: 'collector_fail' }], 'raw', T0, T0 + HOUR, 60);
  assert.deepStrictEqual(marks, [{ col: 2, tf: true, cf: true }, { col: 21, tf: false, cf: true }], 'both kinds in one column are both kept');
});

test('chart: thresholds near the values are on the scale, far ones are reported off it; one value still has a scale', async () => {
  const c = await load();
  const near = c.yDomain([10, 20], { amber_on: 24, red_on: 500 });
  assert.deepStrictEqual([near.lines, near.off], [[{ kind: 'amber', value: 24 }], [{ kind: 'red', value: 500, side: 'above' }]]);
  assert.ok(near.hi > 24 && near.hi < 30);
  const one = c.yDomain([7], { amber_on: null, red_on: 1 });
  assert.ok(one.lo < 7 && one.hi > 7 && one.off[0].side === 'below');
});

test('chart: 720 hours on 320 pixels keep the spike; an empty hour breaks the mean line; hours are drawn over their hour', async () => {
  const c = await load();
  const pts = Array.from({ length: 720 }, (_, i) => ({ t: iso(T0 + i * HOUR), min: 1, max: i === 333 ? 999 : 2, avg: 1.5, ok: 60, tf: i === 10 ? 1 : 0, cf: 0, provisional: i === 719 }));
  pts[400] = { ...pts[400], min: null, max: null, avg: null, ok: 0 };
  const cols = c.hourCols(pts, T0, T0 + 720 * HOUR, 320);
  assert.ok(cols.length <= 322, `${cols.length} columns (one per pixel, plus the split around the empty hour)`);
  assert.strictEqual(Math.max(...cols.map(x => x.max)), 999, 'the one-hour spike is still the maximum of its column');
  assert.ok(cols[cols.length - 1].provisional && Math.abs(cols[cols.length - 1].x1 - 320) < 1e-6);
  const few = c.hourCols(pts.slice(0, 3), T0 + 0.5 * HOUR, T0 + 2.5 * HOUR, 200);
  assert.deepStrictEqual(few.map(x => [x.x0, x.x1]), [[0, 50], [50, 150], [150, 200]], 'clipped to the axis, each over [t, t + 1 h)');
  // merged columns: the mean is weighted by the samples, and an empty hour is never merged away
  const wm = c.hourCols([{ t: iso(T0), min: 1, max: 1, avg: 1, ok: 1, tf: 0, cf: 0 }, { t: iso(T0 + HOUR), min: 5, max: 5, avg: 5, ok: 3, tf: 0, cf: 0 }, { t: iso(T0 + 2 * HOUR), min: null, max: null, avg: null, ok: 0, tf: 2, cf: 0 },
    { t: iso(T0 + 3 * HOUR), min: 9, max: 9, avg: 9, ok: 1, tf: 0, cf: 0 }], T0, T0 + 4 * HOUR, 2);
  assert.deepStrictEqual(wm.map(x => [x.avg, x.ok, x.tf]), [[4, 4, 0], [null, 0, 2], [9, 1, 0]], '(1 + 5 x 3) / 4; the failures-only hour keeps its own column');
  assert.deepStrictEqual(c.hourRuns(wm).map(r => r.length), [1, 1], 'and the mean line does not cross it');
  assert.deepStrictEqual(c.hourRuns(cols).map(r => r.length).length, 2, '720 hours on 320 columns: still broken at the empty hour');
  // an hour partly on the axis has its failure mark in the part that is on it
  assert.deepStrictEqual(c.failMarks([{ t: iso(T0), tf: 1, cf: 0 }, { t: iso(T0 - HOUR), tf: 1, cf: 0 }], 'hour', T0, T0 + 20 * MIN, 20), [{ col: 10, tf: true, cf: false }]);
  assert.strictEqual(c.containing(wm, T0 + 2.5 * HOUR).ok, 0); assert.strictEqual(c.containing(wm, T0 + 5 * HOUR), null);
  const gap = c.hourCols(pts.slice(398, 403), T0 + 398 * HOUR, T0 + 403 * HOUR, 500);
  assert.deepStrictEqual(c.hourRuns(gap).map(r => r.length), [2, 2]);
  const missing = c.hourRuns(c.hourCols([pts[0], pts[1], pts[3]], T0, T0 + 4 * HOUR, 400));
  assert.deepStrictEqual(missing.map(r => r.length), [2, 1], 'an hour without a row is not bridged');
  // a source collected every two hours leaves every other hour empty, and is on time (7 500 s = 2 h + 300 s)
  const alt = c.hourCols([0, 2, 4, 8].map(i => ({ t: iso(T0 + i * HOUR), min: 1, max: 1, avg: 1, ok: 1, tf: 0, cf: 0 })), T0, T0 + 9 * HOUR, 900);
  assert.deepStrictEqual(c.hourRuns(alt, 7500).map(r => r.length), [3, 1], 'one empty hour is joined, three are not');
  assert.deepStrictEqual(c.hourRuns(alt, 300).map(r => r.length), [1, 1, 1, 1]);
  const failed = c.hourCols([[0, 1], [1, 0], [2, 1]].map(([i, ok]) => ({ t: iso(T0 + i * HOUR), min: ok || null, max: ok || null, avg: ok || null, ok, tf: 1 - ok, cf: 0 })), T0, T0 + 3 * HOUR, 300);
  assert.deepStrictEqual(c.hourRuns(failed, 7500).map(r => r.length), [1, 1], 'an hour of failures always breaks it');
  assert.deepStrictEqual(c.failMarks(pts.slice(0, 24), 'hour', T0, T0 + DAY, 240), [{ col: 105, tf: true, cf: false }]);
});

test('chart: the state band — worst state of a column, nothing after as-of, no record before the first change', async () => {
  const c = await load();
  const ch = (m, key) => ({ at_utc: iso(T0 + m * MIN), key });
  // 60 columns of one minute; red for 30 s inside the 10th minute
  const rects = c.stateCols({ key: 'green' }, [{ at_utc: iso(T0 + 10 * MIN + 10e3), key: 'red' }, { at_utc: iso(T0 + 10 * MIN + 40e3), key: 'green' }, ch(30, 'amber'), ch(30, 'hold'), ch(40, 'disabled')], T0, T0 + HOUR, T0 + 45 * MIN, 60);
  assert.deepStrictEqual(rects, [{ x0: 0, x1: 10, key: 'green' }, { x0: 10, x1: 11, key: 'red' }, { x0: 11, x1: 30, key: 'green' }, { x0: 30, x1: 40, key: 'hold' }, { x0: 40, x1: 45, key: 'disabled' }],
    'a short Red owns its column; the amber that lasted no time is not drawn; nothing after as-of (x scale still from..to)');
  assert.deepStrictEqual(c.stateCols(null, [ch(20, 'green')], T0, T0 + HOUR, T0 + HOUR, 60), [{ x0: 0, x1: 20, key: 'none' }, { x0: 20, x1: 60, key: 'green' }]);
  assert.deepStrictEqual(c.stateCols({ key: 'red' }, [], T0, T0 + HOUR, T0 - 1, 60), [], 'a range wholly after as-of: nothing');
  assert.ok(c.stateCols({ key: 'green' }, Array.from({ length: 2000 }, (_, i) => ch(i * 0.02, i % 2 ? 'green' : 'red')), T0, T0 + HOUR, T0 + HOUR, 320).length <= 320);
  assert.strictEqual(c.stateCols({ key: 'green' }, [ch(1, 'unknown'), ch(1.2, 'amber')], T0, T0 + HOUR, T0 + HOUR, 60)[1].key, 'unknown', 'unknown outranks amber, as on the boards');
});

test('chart: time without samples is laid over the band, except where the band says hold or off', async () => {
  const c = await load();
  const raw = [0, 1, 2, 30, 31].map(m => ({ t: iso(T0 + m * MIN), v: 1, q: 'ok' }));
  assert.deepStrictEqual(c.noSampleSpans(raw, 'raw', 300, T0, T0 + HOUR), [[T0 + 2 * MIN, T0 + 30 * MIN], [T0 + 31 * MIN, T0 + HOUR]]);
  assert.deepStrictEqual(c.noSampleSpans([], 'raw', 300, T0, T0 + HOUR), [[T0, T0 + HOUR]]);
  assert.deepStrictEqual(c.noSampleSpans(raw, 'raw', 300, T0, T0 + 33 * MIN), [[T0 + 2 * MIN, T0 + 30 * MIN]], 'two quiet minutes at the end are not a gap yet');
  assert.deepStrictEqual(c.noSampleSpans(raw, 'raw', 0, T0, T0 + HOUR), [], 'a signal without a staleness rule (0) has no gaps by silence');
  const hours = [{ t: iso(T0), ok: 5, tf: 0, cf: 0 }, { t: iso(T0 + HOUR), ok: 0, tf: 0, cf: 0 }, { t: iso(T0 + 3 * HOUR), ok: 0, tf: 2, cf: 0 }];
  assert.deepStrictEqual(c.noSampleSpans(hours, 'hour', 300, T0, T0 + 4 * HOUR + MIN), [[T0 + HOUR, T0 + 3 * HOUR]], 'an empty row and a missing row; failures are samples; the hour that just began is not counted');
  assert.deepStrictEqual(c.noSampleSpans([{ t: iso(T0 + HOUR), ok: 1, tf: 0, cf: 0 }], 'hour', 300, T0 + 30 * MIN, T0 + 3 * HOUR), [[T0 + 2 * HOUR, T0 + 3 * HOUR]], 'the part of an hour before from is not called a gap (the answer starts at a whole hour)');
  assert.deepStrictEqual(c.noSampleSpans([{ t: iso(T0 + 50 * MIN), v: 1, q: 'ok' }], 'raw', 300, T0, T0 + 40 * MIN), [[T0, T0 + 40 * MIN]], 'a sample after the end does not stretch a gap past it');
  const one = [{ t: iso(T0), ok: 1, tf: 0, cf: 0 }];
  assert.deepStrictEqual(c.noSampleSpans(one, 'hour', 3900, T0, T0 + 3 * HOUR - MIN), [[T0 + HOUR, T0 + 3 * HOUR - MIN]], 'a silence goes on in the hour that is not over yet');
  assert.deepStrictEqual(c.noSampleSpans(one, 'hour', 3900, T0, T0 + 2 * HOUR + 4 * MIN), [], 'and is one only once it is long enough');
  assert.deepStrictEqual(c.noSampleSpans(one, 'hour', 3605, T0, T0 + 2 * HOUR + 10e3), [], 'an hour that has just closed is summed up within a minute');
  const sparse = [0, 2, 4, 8].map(i => ({ t: iso(T0 + i * HOUR), ok: 1, tf: 0, cf: 0 }));
  assert.deepStrictEqual(c.noSampleSpans(sparse, 'hour', 7500, T0, T0 + 9 * HOUR), [[T0 + 5 * HOUR, T0 + 8 * HOUR]], 'every two hours: only the longer silence is a gap');
  assert.deepStrictEqual(c.noSampleSpans(raw, 'raw', 3900, T0, T0 + HOUR), [], 'a raw gap waits for the interval too');
  const band = [{ x0: 0, x1: 20, key: 'green' }, { x0: 20, x1: 40, key: 'hold' }, { x0: 40, x1: 60, key: 'green' }];
  assert.deepStrictEqual(c.gapCols([[T0 + 10 * MIN, T0 + 50 * MIN]], band, T0, T0 + HOUR, 60), [{ x0: 10, x1: 20, key: 'gap' }, { x0: 40, x1: 50, key: 'gap' }]);
});

test('chart: ticks in the display time zone (45-minute offset, DST days), the sliding window', async () => {
  const c = await load();
  const kat = c.ticks(Date.parse('2026-12-01T00:00:00Z'), Date.parse('2026-12-08T00:00:00Z'), 'Asia/Kathmandu');
  assert.deepStrictEqual([kat.length, kat[0].label, new Date(kat[0].t).toISOString()], [7, '12-02', '2026-12-01T18:15:00.000Z'], 'midnight at +05:45');
  // New York, autumn change (2026-11-01): the day is 25 hours, midnights stay midnights
  const ny = c.ticks(Date.parse('2026-10-31T04:00:00Z'), Date.parse('2026-11-03T05:00:00Z'), 'America/New_York');
  assert.deepStrictEqual(ny.map(x => new Date(x.t).toISOString().slice(5, 16)), ['10-31T04:00', '11-01T04:00', '11-02T05:00']);
  // a skipped midnight: Santiago 2026-09-06 00:00 -> 01:00
  const scl = c.localDayStart(2026, 9, 6, 'America/Santiago');
  assert.strictEqual(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', dateStyle: 'short' }).format(new Date(scl)), '2026-09-06');
  assert.notStrictEqual(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', dateStyle: 'short' }).format(new Date(scl - 1)), '2026-09-06', 'the first instant of that date');
  const month = c.ticks(T0, T0 + 30 * DAY, 'Asia/Seoul');
  assert.ok(month.length <= 8 && month.length >= 5);
  const hour = c.ticks(T0 + 7 * MIN, T0 + 67 * MIN, 'Asia/Seoul');
  assert.deepStrictEqual(hour.map(x => x.label), ['09:10', '09:20', '09:30', '09:40', '09:50', '10:00']);
  const w = c.windowOf('1h', T0 + 30e3);
  assert.deepStrictEqual([w.to - T0, w.to - w.from], [MIN, HOUR]);
  assert.deepStrictEqual(c.windowOf('1h', T0 + 59e3), w, 'the same minute: the same window');
  const d = c.windowOf('7d', T0 + 20 * MIN + 1);
  assert.deepStrictEqual([d.from % HOUR, d.to - T0], [0, 21 * MIN], 'a long range starts on the hour');
});
