'use strict';
// Which business services a signal counts for, and which of a source's samples is a signal's. Pure: the engine, the
// maintenance screen, the summary and the test collections all ask here, so none of them answers differently.

const ROLES = ['web', 'app', 'db', 'batch', 'link', 'other'];   // what a system is to a service (service_target.role)

// links: the switched-on rows of service_target. -> Map(target id -> service ids, the smallest first)
function byTarget(links) {
  const m = new Map();
  for (const l of links) { if (!m.has(l.target_id)) m.set(l.target_id, []); m.get(l.target_id).push(l.service_group_id); }
  for (const v of m.values()) v.sort((a, b) => a - b);
  return m;
}
// A signal that names its service is that service's alone, whether its system is linked to it or not: on a shared
// database, the check of one service's job says nothing about the other's. A signal that names none is about the system,
// and counts for every service the system is linked to.
const servicesOf = (signal, index) => (signal.service_group_id != null ? [signal.service_group_id] : index.get(signal.target_id) || []);
// signals with `services` on them (what maintenance.js looks at)
function withServices(signals, links) {
  const index = byTarget(links);
  for (const s of signals) s.services = servicesOf(s, index);
  return signals;
}

// An instance as it is compared: `C:` and ` c: ` are one drive (the column's collation says the same of the case).
const instanceKey = v => String(v ?? '').trim().normalize('NFC').toLowerCase();
const INSTANCE_MAX = 64;
// null, or what is wrong with an instance someone wants to save
function instanceError(v) {
  if (typeof v !== 'string') return 'instance must be a text ("" when the metric has one value on the system)';
  if (v !== v.trim()) return 'instance must not begin or end with a blank';
  if (v.length > INSTANCE_MAX || instanceKey(v).length > INSTANCE_MAX) return `instance must be at most ${INSTANCE_MAX} characters`;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v)) return 'instance must not contain control characters';   // eslint-disable-line no-control-regex
  return null;
}

// The samples of one collection by metric and instance, made once however many signals read them. A sample whose instance
// is null is of a row nobody can place (no such column, NULL, cut off): kept apart, as what is wrong with the answer.
const indexes = new WeakMap();
function indexOf(samples) {
  let ix = indexes.get(samples);
  if (ix) return ix;
  ix = { whole: null, by: new Map(), metrics: new Set(), unplaced: new Map(), empty: false };
  for (const x of samples) {
    if (x.metric === '*') { ix.whole = ix.whole || x; continue; }
    if (x.instance === null) { if (!ix.unplaced.has(x.metric)) ix.unplaced.set(x.metric, x); continue; }
    const key = `${x.metric}\n${instanceKey(x.instance)}`;
    if (!ix.by.has(key)) ix.by.set(key, x);
    ix.metrics.add(x.metric);
    if (x.metric === 'row_count' && x.value === 0) ix.empty = true;   // (a query that found nothing at all)
  }
  indexes.set(samples, ix);
  return ix;
}
// The sample of one collection that belongs to a signal ({ metric, instance }): the failure of the whole collection when
// it failed as a whole, else the one of the signal's metric and instance. Without one the answer came and is not what the
// signal asks: a row that could not be placed may have been it, so what was wrong with that row is said; else
// `instance_missing` when only the instance is what the answer lacks, else the answer's shape.
function pickSample(samples, signal, sourceType) {
  const ix = indexOf(samples);
  if (ix.whole) return ix.whole;
  const want = instanceKey(signal.instance);
  const one = ix.by.get(`${signal.metric}\n${want}`) || ix.unplaced.get(signal.metric);
  if (one) return one;
  return { value: null, quality: 'collector_fail', reason_code: ix.metrics.has(signal.metric) || (want && ix.empty) ? 'instance_missing' : sourceType === 'sql_scan' ? 'sql_result_shape' : 'http_body_parse' };
}

// --- What a service is, judged from its signals (docs/adr/011). Green says one thing only: everything the service needs is
// watched, is seen now, and is Green. Whatever is missing for that has a reason, and the worst reason names the service.
//
// signals: every signal that counts for the service, the switched-off ones too, as summary.js reads them. `required`: the
//   service needs it. `off`: what of it is switched off ('signal' | 'target' | 'source'), or null. One that is required and
//   off is a question nobody asks any more: unknown, not fine.
// systems: [{ id, name }] what the service runs on. One without any signal that counts for the service is not watched —
//   one whose only signal is optional and switched off neither: nobody looks there, and nothing else would say so (on its
//   own line, where nothing is required, the switched-off signal says it).
// optional: when nothing is required, judge by what there is (one system's line — a service without a required signal is
//   not judged).
// -> { state, gray_kind, reason, optional, counts, lead, lead_system }. lead: the signal to look at first (what made it
// so; under Green the one that is getting worse).
const REASONS = {   // the worst first
  red: ['red', null], unknown: ['gray', 'unknown'], switched_off: ['gray', 'unknown'], not_watched: ['gray', 'unknown'], no_required: ['gray', 'unknown'],
  amber: ['amber', null], optional_red: ['amber', null], hold: ['gray', 'hold'], green: ['green', null],
};
const RANK = Object.fromEntries(Object.keys(REASONS).map((r, i) => [r, i]));
const kindOf = s => (s.state === 'gray' ? (s.gray_kind === 'hold' ? 'hold' : 'unknown') : s.state);
const worsening = s => s.state === 'green' && s.pending != null && s.pending.state !== 'green';
const byName = (a, b) => a.name.localeCompare(b.name) || a.id - b.id;
// with an alert nobody has acknowledged first, then what has been so the longest (a time that is not known comes last)
const unseen = s => (s && s.alert && !s.alert.acked ? 0 : 1);
const since = s => (s && s.since_utc != null ? new Date(s.since_utc).getTime() : Number.MAX_SAFE_INTEGER);
const byWait = (a, b) => unseen(a) - unseen(b) || since(a) - since(b);
const first = list => [...list].sort((a, b) => byWait(a, b) || a.id - b.id)[0] || null;
function judge(signals, { systems = [], optional = false } = {}) {
  const required = signals.filter(s => s.required); const any = optional && !required.length;
  const judged = any ? signals.filter(s => !s.off) : required; const on = judged.filter(s => !s.off);
  const off = any && judged.length ? [] : (any ? signals : required).filter(s => s.off);
  const beside = any ? [] : signals.filter(s => !s.required && !s.off);
  const of = (list, kind) => list.filter(s => kindOf(s) === kind);
  // (one that is off and is said itself — required, or all there is — is that finding, not a second one beside it)
  const watched = new Set(signals.filter(s => !s.off || s.required || any).map(s => s.target_id)); const unwatched = systems.filter(x => !watched.has(x.id)).sort(byName);
  const [red, unknown, amber, hold, green] = ['red', 'unknown', 'amber', 'hold', 'green'].map(k => of(on, k));
  const watching = on.filter(worsening); const besideRed = of(beside, 'red');
  const reason = red.length ? 'red' : unknown.length ? 'unknown' : off.length ? 'switched_off' : unwatched.length ? 'not_watched' : !on.length ? 'no_required'
    : amber.length ? 'amber' : besideRed.length ? 'optional_red' : hold.length ? 'hold' : 'green';
  const lead = first({ red, unknown, switched_off: off, amber, optional_red: besideRed, hold, green: watching }[reason] || []);
  return { state: REASONS[reason][0], gray_kind: REASONS[reason][1], reason, optional: any,
    counts: { judged: on.length + off.length, green: green.length, red: red.length, amber: amber.length, unknown: unknown.length, hold: hold.length, off: off.length, watching: watching.length,
      optional_red: besideRed.length, optional_unknown: of(beside, 'unknown').length, unwatched: unwatched.length },
    lead, lead_system: reason === 'not_watched' ? unwatched[0] : null };
}
// judged services or systems in the order a screen lists them: the worst first, then as the signal that made each so
// waits; among the Green ones what is getting worse
const byUrgency = (a, b) => RANK[a.reason] - RANK[b.reason] || byWait(a.lead, b.lead) || byName(a, b);
// the same for signals: Red, unknown, Amber, hold, Green (what is getting worse first)
const SIGNAL_RANK = { red: 0, unknown: 1, amber: 2, hold: 3, green: 4 };
const signalsByUrgency = (a, b) => SIGNAL_RANK[kindOf(a)] - SIGNAL_RANK[kindOf(b)] || worsening(b) - worsening(a) || byWait(a, b) || byName(a, b);

module.exports = { ROLES, byTarget, servicesOf, withServices, instanceKey, instanceError, INSTANCE_MAX, pickSample, judge, byUrgency, signalsByUrgency, REASONS: Object.keys(REASONS) };
