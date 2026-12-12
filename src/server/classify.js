'use strict';
// Failure classification from data (failure_class_map + source.failure_overrides). Unknown reason -> collector, 'unclassified'.
// BUILTIN: reasons of the platform itself that the table of an existing database may not list (found by T-ADAPTER: a
// credential name outside EMS_SRC_ was recorded as 'unclassified'). Always the collector's fault, never overridable.
const BUILTIN = new Set(['secret_env_forbidden']);

// rows: failure_class_map rows. Returns a function (sourceType, reason, categoryCode, overrides) -> { quality, reason_code }.
function makeClassifier(rows) {
  const map = new Map();
  for (const r of rows) map.set(`${r.source_type}|${r.reason_code}`, r);
  return function classify(sourceType, reason, categoryCode, overrides) {
    const row = map.get(`${sourceType}|${reason}`) || map.get(`*|${reason}`);
    if (!row) return BUILTIN.has(reason) ? { quality: 'collector_fail', reason_code: reason } : { quality: 'collector_fail', reason_code: 'unclassified', original_reason: reason };
    let cls = row.default_class;
    if (row.rule) {   // 'category=<code>:<class>'
      const m = /^category=([a-z_]+):(target|collector)$/.exec(row.rule.trim());
      if (m && m[1] === categoryCode) cls = m[2];
    }
    if (row.overridable && overrides && (overrides[reason] === 'target' || overrides[reason] === 'collector')) cls = overrides[reason];
    return { quality: cls === 'target' ? 'target_fail' : 'collector_fail', reason_code: reason };
  };
}

module.exports = { makeClassifier };
