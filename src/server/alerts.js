'use strict';
// Alerts: dedup_key = signal + target + metric; open -> ack -> resolved. Red attaches to an active alert,
// ack suppresses re-notification, a red after resolve opens a new alert. Disabling a signal/target or changing its key
// closes its open alerts. Channels are data; 1a sends to the log channel only.
const fs = require('node:fs');
const path = require('node:path');
const { sql } = require('./db');

const dedupKey = s => `${s.id}:${s.target_id}:${s.metric}`;

function createAlerts({ pool, logDir, log = () => {} }) {
  const senders = {
    log: async (ch, n) => {
      const cfg = JSON.parse(ch.config_json || '{}');
      const file = path.join(logDir, path.basename(cfg.file || 'alerts.log'));
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(file, JSON.stringify(n) + '\n');
      return 'ok';
    },
  };

  async function notify(n) {
    const chans = (await pool.request().query('SELECT id, name, kind, config_json FROM channel WHERE enabled = 1')).recordset;
    const results = [];
    for (const ch of chans) {
      const send = senders[ch.kind];
      if (!send) { results.push(`${ch.name}:unsupported_kind`); continue; }
      try { results.push(`${ch.name}:${await send(ch, n)}`); } catch (e) { results.push(`${ch.name}:failed:${e.code || e.name}`); log({ event: 'channel_failed', channel: ch.name, code: e.code || e.name }); }
    }
    return results.join(',').slice(0, 200);
  }

  // Delivery after the database writes are committed: send, then record the channel result (best effort).
  // run: how the record is written (the engine passes its fenced transaction; default: the pool)
  async function deliver(note, run = fn => fn(() => pool.request())) {
    const result = await notify(note.payload);
    const counted = note.payload.kind === 'alert_open' ? ', last_notified_utc = @t, notify_count = notify_count + 1' : '';
    await run(req => req().input('id', sql.BigInt, note.id).input('t', sql.DateTime2(3), new Date()).input('res', sql.NVarChar(200), result)
      .query(`UPDATE alert SET last_channel_result = @res${counted} WHERE id = @id`)).catch(e => log({ event: 'alert_result_save_failed', code: e.code || e.name }));
    return result;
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

  return { onTransition, closeFor, openKeys, deliver, ack, notify, dedupKey };
}

module.exports = { createAlerts, dedupKey };
