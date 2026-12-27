'use strict';
// Alerts: dedup_key = signal + target + metric (+ instance); open -> ack -> resolved (an acknowledgement can end: back to open).
// One active alert per key, of one of two severities: 'red' (the target is in trouble) or 'unknown' (nothing could be found
// out for longer than the signal's rule allows). Red attaches to an active red alert, ack suppresses re-notification, a red
// after resolve opens a new alert. Disabling a signal/target or changing its key closes its open alerts. Channels are data; only the log channel can be enabled yet. Notifications are rows of
// notify_outbox written with the alert change (enqueue); outbox.js sends them.
const { sql } = require('./db');
const { createAlertLog } = require('./alertlog');
const { instanceKey } = require('./services');

// (a signal without an instance keeps the key it had before there were instances: its open alert and its state go on)
const dedupKey = s => `${s.id}:${s.target_id}:${s.metric}${s.instance ? `:${instanceKey(s.instance)}` : ''}`;
// what a state was built on: the key and the version of the signal's meaning (signal_state.eval_key). A state with another
// one is of what the signal was before it was changed
const evalKeyOf = s => `${dedupKey(s)}#v${s.config_version ?? 1}`;
// so what a stored state says is not shown for what the signal is now (the engine starts it over at its next cycle).
// (a state from before keys were stored counts as the signal's own)
const ofBefore = (s, evalKey) => evalKey != null && evalKey !== evalKeyOf(s);

// How an alert ends when its signal becomes `to`; null: it goes on. The one table of it.
//   red:      Green ends it. Amber, Red and Gray do not: the trouble is not known to be over.
//   unknown:  anything that can be seen ends it. Red is another matter, with an alert of its own.
const endedBy = (severity, to) => (severity === 'unknown' ? { green: 'observed_again', amber: 'observed_again', red: 'turned_red' }[to] || null : to === 'green' ? 'recovered' : null);

// What was known when an alert opened (alert.opened_json). f: { value, quality, reason_code, since_utc (since when the
// signal is in this state), last_value, last_ok_utc (the last answer and its time) }. value is what was measured then: an
// unknown has none, whatever was read last. previous: the alert this one follows (unknown that turned Red, a hold that ended).
function openedOf(signal, f, previous = null) {
  const p = signal.policy;
  return {
    signal: signal.name, target: signal.target_name ?? null, metric: signal.metric, instance: signal.instance || '', services: signal.belongs || [], unit: signal.unit ?? null,
    value: f.value ?? null, quality: f.quality ?? null, reason_code: f.reason_code ?? null, since_utc: f.since_utc ?? f.at_utc, last_value: f.last_value ?? null, last_ok_utc: f.last_ok_utc ?? null,
    rule: p ? { direction: p.direction, amber_on: p.amber_on, red_on: p.red_on, inclusive: !!p.inclusive, gray_escalate_s: p.gray_escalate_s } : null,
    previous: previous == null ? null : String(previous),
  };
}
const factsIn = json => { try { const v = JSON.parse(json || 'null'); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
// (an alert from before its facts were kept: what the signal is called now)
const nowOf = signal => ({ signal: signal.name, target: signal.target_name ?? null, metric: signal.metric, instance: signal.instance || '', services: signal.belongs || [], unit: signal.unit ?? null });
// The one wording of "an alert has opened". a: the alert's row; opened: its facts (null: from before they were kept — the
// signal's names of now then). late: told after the fact (results kept while the database was away).
function openPayload(a, opened, signal, late = false) {
  const o = opened || nowOf(signal);
  return { kind: 'alert_open', at_utc: a.opened_utc, alert_id: String(a.id), dedup_key: a.dedup_key, severity: a.severity, signal: o.signal, target: o.target, metric: o.metric, instance: o.instance || '', services: o.services || [],
    state: a.severity === 'unknown' ? 'gray' : 'red', value: o.value ?? null, unit: o.unit ?? null, quality: o.quality ?? null, reason_code: a.reason_code ?? null, since_utc: o.since_utc ?? a.opened_utc,
    last_value: o.last_value ?? null, last_ok_utc: o.last_ok_utc ?? null, rule: o.rule ?? null, ...(late ? { late: true } : {}) };
}

function createAlerts({ pool, logDir, log = () => {} }) {
  const appendLog = createAlertLog({ logDir, log });
  // channel senders: resolve when the channel has the notification, throw otherwise
  const senders = {
    log: (ch, n) => { let cfg = {}; try { cfg = JSON.parse(ch.config_json || '{}'); } catch { /* defaults */ } return appendLog(cfg, JSON.stringify(n)); },
  };
  async function send(ch, payload) {
    const fn = senders[ch.kind];
    if (!fn) throw Object.assign(new Error('unsupported channel kind'), { code: 'ECHANNELKIND' });
    await fn(ch, payload);
  }
  const channels = async () => (await pool.request().query('SELECT id, name, kind, config_json FROM channel WHERE enabled = 1 ORDER BY id')).recordset;

  // The notifications of a transaction, written with it (S-34): the alert change and its outbox row are committed
  // together or not at all. Called by the engine before its commit with what is left of `notes`.
  // An alert opens once and is resolved once: one row of each kind, whoever tries to queue it again. (A retried
  // transaction whose first commit did happen does not: it finds the alert as that commit left it.)
  async function enqueue(req, notes, at = new Date()) {
    for (const n of notes) {
      await req().input('a', sql.BigInt, n.id).input('k', sql.NVarChar(16), n.payload.kind).input('p', sql.NVarChar(sql.MAX), JSON.stringify(n.payload)).input('t', sql.DateTime2(3), at)
        .query('INSERT notify_outbox (alert_id, kind, payload_json, created_utc) SELECT @a, @k, @p, @t WHERE NOT EXISTS (SELECT 1 FROM notify_outbox WHERE alert_id = @a AND kind = @k)');
    }
  }

  // All writes go through req() (the caller's transaction); notifications are pushed to notes and delivered after commit.
  // signal: { id, target_id, metric, instance, name, target_name, unit, belongs: [{ id, name }], policy }; tr: transition row, with
  // last_value and last_ok_utc when the caller knows them. tr.deferred: of a result that was kept while the database was
  // away — an alert it opens is not told yet (notify_held), one it closes is told as something late.
  const COLS = 'id, dedup_key, status, severity, notify_held, first_ack_utc, reason_code, opened_utc, opened_json';
  const activeOf = async (req, signal) => (await req().input('k', sql.NVarChar(200), dedupKey(signal)).query(`SELECT ${COLS} FROM alert WHERE dedup_key = @k AND status <> 'resolved'`)).recordset[0] || null;
  async function onTransition(req, signal, tr, notes, { previous = null } = {}) {
    const active = await activeOf(req, signal);
    const why = active && endedBy(active.severity, tr.to_state);
    if (why) await resolve(req, active, signal, why, tr.at_utc, notes, tr);
    if (tr.to_state !== 'red') return why ? { action: 'resolved', id: active.id } : { action: 'none' };
    if (active && !why) {   // same key already open or acknowledged: attach, no new notification
      await req().input('id', sql.BigInt, active.id).query('UPDATE alert SET repeat_count = repeat_count + 1 WHERE id = @id');
      return { action: 'attached', id: active.id, status: active.status };
    }
    return { action: 'opened', id: await open(req, signal, 'red', tr, notes, { held: !!tr.deferred, previous: why ? active.id : previous }) };
  }

  // held: nobody is told now (announce does, or nobody ever)
  async function open(req, signal, severity, f, notes, { held = false, previous = null } = {}) {
    const opened = openedOf(signal, f, previous);
    const a = (await req().input('k', sql.NVarChar(200), dedupKey(signal)).input('s', sql.Int, signal.id).input('r', sql.NVarChar(64), f.reason_code ?? null).input('t', sql.DateTime2(3), f.at_utc)
      .input('v', sql.NVarChar(8), severity).input('o', sql.NVarChar(sql.MAX), JSON.stringify(opened)).input('h', sql.Bit, held)
      .query("INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc, severity, opened_json, notify_held) OUTPUT inserted.id, inserted.dedup_key, inserted.severity, inserted.reason_code, inserted.opened_utc VALUES (@k, @s, 'open', @r, @t, @v, @o, @h)")).recordset[0];
    if (!held) notes.push({ id: a.id, payload: openPayload(a, opened, signal) });
    return a.id;
  }
  // unknown for too long: an alert of its own. The caller has seen, in this transaction, that the signal has no active one.
  const openUnknown = (req, signal, st, at, notes) => open(req, signal, 'unknown',
    { at_utc: at, value: null, quality: st.last_quality, reason_code: st.last_reason_code, since_utc: st.since_utc, last_value: st.last_value, last_ok_utc: st.last_ok_utc }, notes);
  // what was kept back is told now, if it is still open and nobody has seen it
  async function announce(req, signal, id, notes) {
    const a = (await req().input('id', sql.BigInt, id).query("UPDATE alert SET notify_held = 0 OUTPUT inserted.id, inserted.dedup_key, inserted.severity, inserted.reason_code, inserted.opened_utc, inserted.opened_json WHERE id = @id AND status = 'open' AND notify_held = 1 AND first_ack_utc IS NULL")).recordset[0];
    if (a) notes.push({ id: a.id, payload: openPayload(a, factsIn(a.opened_json), signal, true) });
    return !!a;
  }

  // a: the alert's row. tr: the change that ended it, when it was one. Nothing is said of an alert nobody was told about.
  async function resolve(req, a, signal, reason, at, notes, tr = null) {
    await req().input('id', sql.BigInt, a.id).input('t', sql.DateTime2(3), at).input('why', sql.NVarChar(32), reason)
      .query("UPDATE alert SET status = 'resolved', resolved_utc = @t, resolved_reason = @why WHERE id = @id AND status <> 'resolved'");
    if (!notes || a.notify_held) return;
    const o = factsIn(a.opened_json) || nowOf(signal);   // by the names it was opened under: a receiver can put the two together
    notes.push({ id: a.id, payload: { kind: 'alert_resolved', at_utc: at, alert_id: String(a.id), dedup_key: a.dedup_key, severity: a.severity, signal: o.signal, target: o.target, metric: o.metric, instance: o.instance || '', services: o.services || [],
      opened_utc: a.opened_utc, resolved_reason: reason, ...(tr ? { state: tr.to_state, value: tr.value ?? null, unit: o.unit ?? null, reason_code: tr.reason_code ?? null } : {}), ...(tr && tr.deferred ? { late: true } : {}) } });
  }

  // Under a hold, and at its end: what the signal has become ends its alert as it would otherwise, silently — and an
  // unknown that turned Red has only been observed again: the alert for the Red opens when the hold ends, if it is Red then.
  async function closeQuietly(req, signal, to, at) {
    const a = await activeOf(req, signal); const why = a && endedBy(a.severity, to);
    if (why) await resolve(req, a, signal, why === 'turned_red' ? 'observed_again' : why, at, null);
  }

  // Close a signal's unresolved alerts that no longer apply: the signal or its target was disabled (every key),
  // or its target/metric changed (keys other than the current one). notes null: silently (the signal is held, S-30).
  // reason 'hold_ended' closes the current key's alert too. only: of one severity. -> the ids of what was closed
  async function closeFor(req, signal, reason, at, notes, { only = null } = {}) {
    const keep = reason === 'key_changed' ? dedupKey(signal) : null;
    const rows = (await req().input('s', sql.Int, signal.id).query(`SELECT ${COLS} FROM alert WHERE signal_id = @s AND status <> 'resolved' ORDER BY id`)).recordset.filter(a => a.dedup_key !== keep && (!only || a.severity === only));
    for (const a of rows) await resolve(req, a, signal, reason, at, notes);
    return rows.map(a => a.id);
  }

  // signal_id -> [dedup_key] of unresolved alerts (one cheap read per cycle)
  async function openKeys() {
    const m = new Map();
    for (const r of (await pool.request().query("SELECT signal_id, dedup_key FROM alert WHERE status <> 'resolved'")).recordset) {
      if (!m.has(r.signal_id)) m.set(r.signal_id, []);
      m.get(r.signal_id).push(r.dedup_key);
    }
    return m;
  }

  // --- what a shift does with an alert (B5c). Each is one statement whose WHERE is the rule, run in the caller's
  // transaction (req) together with its audit row; times are the database's clock, as the expiry below reads them.
  // -> the row's values after (and before) the change, or null when the rule did not hold.
  const one = r => r.recordset[0] || null;
  // open -> ack. hours: when the acknowledgement ends (0: it does not). notes: 1 when a note comes with it. Somebody has
  // seen it (first_ack_utc): its opening is not told any more, also when the acknowledgement ends or is taken back.
  const ack = (id, by, { hours = 0, notes = 0 } = {}, req = () => pool.request()) => req().input('id', sql.BigInt, id).input('by', sql.NVarChar(64), by).input('h', sql.Int, hours).input('n', sql.Int, notes)
    .query(`UPDATE alert SET status = 'ack', ack_utc = SYSUTCDATETIME(), ack_by = @by, ack_expires_utc = CASE WHEN @h > 0 THEN DATEADD(hour, @h, SYSUTCDATETIME()) END, note_count = note_count + @n, first_ack_utc = COALESCE(first_ack_utc, SYSUTCDATETIME())
      OUTPUT inserted.id, inserted.ack_expires_utc WHERE id = @id AND status = 'open'`).then(one);
  // ack -> open, by a person: the acknowledgement that person saw (ackUtc) — not one made after it
  const unack = (id, ackUtc, req = () => pool.request()) => req().input('id', sql.BigInt, id).input('u', sql.DateTime2(3), ackUtc)
    .query(`UPDATE alert SET status = 'open', ack_utc = NULL, ack_by = NULL, ack_expires_utc = NULL OUTPUT inserted.id, deleted.ack_by, deleted.ack_expires_utc WHERE id = @id AND status = 'ack' AND ack_utc = @u`).then(one);
  // an alert that is not closed, taken by `login`: when nobody has it or `login` has it already; or, when the caller
  // names who has it (`from`: an administrator who saw that name), only while it is exactly that one
  const take = (id, login, from, req = () => pool.request()) => req().input('id', sql.BigInt, id).input('l', sql.NVarChar(64), login).input('f', sql.NVarChar(64), from || null)
    .query(`UPDATE alert SET assignee = @l OUTPUT inserted.id, deleted.assignee AS was WHERE id = @id AND status <> 'resolved' AND ((@f IS NULL AND (assignee IS NULL OR assignee = @l)) OR assignee = @f)`).then(one);
  // given back: by the one who has it, or for the one named (`from`, as above)
  const release = (id, login, from, req = () => pool.request()) => req().input('id', sql.BigInt, id).input('l', sql.NVarChar(64), login).input('f', sql.NVarChar(64), from || null)
    .query(`UPDATE alert SET assignee = NULL OUTPUT inserted.id, deleted.assignee AS was WHERE id = @id AND status <> 'resolved' AND assignee IS NOT NULL AND ((@f IS NULL AND assignee = @l) OR assignee = @f)`).then(one);
  // a note (the text is the audit row's): any alert, also a closed one
  const note = (id, req = () => pool.request()) => req().input('id', sql.BigInt, id).query('UPDATE alert SET note_count = note_count + 1 OUTPUT inserted.id WHERE id = @id').then(one);
  // the alert's row, locked for the caller's transaction: what an action is decided on does not change under it
  const facts = (id, req = () => pool.request()) => req().input('id', sql.BigInt, id).query('SELECT id, status, assignee, ack_by, ack_utc, ack_expires_utc, resolved_reason FROM alert WITH (UPDLOCK, ROWLOCK) WHERE id = @id').then(one);
  // Acknowledgements whose end has come: back to open (unacknowledged again on every screen), each with its row in
  // the trail. The engine calls this once a cycle in its own (fenced) transaction. -> how many
  // Not for an alert whose signal is held or switched off (as configured now, or as the engine last saw it): nothing
  // is asked of anybody then — it ends at the first cycle after. skip: signals still working through kept results (an
  // alert of theirs may be about to close).
  async function expireAcks(req, skip = []) {
    const ids = skip.filter(Number.isInteger);
    const rows = (await req().query(`UPDATE a SET status = 'open', ack_utc = NULL, ack_by = NULL, ack_expires_utc = NULL
      OUTPUT inserted.id, deleted.ack_by, deleted.ack_utc, deleted.ack_expires_utc
      FROM alert a JOIN signal s ON s.id = a.signal_id JOIN target t ON t.id = s.target_id LEFT JOIN source src ON src.id = s.source_id
      WHERE a.status = 'ack' AND a.ack_expires_utc IS NOT NULL AND a.ack_expires_utc <= SYSUTCDATETIME()
        AND s.enabled = 1 AND s.hold_reason IS NULL AND t.enabled = 1 AND (s.source_id IS NULL OR src.enabled = 1)
        AND NOT EXISTS (SELECT 1 FROM signal_state st WHERE st.signal_id = a.signal_id AND st.hold_kind IS NOT NULL)
        ${ids.length ? `AND a.signal_id NOT IN (${ids.join(', ')})` : ''}`)).recordset;
    for (const r of rows) {
      await req().input('id', sql.NVarChar(64), String(r.id)).input('b', sql.NVarChar(sql.MAX), JSON.stringify({ status: 'ack', ack_by: r.ack_by, ack_utc: r.ack_utc, expires_utc: r.ack_expires_utc }))
        .query(`INSERT audit_log (actor, action, entity, entity_id, before_json, after_json) VALUES ('system', 'ack_expired', 'alert', @id, @b, '{"status":"open"}')`);
    }
    return rows.length;
  }

  return { onTransition, openUnknown, announce, activeOf, closeQuietly, closeFor, openKeys, enqueue, send, channels, ack, unack, take, release, note, facts, expireAcks, dedupKey };
}

module.exports = { createAlerts, dedupKey, evalKeyOf, ofBefore, endedBy, factsIn };
