'use strict';
// Reason codes our own code writes into states, transitions and alerts (the rest come from failure_class_map, which only
// migrations write). The diagnostics share text keeps a stored reason only when it is one of these: a code-shaped value
// put into the database by hand (a site host name such as SITEHOST01 passes any shape test) is never repeated outward.
// test/t-diag2.test.js checks that every reason literal in src/server is listed here or in the migrations' map rows.
const REASONS = new Set([
  'no_data', 'awaiting_samples', 'stale', 'not_collectable', 'key_changed', 'switched_on', 'unclassified', 'gray_escalated',
  'signal_disabled', 'target_disabled', 'source_disabled', 'hold', 'maintenance', 'hold_released', 'hold_ended', 'recovered',
  'not_express', 'capacity_query_failed', 'http_body_parse', 'sql_result_shape', 'sql_value_truncated',
  'plat_adapter_error', 'plat_heartbeat_gap', 'plat_internal', 'plat_save_failed', 'plat_skipped_overrun',
]);
module.exports = { REASONS };
