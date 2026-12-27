'use strict';
// What people see of the present: every signal as it is now, and the same rows put together as the overview, a business
// service or a system shows them. One reading feeds these three, so none contradicts another about it. (It is several
// statements, one after the other, not a snapshot; the signal list asks for a reading of its own.)
const settings = require('./settings');
const rag = require('./rag');
const maintView = require('./maint-view');
const { SYSTEM_SIGNAL } = require('./retention');
const { withServices, judge, byUrgency, signalsByUrgency } = require('./services');
const { ofBefore } = require('./alerts');

const POLICY_DEFAULT = { direction: 'high', amber_on: null, red_on: null, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900 };   // as the engine's (engine.js DEFAULT_POLICY)

// healthOf() -> the platform's health word (api.js /health)
function createSummary({ pool, engine, healthOf }) {
  // Every signal as it is saved and judged now, with the services it counts for. `where`: narrows the signals; without
  // it the switched-off ones are read too.
  async function read(where = '') {
    const rs = await pool.request().query(`SELECT s.id, s.name, c.code AS category, c.name AS category_name, s.target_id, t.name AS target, s.metric, s.source_id, s.hold_reason, s.enabled,
        s.unit, s.instance, s.required, s.service_group_id, g.name AS service_group, s.config_version, st.eval_key,
        CASE WHEN s.enabled = 0 THEN 'signal' WHEN t.enabled = 0 THEN 'target' WHEN src.enabled = 0 THEN 'source' END AS [off],
        st.state, st.gray_kind, st.since_utc, st.last_quality, st.last_reason_code, st.last_value, st.last_sample_utc, st.last_ok_utc, st.pending_state, st.pending_count, st.raw_reason_code,
        st.hold_kind, CASE WHEN st.hold_kind IS NOT NULL THEN st.raw_state END AS raw_state, st.hold_window_id AS maintenance_window_id, mw.name AS maintenance_window,
        -- whether last_value was read by the last collection. A signal keeps its last good value while its collection fails or its samples
        -- stopped, or has not been collected since it was switched on again (under a hold the reason of that is in raw_reason_code): history then, and beside the word Red it would read as the cause
        CASE WHEN st.last_value IS NOT NULL AND st.last_quality = 'ok' AND COALESCE(st.raw_reason_code, st.last_reason_code, '') NOT IN ('stale', 'no_data', 'not_collectable', 'source_unsupported', 'switched_on', 'key_changed', 'signal_disabled', 'target_disabled', 'source_disabled') THEN 1 ELSE 0 END AS value_current,
        p.id AS policy_id, p.direction, p.amber_on, p.red_on, p.inclusive, p.enter_n, p.exit_n
      FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target t ON t.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id
        LEFT JOIN source src ON src.id = s.source_id LEFT JOIN service_group g ON g.id = s.service_group_id LEFT JOIN maintenance_window mw ON mw.id = st.hold_window_id
        LEFT JOIN rag_policy p ON p.signal_id = s.id
      WHERE NOT (c.code = 'platform' AND t.name = 'platform' AND s.metric = 'capacity_pct')   -- an alarm shown in the platform block, not a site signal
        ${where}
      ORDER BY c.sort, t.name, s.name;
      SELECT service_group_id, target_id, role FROM service_target WHERE enabled = 1;
      SELECT id, name, contact, enabled FROM service_group; SELECT id, name, contact, enabled FROM target;
      SELECT id, signal_id, status, severity, opened_utc, ack_by, ack_expires_utc, assignee FROM alert WHERE status <> 'resolved';
      SELECT * FROM maintenance_window WHERE id IN (SELECT hold_window_id FROM signal_state WHERE hold_window_id IS NOT NULL);
      SELECT id, name, source_type, interval_s, enabled FROM source;`);
    const [rows, links, services, targets, alerts, windows, sources] = rs.recordsets;
    // (the newest of a signal's open alerts wins: ordered here, the set is small)
    const alertOf = new Map(alerts.sort((x, y) => Number(x.id) - Number(y.id)).map(a => [a.signal_id, a]));
    const serviceOf = new Map(services.map(g => [g.id, g])); withServices(rows, links);
    return { links, services, targets, windows, sources, alerts, signals: rows.map(({ maintenance_window_id: mwId, maintenance_window: mwName, eval_key: builtOn, config_version: version, services: belongs, ...row }) => {
      // A state of what the signal was before its system, metric, instance, unit or source was changed says nothing about what
      // it is now: unknown, without the old value and alert, as the engine will write it at its next cycle. (A hold goes on.)
      // Nor does one written while it was switched off, once it is on again.
      const other = !row.state ? null : ofBefore({ ...row, config_version: version }, builtOn) ? 'key_changed' : !row.off && rag.isOff(row) ? 'switched_on' : null;
      const r = !other ? row : { ...row, last_value: null, value_current: 0, last_quality: null, last_sample_utc: null, last_ok_utc: null, pending_state: null, pending_count: 0, raw_reason_code: other,
        ...(row.hold_kind ? { raw_state: 'gray' } : { state: 'gray', gray_kind: 'unknown', last_reason_code: other, since_utc: null }) };
      return { ...r, belongs, value_current: !!r.value_current, maintenance_window: mwId != null ? { id: mwId, name: mwName } : null, state: r.state || 'gray', gray_kind: r.state ? r.gray_kind : 'unknown', last_reason_code: r.state ? r.last_reason_code : 'no_data',
        // the services it counts for, as far as they are switched on
        services: belongs.map(id => serviceOf.get(id)).filter(g => g && g.enabled).map(g => ({ id: g.id, name: g.name })), alert: (!other && alertOf.get(r.id)) || null };
    }) };
  }
  // The signal list: the signals the engine works on (engine.js active()) — signal, target and its source switched on.
  const LISTED = ['id', 'name', 'category', 'category_name', 'target_id', 'target', 'metric', 'source_id', 'hold_reason', 'enabled', 'unit', 'instance', 'required', 'service_group_id', 'service_group', 'state', 'gray_kind', 'since_utc',
    'last_quality', 'last_reason_code', 'last_value', 'last_sample_utc', 'pending_state', 'pending_count', 'hold_kind', 'raw_state', 'maintenance_window', 'value_current', 'services'];
  const signalRows = async () => (await read('AND s.enabled = 1 AND t.enabled = 1 AND (s.source_id IS NULL OR src.enabled = 1)')).signals.map(r => ({ ...Object.fromEntries(LISTED.map(k => [k, r[k]])),
    alert: r.alert && { id: r.alert.id, status: r.alert.status, severity: r.alert.severity, ack_by: r.alert.ack_by, ack_expires_utc: r.alert.ack_expires_utc } }));

  // --- services and systems (docs/adr/011)
  const OFF_REASON = { signal: 'signal_disabled', target: 'target_disabled', source: 'source_disabled' };
  // A signal as the screens of a service and a system show it: what it is judged to be and since when, and — apart from
  // that — what was last observed, with its own time. A switched-off signal is known to be nothing, whatever its row still says.
  function factOf(s, windows) {
    const p = s.policy_id == null ? POLICY_DEFAULT : s; const held = s.state === 'gray' && s.gray_kind === 'hold';
    const w = held && s.hold_kind === 'maintenance' && s.maintenance_window ? windows.get(s.maintenance_window.id) : null;
    const off = !!s.off; const waits = !off && !held && s.pending_state && s.pending_state !== s.state;
    return { id: s.id, name: s.name, category: s.category, target_id: s.target_id, target: s.target, metric: s.metric, instance: s.instance, unit: s.unit, required: !!s.required, off: s.off || null, service_group_id: s.service_group_id, services: s.services, source_id: s.source_id,
      ...(off ? { state: 'gray', gray_kind: 'unknown', reason_code: OFF_REASON[s.off], since_utc: s.last_reason_code === OFF_REASON[s.off] ? s.since_utc : null } : { state: s.state, gray_kind: s.gray_kind, reason_code: s.last_reason_code, since_utc: s.since_utc }),
      quality: s.last_quality, value: !off && s.value_current ? s.last_value : null, last_value: s.last_value, last_sample_utc: s.last_sample_utc, last_ok_utc: s.last_ok_utc,
      pending: waits ? { state: s.pending_state, count: s.pending_count, need: rag.needed(p, s.state, s.pending_state) } : null,
      rule: p.amber_on == null && p.red_on == null ? null : { direction: p.direction, amber_on: p.amber_on, red_on: p.red_on, inclusive: !!p.inclusive },
      hold: held && !off ? { kind: s.hold_kind, reason: s.hold_reason, window: s.maintenance_window && { ...s.maintenance_window, end_utc: w && w.end }, raw_state: s.raw_state, raw_reason_code: s.raw_reason_code } : null,
      alert: s.alert && { id: s.alert.id, severity: s.alert.severity, acked: s.alert.status === 'ack', ack_by: s.alert.ack_by, assignee: s.alert.assignee, opened_utc: s.alert.opened_utc } };
  }
  const isSelf = s => s.category === 'platform' && s.target === 'platform' && s.metric === 'self';
  // one reading put together: { facts, services, … }. A service is judged from every signal that counts for it (also a
  // switched-off one) and the systems it is linked to, as far as those are switched on.
  function judgeAll(now, nowMs) {
    const windows = new Map(now.windows.map(w => { const c = maintView.cover(w, nowMs).current; return [w.id, { end: c && !c.endless ? new Date(c.end).toISOString() : null }]; }));
    const target = new Map(now.targets.map(t => [t.id, t]));
    const facts = now.signals.map(s => ({ ...factOf(s, windows), belongs: s.belongs, self: isSelf(s) }));
    const services = now.services.map(g => {
      const mine = facts.filter(f => !f.self && f.belongs.includes(g.id));
      // (MMP's own system has no signal that counts for a service: linked, it would leave the service unknown for good)
      const linked = now.links.filter(l => l.service_group_id === g.id).map(l => ({ ...target.get(l.target_id), role: l.role })).filter(t => t.name !== 'platform' || mine.some(f => f.target_id === t.id));
      return { id: g.id, name: g.name, contact: g.contact, enabled: !!g.enabled, mine, linked, ...judge(mine, { systems: linked.filter(t => t.enabled) }) };
    }).sort(byUrgency);
    return { ...now, facts, target, services, on: services.filter(g => g.enabled), by: new Map(services.map(g => [g.id, g])) };
  }
  const plain = ({ belongs, self, ...f }) => f;   // eslint-disable-line no-unused-vars
  const verdictOf = j => ({ state: j.state, gray_kind: j.gray_kind, reason: j.reason, optional: j.optional, counts: j.counts, lead: j.lead && plain(j.lead), lead_system: j.lead_system && { id: j.lead_system.id, name: j.lead_system.name } });

  // a system that is switched off and takes nothing from the service with it: at the end of the list
  const quiet = x => (!x.enabled && (x.reason !== 'switched_off' || x.optional) ? 1 : 0);
  // -> what a service's page shows, or null. A system's line is judged by the signals of it that count for this service,
  // which on a shared system may be fewer than its own page has.
  function serviceView(now, id) {
    const g = now.by.get(id); if (!g) return null;
    const ids = [...new Set([...g.linked.map(t => t.id), ...g.mine.map(f => f.target_id)])]; const uses = (o, tid) => o.linked.some(l => l.id === tid) || o.mine.some(f => f.target_id === tid);
    const systems = ids.map(tid => {
      const t = now.target.get(tid); const link = g.linked.find(l => l.id === tid); const mine = g.mine.filter(f => f.target_id === tid);
      return { id: tid, name: t.name, contact: t.contact, enabled: !!t.enabled, role: link ? link.role : null, linked: !!link, ...verdictOf(judge(mine, { systems: t.enabled ? [t] : [], optional: true })),
        others: now.on.filter(o => o.id !== id && uses(o, tid)).map(o => ({ id: o.id, name: o.name })) };
    }).sort((a, b) => quiet(a) - quiet(b) || byUrgency(a, b));
    return { generated_utc: now.generated_utc, service: { id, name: g.name, contact: g.contact, enabled: g.enabled, ...verdictOf(g) }, systems, signals: g.mine.map(plain).sort(signalsByUrgency) };
  }
  // -> what a system's page shows, or null: judged by every signal on it, whichever service it counts for
  function systemView(now, id) {
    const t = now.target.get(id); if (!t) return null;
    const mine = now.facts.filter(f => f.target_id === id);
    const used = now.on.filter(g => g.linked.some(l => l.id === id) || g.mine.some(f => f.target_id === id));
    // what a source brought is read off its signals here (one that is switched off tells what was, not what is: asked only when all of them are off, and then its time is the last there was): the newest
    // sample among them, and what was wrong with that collection — the rows of one answer come at one moment, a bad one among them is what is said
    const sources = now.sources.filter(s => mine.some(f => f.source_id === s.id)).map(s => {
      const all = mine.filter(f => f.source_id === s.id); const on = all.filter(f => !f.off); const of = on.length ? on : all; const bad = f => !f.off && f.quality != null && f.quality !== 'ok';
      const newest = k => of.filter(f => f[k]).sort((a, b) => b[k] - a[k] || bad(b) - bad(a))[0] || null; const last = newest('last_sample_utc'); const good = newest('last_ok_utc');
      return { id: s.id, name: s.name, type: s.source_type, interval_s: s.interval_s, enabled: !!s.enabled, last_sample_utc: last && last.last_sample_utc, last_ok_utc: good && good.last_ok_utc, reason_code: last && bad(last) ? (last.hold ? last.hold.raw_reason_code : last.reason_code) : null, signal_id: last && last.id };
    }).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
    return { generated_utc: now.generated_utc, system: { id, name: t.name, contact: t.contact, enabled: !!t.enabled, ...verdictOf(judge(mine, { systems: t.enabled ? [t] : [], optional: true })) },
      services: used.map(g => ({ id: g.id, name: g.name, contact: g.contact, state: g.state, gray_kind: g.gray_kind, reason: g.reason, role: (g.linked.find(l => l.id === id) || {}).role || null })), signals: mine.map(plain).sort(signalsByUrgency), sources };
  }

  const bothSettled = async ps => { const r = await Promise.allSettled(ps); const bad = r.find(x => x.status === 'rejected'); if (bad) throw bad.reason; return r.map(x => x.value); };
  // the present: { summary, now } from one reading
  async function present() {
    // two connections: the signals with what belongs to them, and the five small reads as one batch
    // (both are waited for even when one fails: the next summary does not start beside a read still running)
    const [all, small] = await bothSettled([read(), pool.request().query(`
      SELECT id, code, name, sort FROM signal_category WHERE code <> 'platform' ORDER BY sort;
      SELECT TOP (1) at_utc, cycle_ms, sources_run, target_fail, collector_fail, skipped, process_start_utc, restart_count FROM heartbeat ORDER BY id DESC;
      SELECT [key], value FROM setting WHERE [key] IN ('self_stale_s', 'display_tz', 'ack_expire_h');
      SELECT COUNT(*) AS n FROM state_transition WHERE kind = 'shown' AND at_utc < DATEADD(minute, 5, SYSUTCDATETIME()) AND at_utc >= CAST(CAST(CAST((SYSUTCDATETIME() AT TIME ZONE 'UTC') AT TIME ZONE 'Korea Standard Time' AS date) AS datetime2) AT TIME ZONE 'Korea Standard Time' AT TIME ZONE 'UTC' AS datetime2);
      -- the engine's own signals by their fixed key (enabled or not; a site signal in the platform category is not them)
      SELECT s.metric, st.state, st.last_reason_code, st.last_value, st.last_sample_utc FROM signal s JOIN signal_category c ON c.id = s.category_id
        JOIN target tg ON tg.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = s.id WHERE ${SYSTEM_SIGNAL};`)]);
    const [cats, hb, st, tr, sys] = small.recordsets.map(recordset => ({ recordset }));
    const set = Object.fromEntries(st.recordset.map(r => [r.key, r.value]));
    const nowMs = Date.now(); const generated = new Date(nowMs).toISOString();
    const now = { ...judgeAll(all, nowMs), generated_utc: generated }; const sigs = all.signals.filter(s => !s.off);
    const tiles = cats.recordset.map(c => {
      const mine = sigs.filter(s => s.category === c.code);
      const counts = { green: 0, amber: 0, red: 0, gray_unknown: 0, gray_hold: 0 };
      for (const s of mine) counts[s.state === 'gray' ? `gray_${s.gray_kind || 'unknown'}` : s.state]++;
      const agg = rag.aggregate(mine) || { state: 'gray', gray_kind: 'unknown' };
      return { code: c.code, name: c.name, state: agg.state, gray_kind: agg.gray_kind, counts, total: mine.length, empty: mine.length === 0 };
    });
    const live = sigs.filter(s => !(s.category === 'platform' && s.target === 'platform' && ['self', 'capacity_pct'].includes(s.metric)));
    // a row of a problem list: the signal, since when, and its open alert (whether somebody acknowledged it, and who — the
    // name is for people: a wall's answer leaves it out, forWall)
    const nowValue = s => (s.value_current ? s.last_value : null);
    const item = s => ({ id: s.id, name: s.name, target: s.target, metric: s.metric, unit: s.unit, since_utc: s.since_utc, duration_s: s.since_utc ? Math.round((nowMs - new Date(s.since_utc)) / 1000) : null, reason_code: s.last_reason_code,
      alert: s.alert ? { id: s.alert.id, severity: s.alert.severity, acked: s.alert.status === 'ack', ack_by: s.alert.status === 'ack' ? s.alert.ack_by : null } : null });
    const self = sys.recordset.find(s => s.metric === 'self'); const cap = sys.recordset.find(s => s.metric === 'capacity_pct');
    const h = hb.recordset[0];
    const free = live.filter(s => !s.services.length); const many = (list, state) => list.filter(s => (state === 'unknown' ? s.state === 'gray' && s.gray_kind !== 'hold' : s.state === state)).length;
    const summary = {
      generated_utc: generated,
      // the business services, the worst first, and what is watched outside all of them
      services: now.on.map(g => ({ id: g.id, name: g.name, ...verdictOf(g), alerts_unacked: g.mine.filter(f => f.alert && !f.alert.acked).length })),
      loose: { total: free.length, red: many(free, 'red'), amber: many(free, 'amber'), unknown: many(free, 'unknown') },
      tiles,
      red: live.filter(s => s.state === 'red').map(s => ({ ...item(s), value: nowValue(s) })),
      amber: live.filter(s => s.state === 'amber').map(s => ({ ...item(s), value: nowValue(s) })),
      unknown_gray: live.filter(s => s.state === 'gray' && s.gray_kind !== 'hold').map(item),
      // the one line: how many of what, and how long the oldest Red has been so (signals the site watches, not the platform's own)
      verdict: { total: live.length, red: live.filter(s => s.state === 'red').length, amber: live.filter(s => s.state === 'amber').length,
        unknown: live.filter(s => s.state === 'gray' && s.gray_kind !== 'hold').length, hold: live.filter(s => s.state === 'gray' && s.gray_kind === 'hold').length,
        oldest_red_since_utc: live.filter(s => s.state === 'red').map(s => s.since_utc).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0] || null },
      hold_gray_count: live.filter(s => s.state === 'gray' && s.gray_kind === 'hold').length,
      transitions_today: tr.recordset[0].n,
      open_alerts: all.alerts.length, open_unacked: all.alerts.filter(a => a.status === 'open').length,   // (of the reading the rows above are from)
      platform: {
        state: self && self.state ? self.state : 'gray', reason_code: self ? self.last_reason_code : null,
        // A7: data used against the Express limit (Amber at 70 %); not part of the platform's state or health
        capacity: cap && cap.state ? { state: cap.state, pct: cap.last_value == null ? null : Math.round(cap.last_value * 10) / 10, reason_code: cap.last_reason_code, at_utc: cap.last_sample_utc } : null,
        last_heartbeat_utc: h ? h.at_utc : null, cycle_ms: h ? h.cycle_ms : null, process_start_utc: h ? h.process_start_utc : null, restart_count: h ? h.restart_count : null,
        self_stale_s: settings.whole('self_stale_s', set.self_stale_s), display_tz: settings.zoneOr(set.display_tz), ack_expire_h: settings.ackHours(set.ack_expire_h),
        health: healthOf(), last_full_save_utc: engine.health.lastFullSaveMs ? new Date(engine.health.lastFullSaveMs).toISOString() : null, save_failures: engine.health.lastSaveFailures,
      },
    };
    return { summary, now };
  }
  // One reading is made at a time, whatever the number of screens asking (the overview, a service, a system). A request that arrives while one is being
  // computed gets the next one (started after it arrived, so never older than the request), shared with the others waiting.
  let sumNow = null; let sumNext = null;
  const start = () => (sumNow = present().finally(() => { sumNow = null; }));
  const shared = () => (!sumNow ? start() : (sumNext ||= sumNow.then(() => {}, () => {}).then(() => { sumNext = null; return start(); })));
  const sharedSummary = async () => (await shared()).summary;
  const service = async id => serviceView((await shared()).now, id);
  const system = async id => systemView((await shared()).now, id);
  // a wall account gets what the widgets of its boards show, and the few fields the "data stopped" band needs
  const WALL_BAND = ['state', 'last_heartbeat_utc', 'self_stale_s', 'display_tz', 'health'];
  const WALL_SIGNAL = ['id', 'name', 'category', 'category_name', 'target', 'state', 'gray_kind', 'value_current', 'last_value', 'unit', 'last_reason_code', 'last_sample_utc'];
  // a list row as a wall shows it: whether it is acknowledged, not by whom, and no alert number (a wall cannot open one)
  const wallRow = r => ({ id: r.id, name: r.name, target: r.target, metric: r.metric, since_utc: r.since_utc, duration_s: r.duration_s, reason_code: r.reason_code,
    ...('value' in r ? { value: r.value } : {}), ...(r.value != null ? { unit: r.unit } : {}), alert: r.alert ? { acked: r.alert.acked } : null });
  // which counts of the problem line a wall may have: those its boards already show in some form
  const COUNT_KINDS = { red: ['category_tiles', 'red_list', 'problem_list', 'signal_table'], unknown: ['category_tiles', 'unknown_gray_list', 'problem_list', 'signal_table'], amber: ['category_tiles', 'problem_list', 'signal_table'] };
  const VERDICT_KINDS = ['category_tiles', 'red_list', 'unknown_gray_list', 'problem_list', 'signal_table'];
  const forWall = (s, kinds) => ({
    generated_utc: s.generated_utc,
    ...(kinds.has('category_tiles') ? { tiles: s.tiles } : {}),
    ...(kinds.has('red_list') || kinds.has('problem_list') ? { red: s.red.map(wallRow) } : {}),
    ...(kinds.has('problem_list') ? { amber: s.amber.map(wallRow) } : {}),
    ...(kinds.has('unknown_gray_list') || kinds.has('problem_list') ? { unknown_gray: s.unknown_gray.map(wallRow) } : {}),
    ...(kinds.has('unknown_gray_list') ? { hold_gray_count: s.hold_gray_count } : {}),
    // the wall's problem strip: counts its boards already show in some form; the oldest Red only with a list that shows Red
    ...(VERDICT_KINDS.some(k => kinds.has(k)) ? { verdict: { ...Object.fromEntries(Object.entries(COUNT_KINDS).filter(([, ks]) => ks.some(k => kinds.has(k))).map(([c]) => [c, s.verdict[c]])),
      ...(kinds.has('red_list') || kinds.has('problem_list') || kinds.has('signal_table') ? { oldest_red_since_utc: s.verdict.oldest_red_since_utc } : {}) } } : {}),
    ...(kinds.has('platform_status') ? { transitions_today: s.transitions_today, open_alerts: s.open_alerts } : {}),
    platform: { ...Object.fromEntries((kinds.has('platform_status') ? [...WALL_BAND, 'reason_code', 'cycle_ms', 'restart_count'] : WALL_BAND).map(k => [k, s.platform[k]])),
      ...(kinds.has('platform_status') ? { capacity: s.platform.capacity && Object.fromEntries(['state', 'pct', 'reason_code'].map(k => [k, s.platform.capacity[k]])) } : {}) },
  });

  return { signalRows, sharedSummary, service, system, forWall, WALL_SIGNAL };
}

module.exports = { createSummary, POLICY_DEFAULT };
