'use strict';
// Site check verdict (D2): facts from diagnostics -> codes with a level. fail: MMP cannot run as designed here;
// warn: works now, needs a decision or a fix before going live; info: a fact support needs, no action by itself.
// A rule that needs a measurement decides nothing without enough of it (too few timings, a slow clock read, no probe).
// Thresholds live here and nowhere else; the screen explains each code (strings.js 'verdict.<code>').
const T = {
  minSamples: 20,           // below this, percentiles say nothing
  writerP95Ms: 1000,        // one signal's transaction, begin -> commit
  expressWarnPct: 70, expressFailPct: 90,
  volumeFreePct: 10,
  fullBackupMaxH: 7 * 24, logBackupMaxH: 24,
  finalizeBehindH: 2, finalizePendingMaxH: 1,
  clockSkewMs: 5000, clockRttMaxMs: 500,
  certWarnDays: 30,
};
const { whole } = require('./settings');

const HOUR = 3600e3;
const floorHour = t => Math.floor(t / HOUR) * HOUR;
const num = v => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const timeMs = v => { if (!v) return null; const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };

// how far finalize is behind where it should be: the boundary should sit at floorHour(dbNow − accept_hours)
function finalizeLag(d) {
  const s = d.settings || {}; const now = timeMs(d.db && d.db.now_utc);
  const fb = timeMs(s.finalized_before_utc); const pend = s.finalize_pending_utc ? timeMs(d.finalize_pending_since_utc) : null;   // the value is the hour; the write time is when
  const accept = whole('accept_hours', s.accept_hours);
  return {
    behind_h: now != null && fb != null ? Math.max(0, Math.round((floorHour(now - accept * HOUR) - fb) / HOUR)) : null,
    pending_age_h: now != null && pend != null ? Math.round((now - pend) / HOUR * 10) / 10 : null,
  };
}

function verdict(d, { now = Date.now() } = {}) {
  const out = [];
  const add = (level, code) => out.push({ level, code });
  const db = d.db || {}; const ops = db.ops || {}; const host = d.host || null; const ps = host && host.ps;
  const eng = d.engine || {}; const h = eng.health || null; const perf = eng.perf || null; const hb = (d.perf_db || {}).cycle || null;
  const set = d.settings || {};

  // the database and the schema
  if (db.error) add('fail', 'db_unreachable');
  else {
    if (db.schema && !db.schema.error && ((db.schema.problems || []).length || (db.schema.pending || []).length)) add('fail', 'schema_problem');
    if (db.admins_active === 0) add('fail', 'no_admin');
    const pct = num(db.express_used_pct);
    if (pct != null && pct >= T.expressFailPct) add('fail', 'express_over_90'); else if (pct != null && pct >= T.expressWarnPct) add('warn', 'express_over_70');
    if (num(db.rtt_ms) != null && db.rtt_ms < T.clockRttMaxMs && Math.abs(num(db.clock_skew_ms) || 0) > T.clockSkewMs) add('warn', 'clock_skew');
  }
  // sign-in with the directory's password: the settings, and with --diagnose each server (connection and certificate)
  const dir = (d.config || {}).directory;
  if (dir && dir.state === 'invalid') add('fail', 'directory_config');
  else if (dir && dir.probe && dir.probe.length && dir.probe.every(p => p !== 'ok')) add('fail', 'directory_unreachable');
  else if (dir && dir.probe && dir.probe.some(p => p !== 'ok')) add('warn', 'directory_server_down');
  // the saving engine (same rule as /api/v1/health: 2 cycles + 10 s without a full save)
  const cycleS = whole('cycle_s', set.cycle_s);
  if (h && eng.running) {
    if (h.lastSaveFailures > 0) add('fail', 'save_failing');
    else if (h.lastFullSaveMs != null && now - h.lastFullSaveMs > 2 * (h.cycleS || 10) * 1000 + 10000) add('fail', 'save_stale');
  } else if (eng.lock && eng.lock.platform_running === true && num(eng.heartbeat_age_s) != null && eng.heartbeat_age_s > 2 * cycleS + 10) add('fail', 'save_stale');   // --diagnose: from the database
  else if (eng.lock && eng.lock.platform_running === false && eng.lock.migration_running === false) add('info', 'platform_not_running');
  // database operations (Q19)
  if (ops.encrypted === 'FALSE') add('warn', 'db_not_encrypted');
  if (ops.options && !ops.options.error) {
    if (ops.options.auto_close) add('warn', 'auto_close_on');
    if (ops.options.auto_shrink) add('warn', 'auto_shrink_on');
  }
  if (num(ops.volume_free_pct) != null && ops.volume_free_pct < T.volumeFreePct) add('warn', 'volume_free_low');
  const b = ops.backup;
  if (b === 'no_permission' || (b && b.error)) add('info', 'backup_not_visible');
  else if (b && typeof b === 'object') {
    if (b.full === 'none') add('warn', 'no_full_backup'); else if (num(b.full) != null && b.full > T.fullBackupMaxH) add('warn', 'full_backup_old');
    const full = ops.options && /^FULL$|^BULK_LOGGED$/.test(ops.options.recovery || '');
    if (full && (b.log === 'none' || (num(b.log) != null && b.log > T.logBackupMaxH))) add('warn', 'log_backup_old');
  }
  if (ops.view_server_state === 0) add('info', 'no_view_server_state');
  // write path (RC-6)
  if (perf && perf.n >= T.minSamples && perf.tx_ms.p95 > T.writerP95Ms) add('warn', 'writer_slow');
  if (perf && perf.gave_up > 0) add('warn', 'writer_gave_up');
  if (hb && hb.n >= T.minSamples && set.cycle_s != null && hb.p95 > cycleS * 1000) add('warn', 'cycle_over_budget');
  if (d.perf_db && num(d.perf_db.late_24h) > 0) add('warn', 'late_samples');
  // notifications: one waiting for more than 10 minutes (a channel keeps failing), or given up after a day
  const ob = d.perf_db && d.perf_db.outbox && !d.perf_db.outbox.error ? d.perf_db.outbox : null;
  if (ob && num(ob.oldest_pending_s) > 600) add('warn', 'notify_stuck');
  if (ob && num(ob.failed_24h) > 0) add('warn', 'notify_failed');
  const lag = finalizeLag(d);
  if (lag.behind_h != null && lag.behind_h > T.finalizeBehindH) add('warn', 'finalize_behind');
  if (lag.pending_age_h != null && lag.pending_age_h > T.finalizePendingMaxH) add('warn', 'finalize_stuck');
  // the Windows host (Q22, S-04)
  if (host && host.platform === 'windows') {
    if (!ps) add('info', 'host_not_checked');
    else {
      if (!ps.complete) add('fail', 'powershell_blocked');
      if (/^(ConstrainedLanguage|RestrictedLanguage|NoLanguage)$/.test(ps.ps_language || '')) add('fail', 'constrained_language');
      // DPAPI is judged only where it was tried (ok, mismatch, fail_<hresult>); a PowerShell that never got there is powershell_blocked
      const tried = v => /^(ok|mismatch|fail_)/.test(v || '');
      const cu = ps.dpapi_current_user === 'ok'; const lm = ps.dpapi_local_machine === 'ok';
      if (tried(ps.dpapi_current_user) || tried(ps.dpapi_local_machine)) { if (!cu && !lm) add('fail', 'dpapi_blocked'); else if (!cu || !lm) add('warn', 'dpapi_partial'); }
      if (ps.integrity === 'system' || ps.integrity === 'admin') add('warn', 'elevated');
      if (ps.users_can_write_exe || ps.users_can_write_dir) add('warn', 'users_can_write_exe');
      if (ps.session_id != null && ps.session_id > 0) add('info', 'interactive_session');   // not the task's session 0: DPAPI may differ under the task account
    }
    if (typeof host.motw_zone === 'number' && host.motw_zone >= 3) add('warn', 'downloaded_mark');
  }
  if (host && host.os_tz && set.display_tz && host.os_tz !== set.display_tz) add('info', 'tz_differs');
  // the storage server's certificate is not checked: a note on this machine, a warning when the server is another one
  if (d.config && (d.config.db_cert === 'conflict' || d.config.db_cert === 'unreadable')) add('fail', 'db_cert_config');
  else if (d.config && d.config.db_cert === 'not_verified') add('warn', 'db_cert_not_verified'); else if (d.config && d.config.trust_cert) add('info', 'trust_cert');
  // the web port: the certificate's dates; plain HTTP on the network (the proxy exception) is said every time
  const tl = d.config && d.config.tls;
  if (tl && tl.mode === 'plain_network') add('warn', 'plain_http_network');
  else if (tl && tl.mode === 'tls_pfx_unreadable') add('fail', 'tls_pfx_unreadable');   // --diagnose: the certificate file does not open (tls.reason says why)
  else if (tl && !/^(https|plain_loopback)$/.test(tl.mode || '')) add('fail', 'web_port_refused');   // --diagnose: this executable would not start with these settings
  if (tl && tl.mode === 'https' && !tl.cert) add('info', 'tls_cert_unknown');
  if (tl && tl.cert && tl.cert.not_yet_valid) add('fail', 'tls_cert_not_yet_valid');
  if (tl && tl.cert) { if (num(tl.cert.days_left) != null && tl.cert.days_left < 0) add('fail', 'tls_cert_expired'); else if (num(tl.cert.days_left) != null && tl.cert.days_left < T.certWarnDays) add('warn', 'tls_cert_expiring'); }
  // secrets: a file that could not be opened (--diagnose goes on without it); a machine variable the file already replaces
  const sec = d.config && d.config.secrets;
  if (sec && sec.error) add('fail', 'secrets_unreadable'); else if (sec && (sec.shadowed || []).length) add('warn', 'secrets_shadowed');
  const ef = d.config && d.config.env_file;
  if (ef && ef.error) add('fail', 'env_file_unusable'); else if (ef && (ef.shadowed || []).length) add('warn', 'env_shadowed');
  // HTTP collection is allowed nowhere
  if (typeof set.http_allow === 'string' && set.http_allow.trim() === '') add('info', 'http_allow_empty');
  const rank = { fail: 0, warn: 1, info: 2 };
  return out.sort((a, b2) => rank[a.level] - rank[b2.level]);
}

module.exports = { verdict, finalizeLag, T };
