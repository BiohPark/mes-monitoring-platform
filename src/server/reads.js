'use strict';
// Query contract v0.1 (S-33, T-CONTRACT) and the monthly report (A4, T-REPORT).
// Times in and out are UTC ISO; a range is [from, to). The database only sees UTC ranges; days and months are assigned
// here, by the local start of each UTC hour in the validated display_tz (any offset, also 30/45 minutes and DST): an
// hour belongs to the day/month in which it starts locally, and seconds are never split at local midnight.
const { sql } = require('./db');
const { keyOf, localParts, HOUR, SYSTEM_SIGNAL, SHOWN_COLS, inForce, closedFor, liveSeconds } = require('./retention');
const { localToUtc } = require('./maintenance');
const { LINKS } = require('./maint-view');
const { ofBefore, factsIn } = require('./alerts');
const { withServices } = require('./services');
const { whole, zoneOr } = require('./settings');
const { staleAfterMs, silenceLimitMs } = require('./rag');

const DAY = 24 * HOUR;
const CAP = 2000;                 // points per answer, every step
const SPAN_MAX = 400 * DAY;
const KEYS = ['green', 'amber', 'red', 'unknown', 'hold', 'disabled'];
class Bad extends Error { constructor(status, body) { super(body.error); this.status = status; this.body = body; } }

const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?Z$/;
function utcParam(v, name) {
  const d = typeof v === 'string' && UTC.test(v) ? new Date(v) : null;
  // a real calendar date (no 2026-02-30 rolled into March), years 2000..2999
  if (!d || !Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== v.slice(0, 10) || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2999) {
    throw new Bad(400, { error: 'bad_time', hint: `${name} must be a UTC time like 2026-12-01T00:00:00Z` });
  }
  return d;
}
const ceilHour = d => new Date(Math.ceil(d.getTime() / HOUR) * HOUR);

async function displayTz(pool) {
  const v = (await pool.request().query("SELECT value FROM setting WHERE [key] = 'display_tz'")).recordset.map(r => r.value)[0];
  return zoneOr(v);
}
async function closedBefore(pool) {
  const v = (await pool.request().query("SELECT value FROM setting WHERE [key] = 'finalized_before_utc'")).recordset.map(r => r.value)[0];
  return v ? new Date(v) : null;
}

// --- series: raw / hour / day of the signal's current meaning (config_version read once for values and meta)
async function series(pool, id, q) {
  const from = utcParam(q.from, 'from'); const to = utcParam(q.to, 'to');
  if (!(from < to)) throw new Bad(400, { error: 'bad_range', hint: 'from must be before to' });
  if (to - from > SPAN_MAX) throw new Bad(400, { error: 'bad_range', hint: 'at most 400 days' });
  if (q.step != null && !['raw', 'hour', 'day'].includes(q.step)) throw new Bad(400, { error: 'bad_step', hint: 'step is raw, hour or day' });
  // the signal's meaning, its name and its thresholds in one read: what the values are drawn against (v0.2). The
  // thresholds are today's; a save of the policy (any field) moves policy.updated_utc, it is not "when the line moved"
  const sig = (await pool.request().input('s', sql.Int, id).query(`SELECT s.config_version, s.name, s.unit, s.enabled, s.stale_after_s, src.interval_s, t.name AS target, c.code AS category, c.name AS category_name,
      p.id AS policy_id, p.direction, p.amber_on, p.red_on, p.inclusive, p.updated_utc AS policy_updated_utc
    FROM signal s JOIN target t ON t.id = s.target_id JOIN signal_category c ON c.id = s.category_id LEFT JOIN source src ON src.id = s.source_id LEFT JOIN rag_policy p ON p.signal_id = s.id WHERE s.id = @s`)).recordset[0];
  if (!sig) throw new Bad(404, { error: 'not found' });
  const v = sig.config_version; const tz = await displayTz(pool); const bnd = await closedBefore(pool);
  const bind = r => r.input('s', sql.Int, id).input('v', sql.Int, v).input('f', sql.DateTime2(3), from).input('t', sql.DateTime2(3), to);
  // rows are read up to CAP + 1: the limit is on what would be answered, not on the span
  const readRaw = async () => (await bind(pool.request()).input('n', sql.Int, CAP + 1).query(`SELECT TOP (@n) observed_utc, value, quality FROM sample_raw
    WHERE signal_id = @s AND config_version = @v AND observed_utc >= @f AND observed_utc < @t ORDER BY observed_utc, ingest_seq`)).recordset;
  // an hour is in the range when its UTC start is
  const readHours = async () => (await bind(pool.request()).input('n', sql.Int, CAP + 1).query(`SELECT TOP (@n) hour_utc, value_min, value_max, value_sum, ok_count, target_fail_count, collector_fail_count, is_final
    FROM sample_hourly WHERE signal_id = @s AND config_version = @v AND hour_utc >= @f AND hour_utc < @t ORDER BY hour_utc`)).recordset;
  let step = q.step; let rawRows = null; let rows = null;
  if (!step || step === 'raw') {
    if (step === 'raw' || to - from <= 2 * DAY) rawRows = await readRaw();
    // nothing raw in a range that was not asked for as raw (raw samples are kept for days, hours for much longer): the hours, when there are any
    if (!step && rawRows && !rawRows.length) { rows = await readHours(); if (!rows.length) step = 'raw'; }
    else if (rawRows && rawRows.length <= CAP) step = 'raw';
    else if (step === 'raw') { rows = await readHours(); throw new Bad(400, { error: 'too_many_points', use: rows.length <= CAP ? 'hour' : 'day' }); }
  }
  if (step !== 'raw' && step !== 'day') {
    rows = rows || await readHours();
    if (rows.length <= CAP) step = 'hour';
    else if (step === 'hour') throw new Bad(400, { error: 'too_many_points', use: 'day' });
    else step = 'day';
  }
  let points;
  if (step === 'raw') {
    const Q = ['ok', 'target_fail', 'collector_fail'];
    points = rawRows.map(r => ({ t: r.observed_utc, v: r.value, q: Q[r.quality] }));
  } else {
    // a day answer reads every hour of the span (at most 400 days x 24 x versions of one signal: bounded)
    if (step === 'day' && (!rows || rows.length > CAP)) rows = (await bind(pool.request()).query(`SELECT hour_utc, value_min, value_max, value_sum, ok_count, target_fail_count, collector_fail_count, is_final
      FROM sample_hourly WHERE signal_id = @s AND config_version = @v AND hour_utc >= @f AND hour_utc < @t ORDER BY hour_utc`)).recordset;
    const pt = (t, a) => ({ t, min: a.ok ? a.min : null, max: a.ok ? a.max : null, avg: a.ok ? a.sum / a.ok : null, ok: a.ok, tf: a.tf, cf: a.cf, provisional: a.prov });
    const acc = r => ({ min: r.value_min, max: r.value_max, sum: r.value_sum || 0, ok: r.ok_count, tf: r.target_fail_count, cf: r.collector_fail_count, prov: !r.is_final });
    if (step === 'hour') points = rows.map(r => pt(r.hour_utc, acc(r)));
    else {
      const days = new Map();
      for (const r of rows) {
        const d = localParts(new Date(r.hour_utc), tz).date; const a = acc(r); const o = days.get(d);
        if (!o) { days.set(d, a); continue; }
        o.min = o.min == null ? a.min : a.min == null ? o.min : Math.min(o.min, a.min); o.max = o.max == null ? a.max : a.max == null ? o.max : Math.max(o.max, a.max);
        o.sum += a.sum; o.ok += a.ok; o.tf += a.tf; o.cf += a.cf; o.prov = o.prov || a.prov;
      }
      // a day is closed only when every hour of it is before the closed boundary
      const openFrom = bnd ? localParts(bnd, tz).date : '';
      points = [...days].map(([d, a]) => ({ ...pt(d, a), provisional: a.prov || !bnd || d >= openFrom }));
    }
  }
  // values of an earlier meaning in the range are not drawn; the screen says so instead of showing a silent hole
  const earlier = v > 1 && (await bind(pool.request()).query(`SELECT CASE WHEN EXISTS (SELECT 1 FROM sample_hourly WHERE signal_id = @s AND config_version < @v AND hour_utc >= @f AND hour_utc < @t AND ok_count + target_fail_count + collector_fail_count > 0)
    OR EXISTS (SELECT 1 FROM sample_raw WHERE signal_id = @s AND config_version < @v AND observed_utc >= @f AND observed_utc < @t) THEN 1 ELSE 0 END AS e`)).recordset[0].e === 1;
  return { meta: { step, from: from.toISOString(), to: to.toISOString(), display_tz: tz, config_version: v, closed_before_utc: bnd ? bnd.toISOString() : null, points: points.length,
    earlier_version_in_range: earlier,
    signal: { name: sig.name, target: sig.target, category: sig.category, category_name: sig.category_name, unit: sig.unit, enabled: !!sig.enabled, stale_after_s: sig.stale_after_s,
      gap_after_s: (step === 'raw' ? staleAfterMs : silenceLimitMs)(sig.stale_after_s, sig.interval_s) / 1000 },   // a silence longer than this is a gap (0: no rule)
    policy: sig.policy_id == null ? null : { direction: sig.direction, amber_on: sig.amber_on, red_on: sig.red_on, inclusive: !!sig.inclusive, updated_utc: sig.policy_updated_utc } }, points };
}

// --- states: the shown state through [from, to) — the state at `from` and the changes inside, oldest first (v0.2).
// "Shown" is what was recorded: while the engine is stopped nothing is recorded, so a reader lays the sample gaps of
// the series over it. At most STATE_CAP changes: beyond it the latest ones are answered, truncated is true and start
// is null (the state before the first answered change is not made up). Nothing after the database's now (as_of_utc).
// Of changes whose times and ids disagree (the clock was set back) the later id holds: inForce in retention.js.
const STATE_CAP = 2000;
async function states(pool, id, q) {
  const from = utcParam(q.from, 'from'); const to = utcParam(q.to, 'to');
  if (!(from < to)) throw new Bad(400, { error: 'bad_range', hint: 'from must be before to' });
  if (to - from > SPAN_MAX) throw new Bad(400, { error: 'bad_range', hint: 'at most 400 days' });
  const head = (await pool.request().input('s', sql.Int, id).query('SELECT (SELECT id FROM signal WHERE id = @s) AS id, CAST(SYSUTCDATETIME() AS datetime2(3)) AS n')).recordset[0];
  if (head.id == null) throw new Bad(404, { error: 'not found' });
  const asOf = new Date(head.n); const end = asOf < to ? asOf : to;
  const shape = r => ({ id: String(r.id), at_utc: r.at_utc, to_state: r.to_state, gray_kind: r.gray_kind, key: keyOf(r.to_state, r.gray_kind, r.reason_code), reason_code: r.reason_code, value: r.value });
  const bind = r => r.input('s', sql.Int, id).input('f', sql.DateTime2(3), from).input('e', sql.DateTime2(3), end);
  const rows = end > from ? (await bind(pool.request()).input('n', sql.Int, STATE_CAP + 1).query(`SELECT TOP (@n) ${SHOWN_COLS} FROM state_transition
    WHERE signal_id = @s AND kind = 'shown' AND at_utc >= @f AND at_utc < @e ORDER BY at_utc DESC, id DESC`)).recordset : [];
  const truncated = rows.length > STATE_CAP; if (truncated) rows.length = STATE_CAP;
  // the state before the first of them (of a cut list: only to know which of its rows still hold; it is not answered).
  // A range that begins after now has no state yet: nothing is answered ahead of the database's clock
  const before = truncated ? new Date(rows[rows.length - 1].at_utc) : from;
  const st = !(end > from) ? null : (await pool.request().input('s', sql.Int, id).input('f', sql.DateTime2(3), before).query(`SELECT TOP (1) ${SHOWN_COLS} FROM state_transition
    WHERE signal_id = @s AND kind = 'shown' AND at_utc < @f ORDER BY id DESC`)).recordset[0] || null;
  const byId = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  const changes = inForce(rows.sort(byId), st).map(shape);
  return { meta: { from: from.toISOString(), to: to.toISOString(), as_of_utc: asOf.toISOString(), truncated, changes: changes.length },
    start: st && !truncated ? { state: st.to_state, gray_kind: st.gray_kind, key: keyOf(st.to_state, st.gray_kind, st.reason_code), reason_code: st.reason_code, since_utc: st.at_utc } : null, changes };
}

// --- keyset paging: id DESC, before_id a positive integer (bigint as decimal text), limit 1..500 (default 200)
function pageArgs(q) {
  const limit = q.limit == null ? 200 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Bad(400, { error: 'bad_limit', hint: 'limit is 1..500' });
  if (q.before_id != null && !(/^[1-9]\d{0,18}$/.test(String(q.before_id)) && BigInt(q.before_id) <= 9223372036854775807n)) throw new Bad(400, { error: 'bad_before_id' });
  return { limit, before: q.before_id != null ? String(q.before_id) : null };
}
function paged(reply, rows, limit) {
  const more = rows.length > limit; const out = more ? rows.slice(0, limit) : rows;
  reply.header('x-has-more', String(more));
  if (more) reply.header('x-next-before-id', String(out[out.length - 1].id));
  return out;
}

async function transitions(pool, reply, id, q) {
  const { limit, before } = pageArgs(q);
  const rows = (await pool.request().input('s', sql.Int, id).input('n', sql.Int, limit + 1).input('b', sql.BigInt, before)
    .query(`SELECT TOP (@n) id, from_state, to_state, gray_kind, at_utc, value, quality, reason_code FROM state_transition
      WHERE signal_id = @s AND kind = 'shown' AND (@b IS NULL OR id < @b) ORDER BY id DESC`)).recordset;
  return paged(reply, rows, limit);
}

// alerts: the active ones (open, ack) are always listed in full, however old — the queue a shift hands over. Resolved
// ones are paged. status=all: every active alert, then the first page of resolved ones; with before_id, resolved only
// (the next pages). A list is read again from its first page to see changes.
const ALERT_COLS = `a.id, a.dedup_key, a.signal_id, a.status, a.severity, a.reason_code, a.opened_utc, a.ack_utc, a.ack_by, a.ack_expires_utc, a.assignee, a.note_count,
  a.resolved_utc, a.resolved_reason, a.notify_count, a.repeat_count, a.last_channel_result, s.name AS signal_name, s.target_id AS target_now, t.name AS target_name,
  s.enabled AS signal_enabled, s.metric AS s_metric, s.instance AS s_instance, s.config_version AS s_version, st.eval_key AS s_built_on, st.state, st.gray_kind, st.hold_kind, e.action AS e_action, e.at_utc AS e_at, e.before_json AS e_before`;
// (the signal as it is shown now; and, for an alert that is open, the newest of ack / unack / ack_expired in its trail:
// one seek on ix_audit_entity per open alert)
const ALERT_FROM = `FROM alert a JOIN signal s ON s.id = a.signal_id JOIN target t ON t.id = s.target_id LEFT JOIN signal_state st ON st.signal_id = a.signal_id
  OUTER APPLY (SELECT TOP (1) l.action, l.at_utc, l.before_json FROM audit_log l WHERE a.status = 'open' AND l.entity = 'alert' AND l.entity_id = CAST(a.id AS nvarchar(64))
    AND l.action IN ('ack', 'unack', 'ack_expired') ORDER BY l.id DESC) e`;
const NOTE_MAX = 2000;
const parse = j => { try { const v = JSON.parse(j || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
// What a row of an alert's trail says, by its action — named fields only, and only as text (never a text that is
// itself JSON: this product writes none there). One reading for the list and for the history.
function trail(r, noteMax = NOTE_MAX) {
  const a = parse(r.after_json); const b = parse(r.before_json);
  const text = (v, n = 400) => (typeof v === 'string' && !jsonText(v) ? v.slice(0, n) : undefined);
  const out = { id: r.id, at_utc: r.at_utc, actor: r.actor, action: r.action };
  const note = r.action === 'note' ? text(a.text, noteMax) : r.action === 'ack' ? text(a.note, noteMax) : undefined;
  if (note !== undefined) out.text = note;
  const time = v => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);   // (a time a screen can show, or none)
  if (r.action === 'ack') out.expires_utc = time(a.expires_utc);
  if (r.action === 'ack_expired' || r.action === 'unack') { out.ack_by = text(b.ack_by) ?? null; out.expires_utc = time(b.expires_utc); }
  if (r.action === 'take' || r.action === 'release') { out.assignee = text(a.assignee) ?? null; out.was = text(b.assignee) ?? null; }
  return out;
}
// a row as the screens read it: the signal's state as the signal list gives it (no state row yet, or one of what the
// signal was before it was changed: gray, unknown);
// target_id: the system it is about (ofItsTarget, else the one the signal watches);
// ack_ended when the last thing that happened to its acknowledgement was its end by time
function alertRow({ e_action: act, e_at: at, e_before: before, target_now: target, s_metric: metric, s_instance: instance, s_version: version, s_built_on: builtOn, ...r }) {
  const known = r.state && (r.hold_kind || !ofBefore({ id: r.signal_id, target_id: target, metric, instance, config_version: version }, builtOn));
  const ended = r.status === 'open' && act === 'ack_expired' ? { by: trail({ action: act, before_json: before }).ack_by, at_utc: at } : null;
  return { ...r, target_id: r.target_id ?? target, state: known ? r.state : 'gray', gray_kind: known ? r.gray_kind : 'unknown', ack_ended: ended };
}
// The target an alert was about is in its key (signal:target:metric, alerts.js dedupKey). A signal that watches another
// target by now does not take its old alerts along: they are named after the target they were about.
async function ofItsTarget(pool, rows) {
  const was = r => { const m = /^(\d+):([1-9]\d{0,9}):/.exec(r.dedup_key); const id = m && m[1] === String(r.signal_id) ? Number(m[2]) : null; return id != null && id !== r.target_now && id <= 2147483647 ? id : null; };
  const ids = [...new Set(rows.map(was).filter(x => x != null))];
  if (!ids.length) return rows;
  const by = new Map((await pool.request().query(`SELECT id, name FROM target WHERE id IN (${ids.join(', ')})`)).recordset.map(x => [x.id, x.name]));
  return rows.map(r => { const id = was(r); return id == null ? r : { ...r, target_id: id, target_name: by.get(id) ?? `#${id}` }; });
}
// the newest note of each alert (a note, or the note that came with an acknowledgement — an acknowledgement without
// one is not looked at): the newest five such rows of each alert that has notes, the first that reads as a note
async function lastNotes(pool, rows) {
  const ids = rows.filter(r => r.note_count > 0).map(r => String(r.id)).filter(x => /^\d+$/.test(x));
  const by = new Map();
  if (ids.length) {
    const rs = (await pool.request().query(`SELECT x.entity_id, x.id, x.at_utc, x.actor, x.action, x.after_json FROM (
        SELECT l.entity_id, l.id, l.at_utc, l.actor, l.action, l.after_json, ROW_NUMBER() OVER (PARTITION BY l.entity_id ORDER BY l.id DESC) AS rn
        FROM audit_log l WHERE l.entity = 'alert' AND (l.action = 'note' OR (l.action = 'ack' AND l.after_json LIKE '%"note":%')) AND l.entity_id IN (${ids.map(x => `'${x}'`).join(', ')})) x
      WHERE x.rn <= 5 ORDER BY x.id DESC`)).recordset;
    for (const r of rs) { if (by.has(r.entity_id)) continue; const t = trail(r, 300); if (t.text !== undefined) by.set(r.entity_id, { text: t.text, by: r.actor, at_utc: r.at_utc }); }
  }
  return rows.map(r => ({ ...r, last_note: by.get(String(r.id)) || null }));
}
// notes: true for a person who works the alerts (operator, administrator) asking with include=last_note
const ALERT_PARAMS = ['status', 'limit', 'before_id', 'from', 'to', 'signal_id', 'include'];
async function alertList(pool, reply, q, notes = false) {
  const extra = Object.keys(q || {}).filter(k => !ALERT_PARAMS.includes(k));
  if (extra.length) throw new Bad(400, { error: 'bad_parameter', hint: ALERT_PARAMS.join(', ') });
  const status = q.status || 'all';
  if (!['all', 'active', 'open', 'ack', 'resolved'].includes(status)) throw new Bad(400, { error: 'bad_status', hint: 'status is all, active, open, ack or resolved' });
  if (q.include != null && q.include !== 'last_note') throw new Bad(400, { error: 'bad_include', hint: 'include is last_note' });
  const time = k => { const v = q[k]; if (v == null || v === '') return null; try { return utcParam(v, k); } catch { throw new Bad(400, { error: `bad_${k}` }); } };
  const from = time('from'); const to = time('to');
  // when an alert ended, [from, to): a question about closed alerts only
  if ((from || to) && status !== 'resolved') throw new Bad(400, { error: 'bad_parameter', hint: 'from and to go with status=resolved' });
  if (from && to && to <= from) throw new Bad(400, { error: 'bad_to', hint: 'to must be after from' });
  // one signal's closed alerts (also of a signal that is switched off)
  const sid = q.signal_id == null || q.signal_id === '' ? null : /^[1-9]\d{0,9}$/.test(String(q.signal_id)) && Number(q.signal_id) <= 2147483647 ? Number(q.signal_id) : NaN;
  if (Number.isNaN(sid)) throw new Bad(400, { error: 'bad_signal_id', hint: 'signal_id is the number of a signal' });
  if (sid != null && status !== 'resolved') throw new Bad(400, { error: 'bad_parameter', hint: 'signal_id goes with status=resolved' });
  const { limit, before } = pageArgs(q);
  const active = async () => (await pool.request().query(`SELECT ${ALERT_COLS} ${ALERT_FROM} WHERE a.status ${status === 'open' ? "= 'open'" : status === 'ack' ? "= 'ack'" : "<> 'resolved'"} ORDER BY a.id DESC`)).recordset;
  const resolved = async () => paged(reply, (await pool.request().input('n', sql.Int, limit + 1).input('b', sql.BigInt, before).input('f', sql.DateTime2(3), from).input('t', sql.DateTime2(3), to).input('s', sql.Int, sid)
    .query(`SELECT TOP (@n) ${ALERT_COLS} ${ALERT_FROM} WHERE a.status = 'resolved' AND (@s IS NULL OR a.signal_id = @s) AND (@b IS NULL OR a.id < @b) AND (@f IS NULL OR a.resolved_utc >= @f) AND (@t IS NULL OR a.resolved_utc < @t) ORDER BY a.id DESC OPTION (RECOMPILE)`)).recordset, limit);
  let rows;
  if (status === 'resolved' || (status === 'all' && before)) rows = await resolved();
  else if (status !== 'all') { reply.header('x-has-more', 'false'); rows = await active(); }
  else { const act = await active(); const res = await resolved(); const seen = new Set(act.map(a => String(a.id))); rows = [...act, ...res.filter(a => !seen.has(String(a.id)))]; }   // resolved between the two reads: listed once
  rows = (await ofItsTarget(pool, rows)).map(alertRow);
  return notes && q.include === 'last_note' ? lastNotes(pool, rows) : rows;
}
// What was known when an alert opened (opened_json, alerts.js openedOf): named fields only, each of its own form. null: it
// opened before this was kept.
function openedRow(json) {
  const o = factsIn(json); if (!o) return null;
  const text = v => (typeof v === 'string' && !jsonText(v) ? v.slice(0, 200) : null); const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const time = v => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);
  const p = o.rule && typeof o.rule === 'object' ? o.rule : null;
  return { signal: text(o.signal), target: text(o.target), services: (Array.isArray(o.services) ? o.services : []).slice(0, 50).map(s => (s && text(s.name)) || null).filter(Boolean),
    value: num(o.value), unit: text(o.unit), reason_code: text(o.reason_code), since_utc: time(o.since_utc), last_value: num(o.last_value), last_ok_utc: time(o.last_ok_utc),
    rule: p ? { direction: text(p.direction), amber_on: num(p.amber_on), red_on: num(p.red_on), inclusive: p.inclusive === true, gray_escalate_s: num(p.gray_escalate_s) } : null };
}
// one alert, as the list gives it (with its last note for those who work the alerts), with what was known when it opened
// and the alert it follows (an unknown that turned Red: who had it is who knows)
async function alertOne(pool, id, notes = false) {
  const found = (await pool.request().input('id', sql.BigInt, id).query(`SELECT ${ALERT_COLS}, a.opened_json ${ALERT_FROM} WHERE a.id = @id`)).recordset;
  if (!found.length) throw new Bad(404, { error: 'not found' });
  const json = found[0].opened_json; delete found[0].opened_json;
  const rows = (await ofItsTarget(pool, found)).map(alertRow);
  const was = (factsIn(json) || {}).previous;
  const previous = typeof was === 'string' && /^[1-9]\d{0,15}$/.test(was) ? (await pool.request().input('id', sql.BigInt, was).input('s', sql.Int, rows[0].signal_id)
    .query('SELECT id, severity, status, assignee, ack_by, opened_utc, resolved_utc, resolved_reason FROM alert WHERE id = @id AND signal_id = @s')).recordset[0] || null : null;
  return { ...(notes ? await lastNotes(pool, rows) : rows)[0], opened: openedRow(json), previous, services: await countsFor(pool, rows[0]) };
}
// the services an alert's signal counts for now, as far as they are switched on; none when it watches another system by now, or is one of MMP's own
async function countsFor(pool, { signal_id: id, target_id: target }) {
  const [own, links, groups] = (await pool.request().input('s', sql.Int, id).input('t', sql.Int, target).query(`SELECT s.id, s.target_id, s.service_group_id FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target tg ON tg.id = s.target_id WHERE s.id = @s AND s.target_id = @t AND NOT ${SYSTEM_SIGNAL};
    ${LINKS} AND target_id = @t; SELECT id, name FROM service_group WHERE enabled = 1`)).recordsets;
  return own.length ? withServices(own, links)[0].services.map(g => groups.find(x => x.id === g)).filter(Boolean) : [];
}

// one alert's history: its rows of the audit trail, newest first (trail() above). whole: notes as they were written
// (operator, administrator); otherwise cut at 400 characters.
async function alertEvents(pool, reply, id, q, whole = false) {
  const { limit, before } = pageArgs(q);
  if (!(await pool.request().input('id', sql.BigInt, id).query('SELECT 1 AS x FROM alert WHERE id = @id')).recordset.length) throw new Bad(404, { error: 'not found' });
  const rows = (await pool.request().input('id', sql.NVarChar(64), String(id)).input('n', sql.Int, limit + 1).input('b', sql.BigInt, before)
    .query(`SELECT TOP (@n) id, at_utc, actor, action, before_json, after_json FROM audit_log WHERE entity = 'alert' AND entity_id = @id AND (@b IS NULL OR id < @b) ORDER BY id DESC`)).recordset;
  return paged(reply, rows, limit).map(r => trail(r, whole ? NOTE_MAX : 400));
}

// --- what was changed in a signal and in its rule (U3b), out of the trail: newest first. Named fields only. Everybody
// who reads signals gets when and which fields; values and who are the administrator's (a name or a hold reason of
// the past is not everybody's). At most CHANGE_ROWS rows of the trail are looked at: `truncated` says there were more.
const CHANGE_FIELDS = { signal: ['name', 'metric', 'instance', 'unit', 'category_id', 'target_id', 'source_id', 'required', 'stale_after_s', 'hold_reason', 'enabled'],
  rag_policy: ['direction', 'amber_on', 'red_on', 'inclusive', 'enter_n', 'exit_n', 'target_fail_state', 'gray_escalate_s'] };
const CHANGE_ROWS = 500;
// (a text that is itself a JSON object or list is not a value this product wrote into one of these fields; "[line 1] cpu" is a name)
function jsonText(v) { if (!/^\s*[{[]/.test(v)) return false; try { const x = JSON.parse(v); return !!x && typeof x === 'object'; } catch { return false; } }
const plain = v => (v == null || typeof v === 'number' || typeof v === 'boolean' ? v ?? null : typeof v === 'string' && !jsonText(v) ? v.slice(0, 200) : undefined);
async function signalChanges(pool, id, q, full) {
  const extra = Object.keys(q || {}).filter(k => k !== 'from' && k !== 'to');
  if (extra.length) throw new Bad(400, { error: 'bad_parameter', hint: 'from, to' });
  const time = k => { const v = q[k]; if (v == null || v === '') return null; try { return utcParam(v, k); } catch { throw new Bad(400, { error: `bad_${k}` }); } };
  const from = time('from'); const to = time('to');
  if (from && to && to <= from) throw new Bad(400, { error: 'bad_to', hint: 'to is after from' });
  // the signal and its one rule (a rule stays with its signal), then one seek per thing on the trail's index, newest first
  const head = (await pool.request().input('s', sql.Int, id).query('SELECT s.id, (SELECT TOP (1) p.id FROM rag_policy p WHERE p.signal_id = s.id ORDER BY p.id) AS policy_id FROM signal s WHERE s.id = @s')).recordset[0];
  if (!head) throw new Bad(404, { error: 'not found' });
  const one = (entity, key) => `SELECT TOP (@n) id, at_utc, actor, action, entity, before_json, after_json FROM audit_log WHERE entity = '${entity}' AND entity_id = ${key}
      AND action IN ('create', 'update') AND (@from IS NULL OR at_utc >= @from) AND (@to IS NULL OR at_utc < @to) ORDER BY id DESC`;
  const rows = (await pool.request().input('s', sql.NVarChar(64), String(id)).input('p', sql.NVarChar(64), head.policy_id == null ? null : String(head.policy_id)).input('n', sql.Int, CHANGE_ROWS + 1).input('from', sql.DateTime2(3), from).input('to', sql.DateTime2(3), to)
    .query(`SELECT TOP (@n) * FROM (SELECT * FROM (${one('signal', '@s')}) a UNION ALL SELECT * FROM (${one('rag_policy', '@p')}) b) x ORDER BY id DESC OPTION (RECOMPILE)`)).recordset;
  const truncated = rows.length > CHANGE_ROWS; if (truncated) rows.pop();
  const obj = text => { try { const o = JSON.parse(text); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
  const changes = [];
  for (const r of rows) {
    const b = obj(r.before_json); const a = obj(r.after_json);
    const fields = [];
    for (const f of CHANGE_FIELDS[r.entity] || []) {
      const x = plain(b[f]); const y = plain(a[f]);
      if (x === undefined || y === undefined || x === y || (r.action === 'create' && (y == null || y === ''))) continue;
      fields.push(full ? { field: f, before: r.action === 'create' ? null : x, after: y } : { field: f });
    }
    if (fields.length) changes.push({ id: String(r.id), at_utc: r.at_utc, entity: r.entity, action: r.action, ...(full ? { actor: r.actor } : {}), changes: fields });
  }
  return { truncated, changes };
}

// --- the audit trail: filters (all optional), newest first, paged by id. from/to: UTC instants, [from, to).
const AUDIT_KEYS = ['entity', 'entity_id', 'actor', 'action', 'from', 'to', 'limit', 'before_id'];
function auditArgs(q, maxLimit = 500) {
  const extra = Object.keys(q || {}).filter(k => !AUDIT_KEYS.includes(k));
  if (extra.length) throw new Bad(400, { error: 'bad_parameter', hint: `filters are ${AUDIT_KEYS.join(', ')}` });
  const str = (k, max) => { const v = q[k]; if (v == null || v === '') return null; if (typeof v !== 'string' || v.length > max) throw new Bad(400, { error: `bad_${k}` }); return v; };
  const time = k => { const v = q[k]; if (v == null || v === '') return null; try { return utcParam(v, k); } catch { throw new Bad(400, { error: `bad_${k}`, hint: 'a UTC instant such as 2026-12-01T00:00:00Z (a real date, years 2000..2999)' }); } };
  const limit = q.limit == null ? 200 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new Bad(400, { error: 'bad_limit', hint: `limit is 1..${maxLimit}` });
  if (q.before_id != null && !(/^[1-9]\d{0,18}$/.test(String(q.before_id)) && BigInt(q.before_id) <= 9223372036854775807n)) throw new Bad(400, { error: 'bad_before_id' });
  const f = { entity: str('entity', 32), entity_id: str('entity_id', 64), actor: str('actor', 64), action: str('action', 32), from: time('from'), to: time('to') };
  if (f.from && f.to && f.to <= f.from) throw new Bad(400, { error: 'bad_to', hint: 'to is after from' });
  return { ...f, limit, before: q.before_id != null ? String(q.before_id) : null, shown: Object.fromEntries(Object.entries(f).filter(([, v]) => v != null).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) };
}
async function auditRows(pool, a, n) {
  const r = pool.request().input('n', sql.Int, n).input('b', sql.BigInt, a.before).input('e', sql.NVarChar(32), a.entity).input('eid', sql.NVarChar(64), a.entity_id)
    .input('who', sql.NVarChar(64), a.actor).input('act', sql.NVarChar(32), a.action).input('from', sql.DateTime2(3), a.from).input('to', sql.DateTime2(3), a.to);
  // OPTION (RECOMPILE): the plan is made for the filters this call has (one statement, any combination)
  return (await r.query(`SELECT TOP (@n) id, at_utc, actor, action, entity, entity_id, before_json, after_json FROM audit_log
    WHERE (@b IS NULL OR id < @b) AND (@e IS NULL OR entity = @e) AND (@eid IS NULL OR entity_id = @eid) AND (@who IS NULL OR actor = @who) AND (@act IS NULL OR action = @act)
      AND (@from IS NULL OR at_utc >= @from) AND (@to IS NULL OR at_utc < @to) ORDER BY id DESC OPTION (RECOMPILE)`)).recordset;
}
// The list also says what a row itself does not name: the signal of a threshold rule, the two ends of a service's part, the source that was tested once
// (entity_name, as it is called today). Asked for the rows of the page only, and only when it has such rows.
const NAMED = [
  { of: r => r.entity === 'rag_policy', sql: ids => `SELECT p.id, s.name FROM rag_policy p JOIN signal s ON s.id = p.signal_id WHERE p.id IN (${ids})` },
  { of: r => r.entity === 'service_target', sql: ids => `SELECT x.id, CONCAT(g.name, N' – ', t.name) AS name FROM service_target x JOIN service_group g ON g.id = x.service_group_id JOIN target t ON t.id = x.target_id WHERE x.id IN (${ids})` },
  { of: r => r.entity === 'source' && r.action === 'probe', sql: ids => `SELECT id, name FROM source WHERE id IN (${ids})` },
];
async function auditList(pool, reply, q) {
  const a = auditArgs(q);
  const rows = paged(reply, await auditRows(pool, a, a.limit + 1), a.limit);
  for (const n of NAMED) {
    const mine = rows.filter(n.of);
    // (entity_id is text: only what is an int is put into the statement)
    const ids = [...new Set(mine.map(r => String(r.entity_id)).filter(x => /^[1-9]\d{0,9}$/.test(x) && Number(x) <= 2147483647))];
    if (!ids.length) continue;
    const by = new Map((await pool.request().query(n.sql(ids.join(',')))).recordset.map(x => [String(x.id), x.name]));
    for (const r of mine) if (by.has(String(r.entity_id))) r.entity_name = by.get(String(r.entity_id));
  }
  return rows;
}

// --- monthly report
// availability = (green + amber) / (green + amber + red): unknown, hold and off are outside it; no observed time -> null.
// unknown_share = unknown / (green + amber + red + unknown). Seconds: final hours from the hourly rows, hours not
// closed yet computed now from the shown history (no no-sample rule for those: provisional). Alerts by the local month
// in which they opened; mean time to recover over those resolved as "recovered" (it can still change while alerts
// opened in the month are open). Names, categories and service groups are today's.
const ratio = (a, b) => (b > 0 ? a / b : null);
// observed = G + A + R; watched = observed + unknown (the time the signal was looked after: maintenance and switched
// off are outside both); coverage = observed / watched. Alerts: the ones opened in the month, how they stand at the
// report's as_of (recovered, ended otherwise, still open), and the mean time to Green over the recovered ones.
function measures(sec, al = {}) {
  const obs = sec.green + sec.amber + sec.red;
  return { seconds: sec, observed_s: obs, watched_s: obs + sec.unknown, availability: ratio(sec.green + sec.amber, obs), unknown_share: ratio(sec.unknown, obs + sec.unknown),
    coverage: ratio(obs, obs + sec.unknown), new_alerts: al.n || 0, recovered_alerts: al.rec || 0, ended_other: al.other || 0, still_open: al.open || 0, carried_open: al.carried || 0,
    mttr_s: al.rec ? Math.round(al.ms / al.rec / 1000) : null };
}
const noAlerts = () => ({ n: 0, rec: 0, ms: 0, other: 0, open: 0, carried: 0 });
const addAl = (o, a) => { for (const k of Object.keys(o)) o[k] += a[k] || 0; return o; };
// the month of `at` in the zone, and its neighbours ('YYYY-MM')
const monthOf = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).format(new Date(ms)).slice(0, 7);
const shiftMonth = (m, d) => { const [y, mo] = m.split('-').map(Number); const t = (y * 12 + mo - 1) + d; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const zero = () => Object.fromEntries(KEYS.map(k => [k, 0]));
const addSec = (a, b) => { for (const k of KEYS) a[k] += b[k] || 0; return a; };

async function monthly(pool, month) {
  const tz = await displayTz(pool);
  const req = () => pool.request();
  const head = (await req().query("SELECT SYSUTCDATETIME() AS n, (SELECT value FROM setting WHERE [key] = 'hourly_days') AS hd, (SELECT value FROM setting WHERE [key] = 'hourly_purged_before_utc') AS gone")).recordset[0];
  const dbNow = new Date(head.n);
  // no month asked: the last whole month in the display zone (the server's clock and zone, not the browser's)
  if (month == null || month === '') month = shiftMonth(monthOf(dbNow.getTime(), tz), -1);
  const m = /^(2\d{3})-(0[1-9]|1[0-2])$/.exec(month || '');
  if (!m) throw new Bad(400, { error: 'bad_month', hint: 'month is YYYY-MM' });
  const y = Number(m[1]); const mo = Number(m[2]);
  const start = new Date(localToUtc(y, mo, 1, 0, 0, tz)); const next = new Date(localToUtc(mo === 12 ? y + 1 : y, mo === 12 ? 1 : mo + 1, 1, 0, 0, tz));
  if (start > dbNow) throw new Bad(400, { error: 'future_month' });
  // the hours that start locally in the month
  const h0 = ceilHour(start); const h1 = ceilHour(next);
  // closed: before the boundary and not the hour being finalized now (its rows are final only signal by signal)
  const bnd = await closedFor(pool);
  const sigs = (await req().query(`SELECT s.id, s.name, s.unit, c.code AS category, c.name AS category_name, tg.name AS target, s.target_id, s.service_group_id, g.name AS service_group
    FROM signal s JOIN signal_category c ON c.id = s.category_id JOIN target tg ON tg.id = s.target_id LEFT JOIN service_group g ON g.id = s.service_group_id
    WHERE NOT ${SYSTEM_SIGNAL}`)).recordset;
  // (a signal of a system several services use counts for each of them, and once in the total)
  const svc = (await req().query(`${LINKS}; SELECT id, name FROM service_group`)).recordsets; withServices(sigs, svc[0]); const svcName = new Map(svc[1].map(g => [g.id, g.name]));
  const sec = new Map(sigs.map(s => [s.id, zero()]));
  const finalTo = bnd ? new Date(Math.min(h1.getTime(), bnd.getTime())) : h0;
  if (finalTo > h0) {
    for (const r of (await req().input('a', sql.DateTime2(0), h0).input('b', sql.DateTime2(0), finalTo).query(`SELECT s.id AS signal_id, x.* FROM signal s CROSS APPLY (
        SELECT SUM(green_s) AS green, SUM(amber_s) AS amber, SUM(red_s) AS red, SUM(unknown_s) AS unknown, SUM(hold_s) AS hold, SUM(disabled_s) AS disabled
        FROM sample_hourly h WHERE h.signal_id = s.id AND h.hour_utc >= @a AND h.hour_utc < @b AND h.is_final = 1) x WHERE x.green IS NOT NULL`)).recordset) {
      if (sec.has(r.signal_id)) addSec(sec.get(r.signal_id), r);
    }
  }
  // hours not closed yet: computed now, up to now, by the rule that closes them
  const liveFrom = new Date(Math.max(finalTo.getTime(), h0.getTime())); const liveTo = new Date(Math.min(h1.getTime(), dbNow.getTime()));
  if (liveTo > liveFrom) {
    for (const [id, hours] of await liveSeconds(pool, liveFrom, liveTo)) if (sec.has(id)) for (const x of hours) addSec(sec.get(id), x.secs);
  }
  // the alerts opened in the month (by their times, as of the report — not by what their status is by the time it is
  // read again), and those opened before it that were still open when it began. Of trouble (Red) only: how long nothing was
  // known is in the hours above, and an alert about that is not a breakdown to be counted, nor its length a time to repair
  const al = new Map((await req().input('a', sql.DateTime2(3), start).input('b', sql.DateTime2(3), next).input('n', sql.DateTime2(3), dbNow).query(`SELECT signal_id,
      SUM(CASE WHEN opened_utc >= @a THEN 1 ELSE 0 END) AS n,
      SUM(CASE WHEN opened_utc >= @a AND resolved_utc <= @n AND resolved_reason = 'recovered' THEN 1 ELSE 0 END) AS rec,
      SUM(CASE WHEN opened_utc >= @a AND resolved_utc <= @n AND resolved_reason = 'recovered' THEN CAST(DATEDIFF_BIG(millisecond, opened_utc, CASE WHEN resolved_utc < opened_utc THEN opened_utc ELSE resolved_utc END) AS float) ELSE 0 END) AS ms,
      SUM(CASE WHEN opened_utc >= @a AND resolved_utc <= @n AND ISNULL(resolved_reason, '') <> 'recovered' THEN 1 ELSE 0 END) AS other,
      SUM(CASE WHEN opened_utc >= @a AND (resolved_utc IS NULL OR resolved_utc > @n) THEN 1 ELSE 0 END) AS [open],
      SUM(CASE WHEN opened_utc < @a THEN 1 ELSE 0 END) AS carried
    FROM alert WHERE severity = 'red' AND ((opened_utc >= @a AND opened_utc < @b AND opened_utc <= @n) OR (opened_utc < @a AND (resolved_utc IS NULL OR resolved_utc > @a))) GROUP BY signal_id`)).recordset.map(r => [r.signal_id, r]));
  const rows = []; const byCat = new Map(); const byGroup = new Map(); const total = { sec: zero(), al: noAlerts() };
  const fold = (map, key, label, s, a) => { if (!map.has(key)) map.set(key, { key, label, sec: zero(), al: noAlerts() }); const o = map.get(key); addSec(o.sec, s); addAl(o.al, a); };
  for (const s of sigs) {
    const sc = sec.get(s.id); const a = al.get(s.id) || {};
    if (!KEYS.some(k => sc[k]) && !a.n && !a.carried) continue;
    rows.push({ signal_id: s.id, name: s.name, category: s.category, target: s.target, service_group: s.service_group, services: s.services.map(id => ({ id, name: svcName.get(id) })), unit: s.unit, ...measures(sc, a) });
    fold(byCat, s.category, s.category_name, sc, a); for (const id of s.services.length ? s.services : [null]) fold(byGroup, id, id == null ? null : svcName.get(id), sc, a);
    addSec(total.sec, sc); addAl(total.al, a);
  }
  const group = map => [...map.values()].map(o => ({ key: o.key, name: o.label, ...measures(o.sec, o.al) }));
  // what is kept of the month: finalized hours older than hourly_days are purged (retention.js) — before that
  // boundary the month may have lost hours; a month that ends before it has lost them all
  // (as retention reads the setting, and by the hours that are the month's: [h0, h1))
  const hd = whole('hourly_days', head.hd);
  // (and never earlier than what a purge has already taken: raising the setting brings nothing back)
  const kept = Math.max(dbNow.getTime() - hd * 86400e3, head.gone ? new Date(head.gone).getTime() || 0 : 0);
  // (judged by today's setting: "gone" only when no hour of the month is left to show — a setting lowered before the
  // daily purge has run leaves them, and they are shown)
  let history = h1.getTime() - HOUR <= kept ? 'gone' : h0.getTime() < kept ? 'partial' : 'complete';
  if (history === 'gone' && KEYS.some(k => total.sec[k])) history = 'partial';
  const cur = monthOf(dbNow.getTime(), tz);
  return {
    month, display_tz: tz, from_utc: start.toISOString(), to_utc: next.toISOString(), as_of_utc: dbNow.toISOString(),
    closed_before_utc: bnd ? bnd.toISOString() : null, provisional: !bnd || bnd < h1 || dbNow < next,
    history, kept_from_utc: new Date(kept).toISOString(), prev: shiftMonth(month, -1), next: month < cur ? shiftMonth(month, 1) : null,
    signals: rows, categories: group(byCat), service_groups: group(byGroup), total: measures(total.sec, total.al),
  };
}

module.exports = { series, states, transitions, alertList, alertOne, alertEvents, NOTE_MAX, jsonText, auditArgs, auditRows, auditList, monthly, Bad, signalChanges };
