'use strict';
// Maintenance windows (S-31): is a signal inside one at a given instant? Pure functions; the engine applies them (S-30, B2b).
//   once:   [start_utc, end_utc)
//   weekly: on each listed weekday (Mon 1, Tue 2, Wed 4, Thu 8, Fri 16, Sat 32, Sun 64) of the window's time zone, from
//           local_start for duration_min ELAPSED minutes — a window across a clock change is still that many real minutes.
//           A local start that does not exist (spring forward: 02:30 on that day) starts as much later as the clock
//           jumped (03:30); one that happens twice (fall back) starts at the first. A window that crosses midnight belongs to the
//           day it started on.
// Scope: all | service_group (signal.service_group_id) | target (signal.target_id) | signal (signal.id).

const DAY = 86400000;
const fmts = new Map();
function parts(ms, tz) {
  if (!fmts.has(tz)) fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }));
  const p = Object.fromEntries(fmts.get(tz).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: p.weekday };
}
// offset of tz from UTC at instant ms, in ms (local = utc + offset)
function offset(ms, tz) {
  const p = parts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}
// the instant at which the local wall-clock time y-m-d h:mi happens in tz (rules above for a gap or an overlap)
function localToUtc(y, m, d, h, mi, tz) {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  const before = wall - offset(wall - DAY / 2, tz);   // read with the offset in force half a day earlier / later
  const after = wall - offset(wall + DAY / 2, tz);
  const ok = t => { const p = parts(t, tz); return p.y === y && p.m === m && p.d === d && p.h === h && p.mi === mi; };
  const hits = [before, after].filter(ok);
  if (hits.length) return Math.min(...hits);   // the first of two in an overlap
  return before;   // in a gap: as much later as the clock jumped (02:30 -> 03:30)
}
const BIT = { Mon: 1, Tue: 2, Wed: 4, Thu: 8, Fri: 16, Sat: 32, Sun: 64 };

function inWindow(w, atMs) {
  if (!w.enabled) return false;
  if (w.kind === 'once') return atMs >= new Date(w.start_utc).getTime() && atMs < new Date(w.end_utc).getTime();
  if (w.kind !== 'weekly') return false;
  const [hh, mm] = String(w.local_start).split(':').map(Number);
  const dur = w.duration_min * 60000;
  // the window may have started today or yesterday (local), at most 24 h ago
  for (const back of [0, 1]) {
    const p = parts(atMs - back * DAY, w.tz);
    const start = localToUtc(p.y, p.m, p.d, hh, mm, w.tz);
    const startDay = parts(start, w.tz);
    if (!(w.weekdays & BIT[startDay.wd])) continue;
    if (atMs >= start && atMs < start + dur) return true;
  }
  return false;
}

function applies(w, signal) {
  switch (w.scope) {
    case 'all': return true;
    case 'service_group': return signal.service_group_id != null && signal.service_group_id === w.scope_id;
    case 'target': return signal.target_id === w.scope_id;
    case 'signal': return signal.id === w.scope_id;
    default: return false;
  }
}

// the windows a signal is in at atMs (empty when none)
const activeFor = (windows, signal, atMs) => windows.filter(w => applies(w, signal) && inWindow(w, atMs));

module.exports = { inWindow, applies, activeFor, localToUtc };
