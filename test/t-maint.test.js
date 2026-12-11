'use strict';
// maintenance.js: once boundaries, weekly days and midnight, elapsed minutes across a clock change, gaps and overlaps,
// scope matching. No database.
const test = require('node:test');
const assert = require('node:assert');
const { inWindow, startOf, applies, activeFor, localToUtc } = require('../src/server/maintenance');

const at = s => Date.parse(s);
const weekly = o => ({ kind: 'weekly', enabled: true, tz: 'Asia/Seoul', ...o });

test('once: start included, end excluded, disabled never', () => {
  const w = { kind: 'once', enabled: true, start_utc: '2026-12-10T01:00:00Z', end_utc: '2026-12-10T03:00:00Z' };
  assert.deepStrictEqual(['00:59:59', '01:00:00', '02:59:59', '03:00:00'].map(x => inWindow(w, at(`2026-12-10T${x}Z`))), [false, true, true, false]);
  assert.strictEqual(inWindow({ ...w, enabled: false }, at('2026-12-10T02:00:00Z')), false);
});

test('weekly: listed days only, local time, a window across midnight belongs to its start day', () => {
  // Mon 23:00 KST for 120 min: Mon 23:30 in, Tue 00:30 in (started Monday), Tue 01:00 out; Tue 23:30 out (Tuesday not listed)
  const w = weekly({ weekdays: 1, local_start: '23:00', duration_min: 120 });
  // 2026-12-14 is a Monday. KST = UTC+9
  assert.strictEqual(inWindow(w, at('2026-12-14T14:30:00Z')), true, 'Mon 23:30 KST');
  assert.strictEqual(inWindow(w, at('2026-12-14T15:30:00Z')), true, 'Tue 00:30 KST, started Mon');
  assert.strictEqual(inWindow(w, at('2026-12-14T16:00:00Z')), false, 'Tue 01:00 KST, ended');
  assert.strictEqual(inWindow(w, at('2026-12-14T13:59:59Z')), false, 'Mon 22:59:59 KST');
  assert.strictEqual(inWindow(w, at('2026-12-15T14:30:00Z')), false, 'Tue 23:30 KST: Tuesday not listed');
  // Sun 00:30 KST, window Sat 23:00 + 120 (Sat = 32)
  const sat = weekly({ weekdays: 32, local_start: '23:00', duration_min: 120 });
  assert.strictEqual(inWindow(sat, at('2026-12-19T15:30:00Z')), true, 'Sun 00:30 KST, started Sat');
  // a full day
  const day = weekly({ weekdays: 127, local_start: '00:00', duration_min: 1440 });
  assert.strictEqual(inWindow(day, at('2026-12-16T05:00:00Z')), true);
});

test('time zone with clock changes: gap, overlap, elapsed minutes', () => {
  const ny = 'America/New_York';
  // 2026-03-08 02:30 does not exist in New York (02:00 -> 03:00): starts at 03:30 EDT = 07:30Z
  assert.strictEqual(new Date(localToUtc(2026, 3, 8, 2, 30, ny)).toISOString(), '2026-03-08T07:30:00.000Z');
  // 2026-11-01 01:30 happens twice: the first (EDT, UTC-4) = 05:30Z
  assert.strictEqual(new Date(localToUtc(2026, 11, 1, 1, 30, ny)).toISOString(), '2026-11-01T05:30:00.000Z');
  // a normal day
  assert.strictEqual(new Date(localToUtc(2026, 12, 10, 9, 0, ny)).toISOString(), '2026-12-10T14:00:00.000Z');
  // Sunday 2026-11-01 01:00 local for 120 elapsed minutes: 05:00Z .. 07:00Z (the clock shows 01:00 -> 01:00 -> 02:00)
  const w = weekly({ tz: ny, weekdays: 64, local_start: '01:00', duration_min: 120 });
  assert.deepStrictEqual(['04:59', '05:00', '06:59', '07:00'].map(x => inWindow(w, at(`2026-11-01T${x}:00Z`))), [false, true, true, false]);
  // Sunday 2026-03-08 01:30 for 60 elapsed minutes: 06:30Z .. 07:30Z (the clock shows 01:30 -> 03:30)
  const s = weekly({ tz: ny, weekdays: 64, local_start: '01:30', duration_min: 60 });
  assert.deepStrictEqual(['06:29', '06:30', '07:29', '07:30'].map(x => inWindow(s, at(`2026-03-08T${x}:00Z`))), [false, true, true, false]);
});

test('a day of 23 or 25 hours, and zones beyond UTC+12', () => {
  // Sunday 2026-03-08 in New York has 23 hours: Sun 23:30 EDT + 90 min still covers Mon 00:30 EDT (04:30Z)
  const ny = weekly({ tz: 'America/New_York', weekdays: 64, local_start: '23:30', duration_min: 90 });
  assert.deepStrictEqual(['03:29', '03:30', '04:30', '04:59', '05:00'].map(x => inWindow(ny, at(`2026-03-09T${x}:00Z`))), [false, true, true, true, false]);
  // Sunday 2026-11-01 has 25 hours: Sun 23:30 EST = 04:30Z Mon
  const ny2 = weekly({ tz: 'America/New_York', weekdays: 64, local_start: '23:30', duration_min: 60 });
  assert.deepStrictEqual(['04:29', '04:30', '05:29', '05:30'].map(x => inWindow(ny2, at(`2026-11-02T${x}:00Z`))), [false, true, true, false]);
  // Auckland (UTC+12/+13): 2026-09-27 02:30 does not exist (02:00 -> 03:00 NZDT): 03:30 NZDT = 14:30Z the day before
  const ak = 'Pacific/Auckland';
  assert.strictEqual(new Date(localToUtc(2026, 9, 27, 2, 30, ak)).toISOString(), '2026-09-26T14:30:00.000Z');
  // 2026-04-05 02:30 happens twice (03:00 NZDT -> 02:00 NZST): the first, NZDT (+13) = 13:30Z
  assert.strictEqual(new Date(localToUtc(2026, 4, 5, 2, 30, ak)).toISOString(), '2026-04-04T13:30:00.000Z');
  // a 1440-minute window started the day before a 23-hour day reaches the day after it: Santiago, Sat 2026-09-05 23:30
  // (-04, 03:30Z), Sunday has 23 hours, the window ends Mon 00:30 (-03) = 03:30Z on the 7th
  const scl = weekly({ tz: 'America/Santiago', weekdays: 32, local_start: '23:30', duration_min: 1440 });
  assert.deepStrictEqual(['2026-09-06T03:29', '2026-09-06T03:30', '2026-09-07T03:15', '2026-09-07T03:30'].map(x => inWindow(scl, at(`${x}:00Z`))), [false, true, true, false]);
  // two occurrences overlap across a clock change: the earliest one is the one that started the window
  const nyd = weekly({ tz: 'America/New_York', weekdays: 64 + 1, local_start: '00:30', duration_min: 1440 });
  assert.strictEqual(startOf(nyd, at('2026-03-09T05:00:00Z')), at('2026-03-08T05:30:00Z'));
  // Kiritimati (UTC+14), no clock changes
  assert.strictEqual(new Date(localToUtc(2026, 12, 10, 9, 0, 'Pacific/Kiritimati')).toISOString(), '2026-12-09T19:00:00.000Z');
});

test('scope', () => {
  const sig = { id: 7, target_id: 3, service_group_id: 2 };
  assert.deepStrictEqual(
    [{ scope: 'all' }, { scope: 'signal', scope_id: 7 }, { scope: 'signal', scope_id: 8 }, { scope: 'target', scope_id: 3 }, { scope: 'service_group', scope_id: 2 }, { scope: 'service_group', scope_id: 9 }].map(w => applies(w, sig)),
    [true, true, false, true, true, false]);
  assert.strictEqual(applies({ scope: 'service_group', scope_id: 2 }, { id: 1, target_id: 1, service_group_id: null }), false);
  const once = { kind: 'once', enabled: true, start_utc: '2026-12-10T00:00:00Z', end_utc: '2026-12-11T00:00:00Z' };
  assert.deepStrictEqual(activeFor([{ ...once, id: 1, scope: 'all' }, { ...once, id: 2, scope: 'target', scope_id: 4 }], sig, at('2026-12-10T12:00:00Z')).map(w => w.id), [1]);
});
