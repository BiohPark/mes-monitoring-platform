'use strict';
// Reason codes our own code writes into states, transitions and alerts (the rest come from failure_class_map, which only
// migrations write). The diagnostics share text keeps a stored reason only when it is one of these: a code-shaped value
// put into the database by hand (a site host name such as SITEHOST01 passes any shape test) is never repeated outward.
// test/t-diag2.test.js checks that every reason literal in src/server is listed here or in the migrations' map rows.
const REASONS = new Set([
  'no_data', 'awaiting_samples', 'stale', 'not_collectable', 'source_unsupported', 'key_changed', 'switched_on', 'unclassified', 'gray_escalated', 'plat_clock', 'clock_set_back',
  'signal_disabled', 'target_disabled', 'source_disabled', 'hold', 'maintenance', 'hold_released', 'hold_ended', 'recovered', 'observed_again', 'turned_red',
  'not_express', 'capacity_query_failed', 'http_body_parse', 'sql_result_shape', 'sql_value_truncated',
  'secret_env_forbidden', 'secret_env_missing',
  'plat_adapter_error', 'plat_heartbeat_gap', 'plat_internal', 'plat_save_failed', 'plat_skipped_overrun',
]);
// words our log events carry in `reason` and `code` besides reason codes: stop reasons, refusals, our own error codes
const EVENT_WORDS = new Set(['stop_file', 'schema_lock_lost', 'instance_lock_lost', 'schema_check_failed', 'lock_busy', 'heartbeat_recent', 'config_changed',
  'db_cert_config_conflict', 'db_ca_file_unreadable', 'engine_superseded', 'overflow', 'rejected', 'migrate_locked', 'migrate_denied', 'migration_running', 'stopped', 'admin_disabled', 'schema_refused', 'schema_newer', 'schema_behind', 'hash_mismatch', 'error', 'diagnose_timeout', 'no_connection',
  'secrets_unreadable', 'not_windows', 'file_missing', 'ps_language', 'load', 'file', 'format', 'password', 'legacy_encryption', 'no_key', 'tls_pfx_unreadable', 'tls_config_conflict', 'plain_http_refused', 'plain_http_needs_proxy', 'export_inconsistent',
  // the settings file (envfile.js): refusals and their reasons
  'env_file_missing', 'env_file_unreadable', 'env_file_invalid', 'env_file_secret', 'no_file', 'no_path', 'cannot_read', 'encoding', 'too_large', 'not_name_value', 'unknown_name', 'repeated_name', 'quoted_value', 'secret_name', 'env_file', 'environment',
  // a prepared settings file (settingscheck.js)
  'settings_invalid', 'required_missing', 'port_invalid', 'number_invalid', 'switch_invalid', 'path_not_full', 'path_collision',
  // sign-in with the directory's password (ldap.js)
  'ldap_url_invalid', 'ldap_domain_invalid', 'ldap_needs_https', 'ldap_ca_file_unreadable', 'ldap_not_configured', 'ldap_config_invalid', 'ldap_unreachable', 'ldap_tls_failed', 'ldap_starttls_failed',
  'ldap_timeout', 'ldap_closed', 'ldap_busy', 'ldap_result', 'ldap_answer_invalid', 'ok', 'timeout', 'handshake', 'cert_name', 'cert_expired', 'cert_untrusted', 'name', 'connect', 'refused', 'answer', 'closed']);
// a result of the directory by its number (RFC 4511)
const RESULT_SHAPE = /^result_\d{1,5}$/;
// the secrets file could not be opened: PowerShell's run code, or the Windows error number of DPAPI
const SECRET_SHAPE = /^(ps_[a-z_]{1,24}|dpapi_[0-9A-F]{8})$/;
// an error code from a driver or Node (ESOCKET, ELOGIN, ECONNREFUSED), an error name (ConnectionError), a number
const ERROR_SHAPE = /^(E[A-Z0-9_]{1,31}|[A-Z][A-Za-z]{1,40}Error|\d{1,10}|SIG[A-Z]{2,8})$/;
// failure-map reason codes as the migrations write them (the bundled files, never the database: a row can be edited there)
let MAP = null;
function mapReasons() {
  if (!MAP) {
    MAP = new Set();
    try { for (const f of require('./db').migrationFiles()) for (const m of f.text.matchAll(/\('(?:[a-z_]+|\*)', '([a-z0-9_]+)', '(?:target|collector)', [01]\b/g)) MAP.add(m[1]); } catch { /* none */ }
  }
  return MAP;
}
const isReason = v => v != null && (REASONS.has(String(v)) || mapReasons().has(String(v)));
// a value of an event's code or reason, or a database error: ours, or the shape of a driver's error code
const isEventCode = v => v != null && (isReason(v) || EVENT_WORDS.has(String(v)) || ERROR_SHAPE.test(String(v)) || SECRET_SHAPE.test(String(v)) || RESULT_SHAPE.test(String(v)));
module.exports = { REASONS, EVENT_WORDS, isReason, isEventCode, mapReasons };
