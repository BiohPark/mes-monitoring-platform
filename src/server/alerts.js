'use strict';
// Alerts: dedup_key = signal + target + metric; open -> ack -> resolved. Red attaches to an active alert,
// ack suppresses re-notification, a red after resolve opens a new alert. Disabling a signal/target or changing its key
// closes its open alerts. Channels are data; only the log channel can be enabled yet. Notifications are rows of
// notify_outbox written with the alert change (enqueue); outbox.js sends them.
const { sql } = require('./db');
const { createAlertLog } = require('./alertlog');

const dedupKey = s => `${s.id}:${s.target_id}:${s.metric}`;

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

  async function ack(id, by, at = new Date(), req = () => pool.request()) {
    const r = await req().input('id', sql.BigInt, id).input('by', sql.NVarChar(64), by).input('t', sql.DateTime2(3), at)
      .query("UPDATE alert SET status = 'ack', ack_utc = @t, ack_by = @by OUTPUT inserted.id WHERE id = @id AND status = 'open'");
    return r.recordset.length === 1;
  }

  return { onTransition, closeFor, openKeys, enqueue, send, channels, ack, dedupKey };
}

module.exports = { createAlerts, dedupKey };
