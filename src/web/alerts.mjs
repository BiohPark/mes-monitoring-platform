// The alert console's arithmetic (U2a), without the screen: the order of the queue, the choices for when an
// acknowledgement ends, the fixed chart window of an address, an alert's own window, its timeline.
const MIN = 60e3; const HOUR = 3600e3; const DAY = 86400e3;
export const FIXED_MAX = 60 * DAY;   // hourly values for that long fit one answer (the chart draws raw or hourly values)

// never acknowledged -> unacknowledged again (an acknowledgement ran out) -> acknowledged; the oldest first in each
export const group = a => (a.status === 'ack' ? 2 : a.ack_ended ? 1 : 0);
const idNum = a => Number(a.id);
export const sortActive = rows => [...rows].sort((a, b) => group(a) - group(b) || Date.parse(a.opened_utc) - Date.parse(b.opened_utc) || idNum(a) - idNum(b));
export const mineOf = (a, login) => a.ack_by === login || a.assignee === login;
export const alertId = v => (/^[1-9]\d{0,15}$/.test(String(v ?? '')) ? String(v) : null);

// What the form offers for the end of an acknowledgement. rule: the site's hours (0: it does not end). An operator
// gets nothing later than the rule and "never" only as the site's own default; an administrator gets all of it.
// -> { hours: [1, 4, ...], max: the most a typed number may be, never: true when "does not end" can be chosen }
export function expiryChoices(rule, admin) {
  const max = admin || !(rule > 0) ? 168 : rule;
  return { hours: [1, 4, 8, 24].filter(h => h <= max && h !== rule), max, never: !!admin && rule !== 0 };
}

// A fixed window in the address (?from=&to=, UTC): null when there is none, { bad: true } when it cannot be used, else
// { from, to } in ms — from down to the hour (an hourly value belongs to the hour it starts), to up to the minute and
// not after now, at most FIXED_MAX.
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?Z$/;
export function fixedWindow(q, now) {
  if (q.from == null && q.to == null) return null;
  if (!UTC.test(q.from || '') || !UTC.test(q.to || '')) return { bad: true };
  const f = Date.parse(q.from); const t = Date.parse(q.to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || !(f < t)) return { bad: true };
  const from = Math.floor(f / HOUR) * HOUR; const to = Math.min(Math.ceil(t / MIN) * MIN, Math.ceil(now / MIN) * MIN);
  if (!(to - from >= MIN) || to - from > FIXED_MAX) return { bad: true };
  return { from, to };
}
// the window an alert is looked at in: a tenth of its length (ten minutes at least) before it opened and after it
// ended, not after now; the newest FIXED_MAX of it when it is longer
export function alertWindow(a, now) {
  const start = Date.parse(a.opened_utc); const end = a.resolved_utc ? Date.parse(a.resolved_utc) : now;
  const pad = Math.max(10 * MIN, (end - start) / 10);
  const to = Math.min(end + pad, now); let from = Math.floor((start - pad) / HOUR) * HOUR;
  if (Math.ceil(to / MIN) * MIN - from > FIXED_MAX) from = Math.ceil((Math.ceil(to / MIN) * MIN - FIXED_MAX) / HOUR) * HOUR;
  return { from: new Date(from).toISOString(), to: new Date(Math.ceil(to / MIN) * MIN).toISOString() };
}

// One alert's story, oldest first: it opened; what people did (events, as the server lists them); what the signal
// showed meanwhile (changes of the state band up to the end); it ended.
export function timeline(a, events, changes) {
  const end = a.resolved_utc ? Date.parse(a.resolved_utc) : Infinity; const start = Date.parse(a.opened_utc);
  const lines = [{ key: 'opened', kind: 'opened', at: a.opened_utc, rank: 0 }];
  for (const e of events || []) lines.push({ key: `e${e.id}`, kind: 'event', at: e.at_utc, rank: 2, e });
  for (const c of changes || []) { const at = Date.parse(c.at_utc); if (at >= start && at <= end) lines.push({ key: `s${c.id}`, kind: 'state', at: c.at_utc, rank: 1, c }); }
  if (a.resolved_utc) lines.push({ key: 'resolved', kind: 'resolved', at: a.resolved_utc, rank: 3 });
  // the opening first and the ending last, whatever was written at the very same instant
  return lines.sort((x, y) => (x.rank === 0 ? -1 : y.rank === 0 ? 1 : x.rank === 3 ? 1 : y.rank === 3 ? -1 : Date.parse(x.at) - Date.parse(y.at) || x.rank - y.rank));
}

// the state periods a band answer describes, oldest first: the state at the start, then each change to the next one
// (or to `end`, the earlier of the window's end and the time the answer was made)
export function periodsOf(band) {
  if (!band) return [];
  const end = Math.min(Date.parse(band.meta.to), Date.parse(band.meta.as_of_utc));
  const out = [];
  const first = band.changes[0] ? band.changes[0].at_utc : new Date(end).toISOString();
  if (band.start) out.push({ key: 'start', state: band.start.state, grayKind: band.start.gray_kind, reason: band.start.reason_code, from: band.start.since_utc, to: first });
  else if (band.meta.truncated) out.push({ key: 'cut', cut: true, from: null, to: first });
  else if (band.changes.length) out.push({ key: 'none', none: true, from: null, to: first });   // nothing recorded before the window
  band.changes.forEach((c, i) => out.push({ key: c.id, state: c.to_state, grayKind: c.gray_kind, reason: c.reason_code, from: c.at_utc, to: band.changes[i + 1] ? band.changes[i + 1].at_utc : null }));
  // the last one runs to the end of what is known; `open` when that is now (the window reaches past the answer's time)
  if (out.length) { const last = out[out.length - 1]; if (last.to == null) last.to = new Date(end).toISOString(); last.open = Date.parse(band.meta.as_of_utc) < Date.parse(band.meta.to); }
  return out;
}
