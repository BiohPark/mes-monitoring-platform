'use strict';
// Adapter registry: source_type -> adapter. Adding a collector = one module + failure_class_map rows.
// MMP only asks: every collector says what it would not send (readOnly) and the reason that is stored for it (denied).
// It is asked here, before collect(), for every caller alike — the cycle, the test of a source, the test of a draft — so
// a collector that forgets to refuse by itself still sends nothing.
const adapters = new Map();
const register = a => {
  if (typeof a.readOnly !== 'function' || !a.denied) throw new Error(`collector ${a.type} has no read-only rule`);
  adapters.set(a.type, { ...a, collect: async (cfg, ctx) => (a.readOnly(cfg) ? [{ metric: '*', value: null, quality: 'collector_fail', reason_code: a.denied }] : a.collect(cfg, ctx)) });
};
for (const a of [require('./http'), require('./sql')]) register(a);
module.exports = { adapters, register };
