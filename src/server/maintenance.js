'use strict';
// Maintenance windows (S-31): is a signal inside one at a given instant? Pure functions; the engine applies them (S-30, B2b).
//   once:   [start_utc, end_utc)
//   weekly: on each listed weekday (Mon 1, Tue 2, Wed 4, Thu 8, Fri 16, Sat 32, Sun 64) of the window's time zone, from
//           local_start for duration_min ELAPSED minutes — a window across a clock change is still that many real minutes.
//           A local start that does not exist (spring forward: 02:30 on that day) starts as much later as the clock
//           jumped (03:30); one that happens twice (fall back) starts at the first. A window that crosses midnight belongs to the
//           day it started on.
// Scope: all | service_group (the signals of that service alone: the ones that name it, and the ones of a system linked to
//        it and to no other; what several services share is held only by a window on the system or the signal) | target (signal.target_id) | signal (signal.id).

const DAY = 86400000;
const fmts = new Map();
function parts(ms, tz) {
  if (!fmts.has(tz)) fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const p = Object.fromEntries(fmts.get(tz).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}
// offset of tz from UTC at instant ms, in ms (local = utc + offset)
function offset(ms, tz) {
  const p = parts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}
// the instant at which the local wall-clock time y-m-d h:mi happens in tz (rules above for a gap or an overlap)
function localToUtc(y, m, d, h, mi, tz) {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  // read with the offset in force a day earlier / later (a whole day: offsets reach +14 h, so half a day can already be
  // past the change)
  const before = wall - offset(wall - DAY, tz);
  const after = wall - offset(wall + DAY, tz);
  const ok = t => { const p = parts(t, tz); return p.y === y && p.m === m && p.d === d && p.h === h && p.mi === mi; };
  const hits = [before, after].filter(ok);
  if (hits.length) return Math.min(...hits);   // the first of two in an overlap
  return before;   // in a gap: as much later as the clock jumped (02:30 -> 03:30)
}
const WEEKDAY_BIT = [64, 1, 2, 4, 8, 16, 32];   // by Date.getUTCDay(): Sun 64, Mon 1 … Sat 32

// the start (ms) of the occurrence of w that covers atMs, or null
function startOf(w, atMs) {
  if (!w.enabled) return null;
  if (w.kind === 'once') { const a = new Date(w.start_utc).getTime(); return atMs >= a && atMs < new Date(w.end_utc).getTime() ? a : null; }
  if (w.kind !== 'weekly') return null;
  const [hh, mm] = String(w.local_start).split(':').map(Number);
  const dur = w.duration_min * 60000;
  // the window may have started today, yesterday or the day before — calendar days in the window's zone: a day can be
  // 23 or 25 hours, so a 1440-minute window started on a day before a 23-hour day is still on two days later
  const today = parts(atMs, w.tz);
  for (const back of [2, 1, 0]) {   // the earliest occurrence that still covers atMs (two can overlap across a clock change)
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d - back));
    if (!(w.weekdays & WEEKDAY_BIT[day.getUTCDay()])) continue;
    const start = localToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm, w.tz);
    if (atMs >= start && atMs < start + dur) return start;
  }
  return null;
}
const inWindow = (w, atMs) => startOf(w, atMs) != null;

// The occurrences [start, end) of w that end after fromMs, the earliest first (so one that is running comes first), at
// most n, looking `days` local days ahead. The same day arithmetic as startOf: an occurrence belongs to the local day
// it starts on. A window that is switched off has none.
function occurrences(w, fromMs, n = 3, days = 8) {
  if (!w.enabled || n < 1) return [];
  if (w.kind === 'once') { const a = new Date(w.start_utc).getTime(); const b = new Date(w.end_utc).getTime(); return b > fromMs ? [{ start: a, end: b }] : []; }
  if (w.kind !== 'weekly') return [];
  const [hh, mm] = String(w.local_start).split(':').map(Number);
  const dur = w.duration_min * 60000;
  const today = parts(fromMs, w.tz);
  const out = [];
  for (let d = -2; d <= days && out.length < n; d++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + d));
    if (!(w.weekdays & WEEKDAY_BIT[day.getUTCDay()])) continue;
    const start = localToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm, w.tz);
    if (start + dur > fromMs) out.push({ start, end: start + dur });
  }
  return out;
}

function applies(w, signal) {
  switch (w.scope) {
    case 'all': return true;
    // (signal.services: services.js withServices)
    case 'service_group': return signal.service_group_id != null ? signal.service_group_id === w.scope_id : !!signal.services && signal.services.length === 1 && signal.services[0] === w.scope_id;
    case 'target': return signal.target_id === w.scope_id;
    case 'signal': return signal.id === w.scope_id;
    default: return false;
  }
}

// the windows a signal is in at atMs (empty when none)
const activeFor = (windows, signal, atMs) => windows.filter(w => applies(w, signal) && inWindow(w, atMs));

module.exports = { inWindow, startOf, occurrences, applies, activeFor, localToUtc };
