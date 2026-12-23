// How the monthly report writes its numbers (U4), without its words (strings.js is the screen's): two decimals cut,
// 100 % as 「100 %」, nothing to divide by (null) for 「산정 불가」, a duration as hours and minutes or "under a minute".
// Pure, so the rules are tested without a browser.
export function pct(v) {
  if (v == null || !Number.isFinite(v)) return null;
  if (v >= 1) return '100 %';
  return `${(Math.min(9999, Math.floor(Number((v * 10000).toPrecision(12)))) / 100).toFixed(2)} %`;   // (cut, not rounded: 99.999 % is not 100 %; 0.29 stays 29.00)
}
// -> null (nothing to say) | { zero } | { lt } (under a minute) | { h, m }
export function span(s) {
  if (s == null) return null;
  if (s === 0) return { zero: true };
  if (s < 60) return { lt: true };
  return { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) };
}
// the month ('YYYY-MM') an instant is in, in a zone
export const monthOf = (at, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).format(new Date(at)).slice(0, 7);
// the lowest and highest availability among the signals that have one, and how many have one
export function availRange(rows) {
  const v = rows.map(r => r.availability).filter(x => x != null);
  return { n: v.length, lo: v.length ? Math.min(...v) : null, hi: v.length ? Math.max(...v) : null };
}
