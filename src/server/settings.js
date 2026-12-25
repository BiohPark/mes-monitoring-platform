'use strict';
// The settings (table `setting`): what may be saved, and how a stored value is read. Pure. A value can also have been
// written around the API (a script, an earlier build): readers fall back, they never fail on it.

// whole-number settings: [min, max]. Lower limits keep retention from deleting unrolled data or looping on DELETE TOP (0).
const LIMITS = {
  cycle_s: [1, 3600],
  self_stale_s: [12, 86400],   // twice the shortest cycle + 10 s (staleNeeds)
  raw_days: [1, 3650], hourly_days: [1, 36500], heartbeat_days: [1, 3650], retention_hour_local: [0, 23], retention_batch: [100, 100000], buffer_max: [0, 1000000], collect_max: [1, 64],
  ack_expire_h: [0, 168],   // an acknowledgement ends after this many hours; 0: it does not
  accept_hours: [24, 72],   // samples for older hours are late (not summarized); raising it never reopens a closed hour
};
// managed by the platform itself: shown, never saved by a person
const SYSTEM = ['finalized_before_utc', 'finalize_pending_utc', 'engine_generation', 'last_purge_local_date', 'stopped_utc', 'hourly_purged_before_utc'];
// what is read when the stored text is not a value (as the engine, retention and the summary do)
const FALLBACK = { cycle_s: 10, self_stale_s: 30, raw_days: 30, hourly_days: 730, heartbeat_days: 7, retention_hour_local: 3, retention_batch: 5000, buffer_max: 10000, collect_max: 8, ack_expire_h: 8, accept_hours: 24 };
// lowering one of these deletes, or closes for good, at the next run: such a save asks to be confirmed
const CONFIRM_DECREASE = ['raw_days', 'hourly_days', 'heartbeat_days', 'accept_hours', 'buffer_max'];

// a stored whole number, brought inside its limits; the fallback when it is no whole number. Spaces around it are let
// through, as they always were: read as no number, " 365 " would delete eleven months at the next upgrade
function whole(key, raw) {
  const text = String(raw ?? '').trim(); const n = Number(text);
  if (!text || !Number.isInteger(n) || n < 0) return FALLBACK[key];
  return Math.min(LIMITS[key][1], Math.max(LIMITS[key][0], n));
}
// (0 means "does not end": a number that is out of range is not brought to an end, or to none, but read as the default)
const ackHours = raw => (/^\d{1,3}$/.test(String(raw ?? '')) && Number(raw) <= LIMITS.ack_expire_h[1] ? Number(raw) : FALLBACK.ack_expire_h);

// The summary says 「데이터가 멈춤」 when the last cycle is older than self_stale_s. A cycle can take as long as its interval
// (and the browser asks every 5 s): below two cycles + 10 s it would be said while the loop runs.
const staleNeeds = cycleS => 2 * cycleS + 10;
// by how much the pair misses that (0: it does not)
const staleShort = (cycleS, staleS) => Math.max(0, staleNeeds(cycleS) - staleS);

// Time zones. Read: whatever Intl can calculate with, otherwise Seoul. Saved: a name from this build's own list, spelled
// as there — an offset or another spelling would work here and then not in a browser or in a shared diagnostics text.
const DEFAULT_TZ = 'Asia/Seoul';
const usable = z => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return typeof z === 'string' && z.length <= 64; } catch { return false; } };
const zoneOr = z => (z && usable(z) ? z : DEFAULT_TZ);
let ZONES = null;
const zones = () => ZONES || (ZONES = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']));
// the name this build knows a usable zone by (Asia/Kolkata -> Asia/Calcutta), or null
function zoneName(v) {
  if (zones().has(v)) return v;
  if (!usable(v)) return null;
  const known = [...zones()].find(z => z.toLowerCase() === v.toLowerCase()) || new Intl.DateTimeFormat('en', { timeZone: v }).resolvedOptions().timeZone;
  return zones().has(known) ? known : null;
}
function zoneError(v) {
  const known = zoneName(v);
  return known === v ? null : `display_tz must be a time zone name such as Asia/Seoul${known ? ` (this one is written ${known})` : ''}`;
}

// The errors of a value to be saved, by itself. (http_allow has its own check: collectors/dest.js.)
function checkValue(key, v) {
  if (!v.trim().length) return ['value must be a non-empty string'];
  if (key === 'display_tz') { const e = zoneError(v); return e ? [e] : []; }
  const lim = LIMITS[key];
  if ((lim || /_(s|days|hour_local|batch|max)$/.test(key)) && !/^(0|[1-9]\d*)$/.test(v)) return ['value must be a whole number without leading zeros'];
  return lim && (Number(v) < lim[0] || Number(v) > lim[1]) ? [`${key} must be ${lim[0]}..${lim[1]}`] : [];
}
// what is worked with instead of a stored value that is not used as it stands (null: it is)
function used(key, raw) {
  if (key !== 'display_tz' && !LIMITS[key]) return null;
  const is = String(key === 'display_tz' ? zoneOr(raw) : key === 'ack_expire_h' ? ackHours(raw) : whole(key, raw));
  return is === raw ? null : is;
}
// Does what was confirmed (the effect as it was answered) cover what the save would do now? Time has moved on while a person
// was reading: as far as the clock alone moved the limit, one hour at most, it is let through; anything beyond is asked again.
const HOUR = 3600e3;
function covers(now, said) {
  if (!said || typeof said !== 'object' || said.kind !== now.kind) return false;
  if (now.kind === 'drop') return now.dropped <= Number(said.dropped);
  if (!now.before_utc) return true;
  const at = [now, said].map(x => Date.parse(x.at_utc)); const before = Date.parse(now.before_utc);
  const moved = before % HOUR ? at[0] - at[1] : (Math.floor(at[0] / HOUR) - Math.floor(at[1] / HOUR)) * HOUR;   // (heartbeats go by the moment, all else by whole hours)
  return before <= Date.parse(said.before_utc) + (Math.min(HOUR, Math.max(0, moved)) || 0) && (now.kind !== 'close' || Date.parse(now.from_utc) >= Date.parse(said.from_utc));
}
const decreases = (key, from, to) => CONFIRM_DECREASE.includes(key) && Number(to) < whole(key, from);

module.exports = { LIMITS, SYSTEM, CONFIRM_DECREASE, whole, ackHours, staleNeeds, staleShort, zoneOr, zoneName, usable, checkValue, decreases, used, covers };
