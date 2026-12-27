'use strict';
// Maintenance as people read it (U2b): what is running, what comes, how many signals a window covers and what ending
// it would do — one snapshot at the database's clock, for the banner and the screen. The rules themselves (when a
// window is active, what it applies to) are maintenance.js, the engine's.
const { occurrences, applies, inWindow } = require('./maintenance');
const { withServices } = require('./services');
const { ofBefore } = require('./alerts');

const DAY = 86400000;
const OP_MAX_MIN = 480;    // what an operator may start: one signal, this long at most, counted from the window's start
const ADMIN_MAX_MIN = 7 * 1440;
const iso = ms => new Date(ms).toISOString();
// a window an operator could have made (and so may end or extend when it is theirs)
const operatorRow = w => w.kind === 'once' && w.scope === 'signal' && new Date(w.end_utc) - new Date(w.start_utc) <= OP_MAX_MIN * 60000;
// the running stretch (overlapping occurrences are one: its end is when the cover really ends) and the next ones
function cover(w, now) {
  const occ = occurrences(w, now, 40, 22);   // three weeks ahead
  if (!occ.length || occ[0].start > now) return { current: null, next: occ.slice(0, 3) };
  let end = occ[0].end; let i = 1;
  while (occ[i] && occ[i].start <= end) { end = Math.max(end, occ[i].end); i++; }
  // no gap found in all that was looked at, and that is weeks: no end is named (a gap that was found is the end, however far)
  return { current: { start: occ[0].start, end, endless: i === occ.length && end - now > 20 * DAY }, next: occ.slice(i, i + 3) };
}

// The signals the engine works on, without its own two (they are never held): the same rows the signal list has.
const WORKING = `SELECT s.id, s.name, s.target_id, s.metric, s.instance, s.config_version, s.service_group_id, s.hold_reason, st.hold_kind, st.raw_state, st.state, st.eval_key
  FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target t ON t.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id
    LEFT JOIN source src ON src.id = s.source_id
  WHERE s.enabled = 1 AND t.enabled = 1 AND (s.source_id IS NULL OR src.enabled = 1) AND NOT (c.code = 'platform' AND t.name = 'platform' AND s.metric IN ('self', 'capacity_pct'))`;

// what service every system belongs to (services.js withServices)
const LINKS = 'SELECT service_group_id, target_id FROM service_target WHERE enabled = 1';

// user: { login, role }. -> { as_of_utc, windows: [...] }: running first (the soonest end first), then those that
// start within 7 days, then enabled ones without a coming time, then the 20 newest others (ended, switched off).
async function list(pool, user) {
  // the windows in one statement (a window that ends while this is read is in one of the two groups, not both)
  const rs = await pool.request().query(`DECLARE @n datetime2(3) = SYSUTCDATETIME();
    SELECT @n AS n, (SELECT TOP (1) DATEADD(millisecond, -cycle_ms, at_utc) FROM heartbeat ORDER BY id DESC) AS seen;
    SELECT w.*, CASE WHEN w.enabled = 1 AND (w.kind = 'weekly' OR w.end_utc > @n) THEN 1 ELSE 0 END AS live FROM maintenance_window w
      WHERE (w.enabled = 1 AND (w.kind = 'weekly' OR w.end_utc > @n))
        OR w.id IN (SELECT TOP (20) id FROM maintenance_window WHERE enabled = 0 OR (kind = 'once' AND end_utc <= @n) ORDER BY updated_utc DESC, id DESC)
      ORDER BY w.updated_utc DESC, w.id DESC;
    ${WORKING};
    SELECT id, name FROM target WHERE enabled = 1; SELECT id, name FROM service_group WHERE enabled = 1;
    ${LINKS};`);
  const now = new Date(rs.recordsets[0][0].n).getTime();
  // when the engine last read the windows (the start of its last finished cycle): a window made or changed after that is not applied yet
  const seen = rs.recordsets[0][0].seen ? new Date(rs.recordsets[0][0].seen).getTime() : 0;
  const live = rs.recordsets[1].filter(w => w.live); const rest = rs.recordsets[1].filter(w => !w.live); const sigs = withServices(rs.recordsets[2], rs.recordsets[5]);
  const names = { target: new Map(rs.recordsets[3].map(r => [r.id, r.name])), service_group: new Map(rs.recordsets[4].map(r => [r.id, r.name])), signal: new Map(sigs.map(r => [r.id, r.name])) };
  const running = live.filter(w => inWindow(w, now));
  const admin = user.role === 'admin'; const works = admin || user.role === 'operator';
  const shape = w => {
    const { current, next } = w.enabled ? cover(w, now) : { current: null, next: [] };
    const mine = sigs.filter(s => applies(w, s));
    const phase = !w.enabled ? 'off' : w.kind === 'once' && new Date(w.end_utc).getTime() <= now ? 'past' : current ? 'active' : next[0] && next[0].start <= now + 7 * DAY ? 'upcoming' : 'idle';
    // ending it shows these as red at once (and opens their alerts): red underneath, held by maintenance, by nothing else
    const alone = s => !s.hold_reason && !running.some(o => o.id !== w.id && applies(o, s));
    const once = w.kind === 'once' && phase === 'active' && (admin || (user.role === 'operator' && w.created_by === user.login && operatorRow(w)));
    const limit = w.kind === 'once' ? new Date(w.start_utc).getTime() + (admin ? ADMIN_MAX_MIN : OP_MAX_MIN) * 60000 : 0;
    return { id: w.id, name: w.name, ...(works ? { reason: w.reason, created_by: w.created_by } : {}), scope: w.scope, scope_id: w.scope_id, scope_name: w.scope === 'all' ? null : names[w.scope].get(w.scope_id) ?? null,
      kind: w.kind, start_utc: w.start_utc, end_utc: w.end_utc, weekdays: w.weekdays, local_start: w.local_start, duration_min: w.duration_min, tz: w.tz, enabled: w.enabled, updated_utc: w.updated_utc,
      phase, ...(phase === 'active' && new Date(w.updated_utc).getTime() > seen ? { pending: true } : {}), current: current && { start_utc: iso(current.start), end_utc: iso(current.end), ...(current.endless ? { endless: true } : {}) }, next: next.map(o => ({ start_utc: iso(o.start), end_utc: iso(o.end) })),
      // shared: signals of systems this service is linked to that the window leaves alone, since other services count on them too
      ...(w.scope === 'service_group' ? { shared: sigs.filter(s => s.service_group_id == null && s.services.length > 1 && s.services.includes(w.scope_id)).length } : {}),
      signals: mine.length, will_alert: phase === 'active' ? mine.filter(s => s.hold_kind === 'maintenance' && s.raw_state === 'red' && !ofBefore(s, s.eval_key) && alone(s)).length : 0,
      can_end: once, can_extend: once && !!w.reason && new Date(w.end_utc).getTime() + 30 * 60000 <= limit };
  };
  const rank = { active: 0, upcoming: 1, idle: 2 };
  const first = live.map(shape).sort((a, b) => rank[a.phase] - rank[b.phase]
    || (a.phase === 'active' ? Date.parse(a.current.end_utc) - Date.parse(b.current.end_utc) : a.phase === 'upcoming' ? Date.parse(a.next[0].start_utc) - Date.parse(b.next[0].start_utc) : 0) || a.id - b.id);
  return { as_of_utc: iso(now), windows: [...first, ...rest.map(shape)] };
}

module.exports = { list, cover, operatorRow, WORKING, LINKS, OP_MAX_MIN, ADMIN_MAX_MIN };
