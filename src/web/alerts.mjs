// The alert console's arithmetic (U2a), without the screen: the order of the queue, the choices for when an
// acknowledgement ends, the fixed chart window of an address, an alert's own window, its timeline.
const MIN = 60e3; const HOUR = 3600e3; const DAY = 86400e3;
export const FIXED_MAX = 60 * DAY;   // hourly values for that long fit one answer (the chart draws raw or hourly values)

// never acknowledged -> unacknowledged again (an acknowledgement ran out) -> acknowledged; in each what is in trouble
// before what nothing is known about, the oldest first
export const group = a => (a.status === 'ack' ? 2 : a.ack_ended ? 1 : 0);
const idNum = a => Number(a.id);
const kindRank = a => (a.severity === 'unknown' ? 1 : 0);
export const sortActive = rows => [...rows].sort((a, b) => group(a) - group(b) || kindRank(a) - kindRank(b) || Date.parse(a.opened_utc) - Date.parse(b.opened_utc) || idNum(a) - idNum(b));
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
  if (!Number.isFinite(f) || !Number.isFinite(t) || !(f < t) || !(f < now)) return { bad: true };   // (a window that begins after now shows nothing)
  // what the server takes as a time: a real calendar day, years 2000..2999
  for (const [v, ms] of [[q.from, f], [q.to, t]]) { const d = new Date(ms); if (d.toISOString().slice(0, 10) !== v.slice(0, 10) || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2999) return { bad: true }; }
  const from = Math.floor(f / HOUR) * HOUR; const to = Math.min(Math.ceil(t / MIN) * MIN, Math.ceil(now / MIN) * MIN);
  if (!(to - from >= MIN) || to - from > FIXED_MAX) return { bad: true };
  return { from, to };
}
// the window an alert is looked at in: a tenth of its length (ten minutes at least) before it opened and after it
// ended, not after now; the newest FIXED_MAX of it when it is longer
export function alertWindow(a, now) {
  const start = Date.parse(a.opened_utc); const end = a.resolved_utc ? Date.parse(a.resolved_utc) : now;
  const pad = Math.min(Math.max(10 * MIN, (end - start) / 10), FIXED_MAX / 10);   // (most of a window is always the alert itself)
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
  // by time; at the very same instant the opening first, then what the signal showed, what people did (in the order
  // it was written), the ending. A note written after the end comes after it.
  return lines.sort((x, y) => Date.parse(x.at) - Date.parse(y.at) || x.rank - y.rank || (x.e && y.e ? Number(x.e.id) - Number(y.e.id) : 0));
}

// the state periods a band answer describes, oldest first, inside the band's own window: the state at its start (from
// the window's start — `earlier` says it began before), then each change to the next one, the last to `end` (the
// earlier of the window's end and the time the answer was made). sliding: the window follows now, so its last
// period is still running (`open`); a fixed window's last period just ends with the window.
export function periodsOf(band, sliding = true) {
  if (!band) return [];
  const end = Math.min(Date.parse(band.meta.to), Date.parse(band.meta.as_of_utc));
  const out = [];
  const first = band.changes[0] ? band.changes[0].at_utc : new Date(end).toISOString();
  if (band.start) out.push({ key: 'start', state: band.start.state, grayKind: band.start.gray_kind, reason: band.start.reason_code, from: band.meta.from, earlier: true, to: first });
  else if (band.meta.truncated) out.push({ key: 'cut', cut: true, from: null, to: first });
  else if (band.changes.length && Date.parse(first) > Date.parse(band.meta.from)) out.push({ key: 'none', none: true, from: null, to: first });   // nothing recorded before the first change
  band.changes.forEach((c, i) => out.push({ key: c.id, state: c.to_state, grayKind: c.gray_kind, reason: c.reason_code, from: c.at_utc, to: band.changes[i + 1] ? band.changes[i + 1].at_utc : null }));
  if (out.length) { const last = out[out.length - 1]; if (last.to == null) last.to = new Date(end).toISOString(); last.open = !!sliding && Date.parse(band.meta.as_of_utc) < Date.parse(band.meta.to); }
  return out;
}

// The handover's closed alerts, the newest end first, with a signal that went Red and came back over and over in one
// entry — or one that was unknown again and again; never the two together: what is to be done about them differs. Only
// what nobody touched and what simply recovered (was seen again) is folded: a note, somebody's name on it (an
// acknowledgement, an assignee at the end) or another way of ending is what the next shift has to read, line by line.
// dedup_key is signal + target + metric, so alerts from before a signal was pointed elsewhere are never counted in.
// An entry is { one } or { many (newest first), total, longest } — in milliseconds.
export const FOLD_MIN = 3;
export function foldClosed(list) {
  const end = a => Date.parse(a.resolved_utc); const long = a => Math.max(0, end(a) - Date.parse(a.opened_utc));
  const sorted = [...list].sort((a, b) => end(b) - end(a) || Number(b.id) - Number(a.id));
  const key = a => `${a.severity === 'unknown' ? 'unknown' : 'red'} ${a.dedup_key}`;
  const plain = a => ['recovered', 'observed_again'].includes(a.resolved_reason) && !(a.note_count > 0) && !a.ack_by && !a.assignee;
  const by = new Map();
  for (const a of sorted) if (plain(a)) by.set(key(a), [...(by.get(key(a)) || []), a]);
  const out = [];
  for (const a of sorted) {
    const many = plain(a) ? by.get(key(a)) : null;
    if (!many || many.length < FOLD_MIN) out.push({ one: a });
    else if (many[0] === a) out.push({ key: key(a), many, total: many.reduce((s, x) => s + long(x), 0), longest: Math.max(...many.map(long)) });
  }
  return out;
}
