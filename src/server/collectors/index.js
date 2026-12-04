'use strict';
// Adapter registry: source_type -> adapter. Adding a collector = one module + failure_class_map rows.
const adapters = new Map();
for (const a of [require('./http'), require('./sql')]) adapters.set(a.type, a);
module.exports = { adapters, register: a => adapters.set(a.type, a) };
