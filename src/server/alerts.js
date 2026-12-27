'use strict';
// Alerts: dedup_key = signal + target + metric (+ instance); open -> ack -> resolved (an acknowledgement can end: back to open). Red attaches to an active alert,
// ack suppresses re-notification, a red after resolve opens a new alert. Disabling a signal/target or changing its key
// closes its open alerts. Channels are data; only the log channel can be enabled yet. Notifications are rows of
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
  // An alert opens once and is resolved once: one row of each kind, whoever tries to queue it again (a retried
  // transaction whose first commit did happen, a held-back open pushed twice).
  async function enqueue(req, notes, at = new Date()) {
    for (const n of notes) {
      await req().input('a', sql.BigInt, n.id).input('k', sql.NVarChar(16), n.payload.kind).input('p', sql.NVarChar(sql.MAX), JSON.stringify(n.payload)).input('t', sql.DateTime2(3), at)
        .query('INSERT notify_outbox (alert_id, kind, payload_json, created_utc) SELECT @a, @k, @p, @t WHERE NOT EXISTS (SELECT 1 FROM notify_outbox WHERE alert_id = @a AND kind = @k)');
    }
  }

  // All writes go through req() (the caller's transaction); notifications are pushed to notes and delivered after commit.
  // signal: { id, target_id, metric, name, target_name }; tr: transition row.
  async function onTransition(req, signal, tr, notes) {
    const key = dedupKey(signal);
    const active = (await req().input('k', sql.NVarChar(200), key)
      .query("SELECT id, status FROM alert WHERE dedup_key = @k AND status <> 'resolved'")).recordset[0];
    if (tr.to_state === 'red') {
      if (active) {   // same key already open or acknowledged: attach, no new notification
        await req().input('id', sql.BigInt, active.id).query('UPDATE alert SET repeat_count = repeat_count + 1 WHERE id = @id');
        return { action: 'attached', id: active.id, status: active.status };
      }
      const ins = await req().input('k', sql.NVarChar(200), key).input('s', sql.Int, signal.id).input('r', sql.NVarChar(64), tr.reason_code).input('t', sql.DateTime2(3), tr.at_utc)
        .query("INSERT alert (dedup_key, signal_id, status, reason_code, opened_utc) OUTPUT inserted.id VALUES (@k, @s, 'open', @r, @t)");
      const id = ins.recordset[0].id;
      notes.push({ id, payload: { kind: 'alert_open', at_utc: tr.at_utc, alert_id: String(id), dedup_key: key, signal: signal.name, target: signal.target_name, metric: signal.metric, state: 'red', value: tr.value, quality: tr.quality, reason_code: tr.reason_code } });
      return { action: 'opened', id };
    }
    if (tr.to_state === 'green' && active) {
      await resolve(req, active.id, key, signal, 'recovered', tr.at_utc, notes);
      return { action: 'resolved', id: active.id };
    }
    return { action: 'none' };
  }

  async function resolve(req, id, key, signal, reason, at, notes) {
    await req().input('id', sql.BigInt, id).input('t', sql.DateTime2(3), at).input('why', sql.NVarChar(32), reason)
      .query("UPDATE alert SET status = 'resolved', resolved_utc = @t, resolved_reason = @why WHERE id = @id AND status <> 'resolved'");
    if (notes) notes.push({ id, payload: { kind: 'alert_resolved', at_utc: at, alert_id: String(id), dedup_key: key, signal: signal.name, target: signal.target_name, metric: signal.metric, resolved_reason: reason } });
  }

  // Close a signal's unresolved alerts that no longer apply: the signal or its target was disabled (every key),
  // or its target/metric changed (keys other than the current one). notes null: silently (the signal is held, S-30).
  // reason 'recovered' / 'hold_ended' close the current key's alert too.
  async function closeFor(req, signal, reason, at, notes) {
    const keep = reason === 'key_changed' ? dedupKey(signal) : null;
    const open = (await req().input('s', sql.Int, signal.id).query("SELECT id, dedup_key FROM alert WHERE signal_id = @s AND status <> 'resolved'")).recordset;
    let n = 0;
    for (const a of open) if (a.dedup_key !== keep) { await resolve(req, a.id, a.dedup_key, signal, reason, at, notes); n++; }
    return n;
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
  // open -> ack. hours: when the acknowledgement ends (0: it does not). notes: 1 when a note comes with it.
  const ack = (id, by, { hours = 0, notes = 0 } = {}, req = () => pool.request()) => req().input('id', sql.BigInt, id).input('by', sql.NVarChar(64), by).input('h', sql.Int, hours).input('n', sql.Int, notes)
    .query(`UPDATE alert SET status = 'ack', ack_utc = SYSUTCDATETIME(), ack_by = @by, ack_expires_utc = CASE WHEN @h > 0 THEN DATEADD(hour, @h, SYSUTCDATETIME()) END, note_count = note_count + @n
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

  return { onTransition, closeFor, openKeys, enqueue, send, channels, ack, unack, take, release, note, facts, expireAcks, dedupKey };
}

module.exports = { createAlerts, dedupKey, evalKeyOf, ofBefore };
