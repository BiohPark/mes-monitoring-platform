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

module.exports = { ROLES, byTarget, servicesOf, withServices, instanceKey, instanceError, INSTANCE_MAX, pickSample };
