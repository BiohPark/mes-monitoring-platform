// Chart arithmetic for the signal detail: no DOM, no React, no strings (test/t-chart.test.js runs it in Node).
// Times are UTC milliseconds, x is in pixels of a plot `w` wide over [from, to). Nothing here invents a value:
// a failed sample and a silence longer than the signal's gap_after_s (its stale rule plus one collection interval) break the line, an hour is drawn over the hour it summarizes.
export const HOUR = 3600e3;
export const DAY = 24 * HOUR;
// one pixel column can hold several states: the worst is drawn (the order of the board's roll-up, then the quiet ones)
export const STATE_ORDER = ['red', 'unknown', 'amber', 'hold', 'disabled', 'green', 'cut', 'none'];
const ms = t => (typeof t === 'number' ? t : Date.parse(t));
export const xOf = (t, from, to, w) => ((t - from) / (to - from)) * w;

// --- y: the values with 5 % of room; a threshold is part of the scale only when it is near the values (within half
// their span), otherwise it is reported as off the scale instead of flattening the line
export function yDomain(values, policy) {
  const vs = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!vs.length) return null;
  let lo = Math.min(...vs); let hi = Math.max(...vs);
  const span = hi - lo || Math.max(1, Math.abs(hi) * 0.1);
  const lines = []; const off = [];
  for (const kind of ['amber', 'red']) {
    const v = policy ? policy[`${kind}_on`] : null;
    if (typeof v !== 'number') continue;
    if (v >= lo - span / 2 && v <= hi + span / 2) lines.push({ kind, value: v });
    else off.push({ kind, value: v, side: v > hi ? 'above' : 'below' });
  }
  for (const l of lines) { lo = Math.min(lo, l.value); hi = Math.max(hi, l.value); }
  const pad = (hi - lo || span) * 0.05;
  return { lo: lo - pad, hi: hi + pad, lines, off };
}
export const yOf = (v, d, h) => h - ((v - d.lo) / (d.hi - d.lo)) * h;

// --- raw samples: runs of consecutive good values. A failed sample ends a run; so does a silence longer than gapS.
export function rawRuns(points, gapS) {
  const runs = []; let cur = null; let last = null;
  for (const p of points) {
    const t = ms(p.t);
    if (p.q !== 'ok' || typeof p.v !== 'number') { cur = null; last = null; continue; }
    if (!cur || (gapS > 0 && last != null && t - last > gapS * 1000)) { cur = []; runs.push(cur); }
    cur.push({ t, v: p.v }); last = t;
  }
  return runs;
}

// --- hourly points: each is the hour [t, t + 1 h). More hours than pixels: hours sharing a column are merged
// (lowest min, highest max, mean weighted by the number of good samples), so a spike is never averaged away. An hour
// without values is never merged with one that has them: the hole stays a hole in the mean line.
export function hourCols(points, from, to, w) {
  const cols = [];
  const perCol = points.length > w;
  for (const p of points) {
    const t0 = Math.max(ms(p.t), from); const t1 = Math.min(ms(p.t) + HOUR, to);
    if (!(t1 > t0)) continue;
    const c = { t0, t1, min: p.ok ? p.min : null, max: p.ok ? p.max : null, sum: p.ok ? p.avg * p.ok : 0, ok: p.ok || 0, tf: p.tf || 0, cf: p.cf || 0, provisional: !!p.provisional };
    const prev = cols[cols.length - 1];
    if (perCol && prev && Math.floor(xOf(prev.t0, from, to, w)) === Math.floor(xOf(t0, from, to, w)) && prev.t1 === ms(p.t) && (prev.ok > 0) === (c.ok > 0)) {
      prev.t1 = t1; prev.ok += c.ok; prev.sum += c.sum; prev.tf += c.tf; prev.cf += c.cf; prev.provisional = prev.provisional || c.provisional;
      prev.min = prev.min == null ? c.min : c.min == null ? prev.min : Math.min(prev.min, c.min);
      prev.max = prev.max == null ? c.max : c.max == null ? prev.max : Math.max(prev.max, c.max);
    } else cols.push(c);
  }
  return cols.map(c => ({ ...c, avg: c.ok ? c.sum / c.ok : null, x0: xOf(c.t0, from, to, w), x1: xOf(c.t1, from, to, w) }));
}
// the mean line joins neighbouring hours that both have values. A failed hour breaks it, and so do hours without a sample
// once they add up to gapS (an hourly source can leave one hour empty and be on time)
export function hourRuns(cols, gapS = 0) {
  const runs = []; let cur = null; let prev = null;
  for (const c of cols) {
    if (c.avg == null) { if (c.tf || c.cf) { cur = null; prev = null; } continue; }
    if (!cur || !prev || (c.t0 > prev.t1 && c.t0 - prev.t1 >= gapS * 1000)) { cur = []; runs.push(cur); }
    cur.push({ t: (c.t0 + c.t1) / 2, v: c.avg, provisional: c.provisional }); prev = c;
  }
  return runs;
}

// --- failures, one mark per pixel column and kind (both kinds in a column are both shown)
export function failMarks(points, step, from, to, w) {
  const by = new Map();
  for (const p of points) {
    const tf = step === 'raw' ? p.q === 'target_fail' : p.tf > 0; const cf = step === 'raw' ? p.q === 'collector_fail' : p.cf > 0;
    if (!tf && !cf) continue;
    // an hour is marked in the middle of the part of it that is on the axis
    const t = step === 'raw' ? ms(p.t) : (Math.max(ms(p.t), from) + Math.min(ms(p.t) + HOUR, to)) / 2;
    if (t < from || t >= to || (step !== 'raw' && ms(p.t) + HOUR <= from)) continue;
    const col = Math.min(w - 1, Math.floor(xOf(t, from, to, w)));
    const o = by.get(col) || { col, tf: false, cf: false }; o.tf = o.tf || tf; o.cf = o.cf || cf; by.set(col, o);
  }
  return [...by.values()].sort((a, b) => a.col - b.col);
}

// --- time without samples in [from, end): what the recorded state cannot show (a stopped engine records nothing).
// raw: a silence longer than gapS between two samples, before the first or after the last one. hour: hours in a row with
// no row or a row without any sample, once they add up to gapS — but not an hour that has only just begun (unless the
// silence before it goes on in it for two minutes: the hour before may not be summed up yet), nor the part of an hour before `from` (the hourly answer starts at the first whole hour). Every span is inside [from, end).
export function noSampleSpans(points, step, gapS, from, end) {
  const out = []; const limit = (gapS > 0 ? gapS : 300) * 1000;
  if (!(end > from)) return out;
  if (step === 'raw') {
    if (!(gapS > 0)) return out;   // stale_after_s 0 = the signal has no staleness rule: no silence is called a gap
    let last = from;
    for (const p of points) { const t = Math.min(ms(p.t), end); if (t - last > limit) out.push([last, t]); last = Math.max(last, t); }
    if (end - last > limit) out.push([last, end]);
    return out;
  }
  const have = new Set(points.filter(p => (p.ok || 0) + (p.tf || 0) + (p.cf || 0) > 0).map(p => ms(p.t)));
  for (let h = Math.ceil(from / HOUR) * HOUR; h < end; h += HOUR) {
    const a = Math.max(h, from); const b = Math.min(h + HOUR, end); const prev = out[out.length - 1];
    if (have.has(h) || (h + Math.min(limit, HOUR) > end && !(prev && prev[1] === a && end - h >= 120e3))) continue;
    if (prev && prev[1] === a) prev[1] = b; else out.push([a, b]);
  }
  return out.filter(([a, b]) => b - a >= limit);
}

// --- state band: start (the state at `from`, or null = no record) and the changes inside, oldest first, each with a
// `key`. Drawn up to `end` (the database's now when the range runs past it), on the x scale of [from, to).
// Returns rectangles [{ x0, x1, key }] in whole pixel columns, at most w of them; key 'none' = no record.
export function stateCols(start, changes, from, to, end, w) {
  const stop = Math.min(to, end);
  const worst = new Array(w).fill(null);
  const rank = k => { const i = STATE_ORDER.indexOf(k); return i < 0 ? STATE_ORDER.indexOf('unknown') : i; };
  const put = (a, b, key) => {
    const t0 = Math.max(a, from); const t1 = Math.min(b, stop);
    if (!(t1 > t0)) return;   // a state that lasted no time (two changes at the same instant) is in the table, not in the band
    const c0 = Math.max(0, Math.floor(xOf(t0, from, to, w))); const c1 = Math.min(w - 1, Math.ceil(xOf(t1, from, to, w)) - 1);
    for (let c = c0; c <= c1; c++) if (worst[c] == null || rank(key) < rank(worst[c])) worst[c] = key;
  };
  let key = start ? start.key : 'none'; let t = from;
  for (const ch of changes) { const at = ms(ch.at_utc); put(t, at, key); if (at >= t) t = at; key = ch.key; }
  put(t, stop, key);
  return mergeCols(worst);
}
function mergeCols(arr) {
  const rects = [];
  arr.forEach((k, c) => {
    if (k == null || k === false) return;
    const prev = rects[rects.length - 1];
    if (prev && prev.key === k && prev.x1 === c) prev.x1 = c + 1; else rects.push({ x0: c, x1: c + 1, key: k });
  });
  return rects;
}
// the no-sample spans as pixel columns, left out where the band says hold or off (not collecting is expected there)
export function gapCols(spans, stateRects, from, to, w) {
  const quiet = new Array(w).fill(false);
  for (const r of stateRects) if (r.key === 'hold' || r.key === 'disabled') for (let c = r.x0; c < r.x1; c++) quiet[c] = true;
  const on = new Array(w).fill(null);
  for (const [a, b] of spans) {
    const c0 = Math.max(0, Math.floor(xOf(a, from, to, w))); const c1 = Math.min(w - 1, Math.ceil(xOf(b, from, to, w)) - 1);
    for (let c = c0; c <= c1; c++) if (!quiet[c]) on[c] = 'gap';
  }
  return mergeCols(on);
}

// --- time zone arithmetic (the same rules as the server's maintenance.js) and axis ticks
const fmts = new Map();
function parts(t, tz) {
  if (!fmts.has(tz)) fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const p = Object.fromEntries(fmts.get(tz).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}
const offset = (t, tz) => { const p = parts(t, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000; };
// the instant a local date begins (where midnight does not exist, the first instant of that date)
export function localDayStart(y, m, d, tz) {
  const wall = Date.UTC(y, m - 1, d);
  const hits = [wall - offset(wall - DAY, tz), wall - offset(wall + DAY, tz)].filter(t => { const p = parts(t, tz); return p.y === y && p.m === m && p.d === d && p.h === 0 && p.mi === 0; });
  if (hits.length) return Math.min(...hits);
  let t = wall - offset(wall - DAY, tz);   // midnight skipped by a clock change: this lands after the jump; walk back to where the date starts
  for (let i = 0; i < 12 && parts(t - 900e3, tz).d === d; i++) t -= 900e3;
  return t;
}
const two = n => String(n).padStart(2, '0');
const STEPS = [5, 10, 15, 30, 60, 120, 180, 360, 720].map(m => m * 60e3);
// at most `max` ticks. Up to two days: round UTC instants labelled with the local clock time; longer: local midnights
// every k days labelled with the local date.
export function ticks(from, to, tz, max = 8) {
  const out = [];
  if (to - from <= 2 * DAY) {
    const step = STEPS.find(s => (to - from) / s <= max) || DAY;
    for (let t = Math.ceil(from / step) * step; t < to; t += step) { const p = parts(t, tz); out.push({ t, label: `${two(p.h)}:${two(p.mi)}` }); }
    return out;
  }
  const days = [];
  const p0 = parts(from, tz);
  for (let i = 0, wall = Date.UTC(p0.y, p0.m - 1, p0.d); i < 500; i++, wall += DAY) {
    const d = new Date(wall); const t = localDayStart(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), tz);
    if (t >= to) break;
    if (t >= from) days.push({ t, label: `${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}` });
  }
  const k = Math.ceil(days.length / max) || 1;
  return days.filter((_, i) => i % k === 0);
}

// --- SVG path text
const n1 = v => Math.round(v * 10) / 10;
export function linePath(runs, from, to, w, dom, h) {
  return runs.filter(r => r.length > 1).map(r => r.map((p, i) => `${i ? 'L' : 'M'}${n1(xOf(p.t, from, to, w))} ${n1(yOf(p.v, dom, h))}`).join('')).join('');
}
export const lonePoints = (runs, from, to, w, dom, h) => runs.filter(r => r.length === 1).map(r => ({ x: n1(xOf(r[0].t, from, to, w)), y: n1(yOf(r[0].v, dom, h)) }));
export function bandPath(cols, dom, h) {
  return cols.filter(c => c.min != null).map(c => { const y0 = n1(yOf(c.max, dom, h)); const y1 = Math.max(n1(yOf(c.min, dom, h)), y0 + 1); return `M${n1(c.x0)} ${y0}H${n1(c.x1)}V${y1}H${n1(c.x0)}Z`; }).join('');
}

// --- the sliding window: `to` is now rounded up to the minute; ranges of a day or more start on the hour, so an
// hourly answer has no partial first hour
export const RANGES = { '1h': HOUR, '6h': 6 * HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
export const REFRESH_MS = { '1h': 30e3, '6h': 30e3, '24h': 60e3, '7d': 300e3, '30d': 300e3 };
export function windowOf(range, now) {
  const to = Math.ceil(now / 60e3) * 60e3; let from = to - RANGES[range];
  if (RANGES[range] >= DAY) from = Math.floor(from / HOUR) * HOUR;
  return { from, to };
}
// what the pointer is over: the nearest raw sample; for hours, the one containing t (none over a missing hour)
export const containing = (cols, t) => cols.find(c => t >= c.t0 && t < c.t1) || null;
export function nearest(items, t, tOf) {
  let best = null; let d = Infinity;
  for (const it of items) { const x = Math.abs(tOf(it) - t); if (x < d) { d = x; best = it; } }
  return best;
}
// Which of the raw samples is being read: its time, and its place among those of the same time (a source may give two).
export const pickOf = (items, hit, tOf) => ({ t: tOf(hit), n: items.slice(0, items.indexOf(hit)).filter(x => tOf(x) === tOf(hit)).length });
// ... and the one that is after a refresh: the nearest when that time is gone, the last of them when there are fewer
export function picked(items, pick, tOf) {
  const hit = nearest(items, pick.t, tOf); if (!hit) return null;
  const same = items.filter(x => tOf(x) === tOf(hit));
  return tOf(hit) === pick.t ? same[Math.min(pick.n, same.length - 1)] : hit;
}
