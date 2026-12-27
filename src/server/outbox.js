'use strict';
// Notification outbox (S-34). Rows are written by the transaction that opens or closes an alert (alerts.enqueue, called
// by the engine before its commit); this module sends them.
//   - one pass at a time; a call while one runs asks for one more pass afterwards (C12)
//   - due rows in id order; a row is never sent while an earlier row of the same alert is still waiting, so a
//     "resolved" cannot overtake its "open"
//   - a row that no longer means anything is not sent ('skipped'): an open whose alert has ended, or that somebody has
//     acknowledged once (also when the acknowledgement is over); a resolved whose open never went out
//   - an open whose signal is held, or switched off, is not due: it waits, without being in the way of others. The hold's end
//     usually closes the alert, and the row with it; one that is still open then (Red before the hold, unknown now) is
//     news that nobody has had. The hold counts from the moment it is saved, not from the engine's next cycle. A resolved
//     is sent under a hold too: it closes an open that was announced
//   - so does an open of a signal the engine has not caught up with: its meaning was changed since (the next cycle closes
//     the alert), or results of it are still waiting that an outage of the database left (they may close it)
//   - before a row is sent, the attempt is written down (tried_utc, through the fenced transaction: an engine that has
//     been replaced stops here, right before the send); the record of the outcome clears it. A row found with an
//     attempt whose outcome was never recorded (the database dropped, the process died) may have gone out: when its
//     alert is over meanwhile, the open counts as sent, so that its resolved follows it (also when that is found only
//     between two channels, or after a further attempt that failed)
//   - what a person did while an earlier row was being sent (an acknowledgement, a hold) counts: whether an open still
//     means anything is asked again in the transaction that writes the attempt down, and before every further channel
//   - a stop between two channels leaves the rest due at once ('interrupted'), not after a back-off
//   - each enabled channel gets it at least once: channels that have it are remembered per row, a failed one is tried
//     again with back-off (30 s doubling to 10 min), as many times as fill 24 hours; then the row is 'failed' and the log
//     says so. Counted in attempts: the time of a hold, or of a stop, in which nothing is tried is no time of trying
//   - the record (row state, the alert's notify_count once) goes through the engine's fenced transaction: an engine that
//     has been replaced records nothing. A send whose record is lost is sent again with the same notification_id.
const { sql } = require('./db');

const BATCH = 200;
const backoffMs = attempts => Math.min(30e3 * 2 ** Math.min(attempts, 10), 600e3);
const GIVE_UP_AFTER = (() => { let n = 0; for (let ms = 0; ms < 24 * 3600e3; n++) ms += backoffMs(n); return n; })();   // attempts whose waits make a day
// (a row o of the queue, in SQL) it waits for the end of a hold, and is not late by that: diagnostics.js counts it apart
const WAITS_FOR_HOLD = `(o.kind = 'alert_open' AND EXISTS (SELECT 1 FROM alert a JOIN signal_state st ON st.signal_id = a.signal_id WHERE a.id = o.alert_id AND a.status = 'open' AND a.first_ack_utc IS NULL AND st.hold_kind IS NOT NULL))`;
const HELD_MS = 30e3;   // something was saved that the engine has not applied yet, or it is still catching up: asked again after this

// send(channel, payload) -> resolves when the channel has it (throws otherwise); channels() -> enabled channel rows;
// inTx(fn) -> the engine's transaction; usable() -> false while the engine may not write (replaced, stopping);
// quiet(req, signalId, dedupKey) -> true: not now — the signal is held or switched off as it is saved now, or the engine has not
// caught up with it (asked inside inTx)
function createOutbox({ pool, send, channels, inTx, log = () => {}, now = () => new Date(), usable = () => true, quiet = async () => false }) {
  let running = null; let again = false;

  // may this row go out? 'over': never — an open says nothing any more once somebody has acknowledged the alert or it has
  // ended. 'later': not while the signal is held, or not yet judged by what is known
  async function wanted(req, row) {
    if (row.kind !== 'alert_open') return 'yes';
    const b = (await req().input('id', sql.BigInt, row.alert_id).query('SELECT a.status, a.first_ack_utc, a.signal_id, a.dedup_key, st.hold_kind FROM alert a LEFT JOIN signal_state st ON st.signal_id = a.signal_id WHERE a.id = @id')).recordset[0];
    if (!b || b.status !== 'open' || b.first_ack_utc) return 'over';
    return b.hold_kind || await quiet(req, b.signal_id, b.dedup_key) ? 'later' : 'yes';
  }

  async function one(row, chans) {
    const at = now();
    // the alert as it is now (an earlier row of this pass may just have changed it)
    const a = (await pool.request().input('id', sql.BigInt, row.alert_id).query(`SELECT a.status, a.severity, a.first_ack_utc, a.notify_count, st.hold_kind FROM alert a LEFT JOIN signal_state st ON st.signal_id = a.signal_id WHERE a.id = @id`)).recordset[0];
    const done = (state, result, extra = {}) => record(row, { state, result, at, ...extra });
    if (!a) return done('skipped', 'obsolete');
    const unknown = row.tried_utc != null;   // an attempt whose outcome was not recorded
    if (row.kind === 'alert_open') {
      const some = !!String(row.sent_channels || '');   // a channel has it: it was sent, though not to all of them
      if (a.status !== 'open' || a.first_ack_utc) return unknown ? done('sent', 'unconfirmed', { first: !some }) : done(some ? 'sent' : 'skipped', 'obsolete');
      if (a.hold_kind) return 'pending';   // held since the rows were read: not due
    }
    else if (a.notify_count === 0) return done('skipped', 'obsolete');   // a resolved whose open reached no channel says nothing to anyone
    if (!chans.length) return done('skipped', 'no_channel');
    if (row.attempts >= GIVE_UP_AFTER) { log({ event: 'notify_gave_up', alert_id: String(row.alert_id), kind: row.kind, attempts: row.attempts }); return done('failed', (row.last_result || 'gave_up').slice(0, 200)); }
    const had = new Set(String(row.sent_channels || '').split(',').filter(Boolean));
    let payload;
    try { payload = { severity: a.severity, ...JSON.parse(row.payload_json), notification_id: String(row.id) }; } catch { return done('failed', 'bad_payload'); }
    const results = [];
    if (chans.every(ch => had.has(String(ch.id)))) return done('sent', 'ok');   // (channels switched off since: nothing left to send)
    const mine = await inTx(async req => {
      const w = await wanted(req, row);
      if (w === 'later') await req().input('id', sql.BigInt, row.id).input('nx', sql.DateTime2(3), new Date(at.getTime() + HELD_MS)).query("UPDATE notify_outbox SET next_try_utc = @nx WHERE id = @id AND state = 'pending'");
      if (w !== 'yes') return false;
      return (await req().input('id', sql.BigInt, row.id).input('at', sql.DateTime2(3), at).input('was', sql.Int, row.attempts)
      .query("UPDATE notify_outbox SET tried_utc = @at WHERE id = @id AND state = 'pending' AND attempts = @was")).rowsAffected[0] === 1;
    });
    if (!mine) return 'pending';   // changed by someone else meanwhile: read again at the next pass
    let cut = false; let over = false; let held = false; let failed = false; let asked = true;   // asked: just now, by the transaction above
    for (const ch of chans) {
      if (had.has(String(ch.id))) continue;
      if (!usable()) { cut = true; break; }   // a stop has begun (or the store went away)
      // asked again before every further channel (each may take its whole timeout): taken meanwhile, or another engine has
      // the database — inTx refuses then, and that engine sends the rest
      if (!asked) try { const w = await inTx(req => wanted(req, row)); over = w === 'over'; held = w === 'later'; if (over || held) break; } catch { cut = true; break; }   // (replaced: writing down how far it came is refused as well)
      asked = false;
      if (!usable()) { cut = true; break; }   // (the stop began while that was asked)
      try { await send(ch, payload); had.add(String(ch.id)); results.push(`${ch.name}:ok`); } catch (e) {
        failed = true; results.push(`${ch.name}:failed:${e.code || e.name}`);
        log({ event: 'channel_failed', channel: ch.name, code: e.code || e.name });
      }
    }
    const all = chans.every(ch => had.has(String(ch.id)));
    if (cut) results.push('interrupted');
    if (held) results.push('held');
    if (over) results.push(unknown ? 'unconfirmed' : 'obsolete');
    const result = results.join(',').slice(0, 200) || 'ok';
    const sent = [...had].join(',');
    const first = !String(row.sent_channels || '') && (had.size > 0 || (over && unknown));   // it has gone out now, to at least one channel (or may have, before)
    const after = now();   // the retry is counted from the end of the attempt (a slow failure must not eat its own back-off)
    if (all || over) return record(row, { state: had.size || (over && unknown) ? 'sent' : 'skipped', result, at: after, sent, first });
    return record(row, { state: 'pending', result, at: after, sent, first, next: failed || !(cut || held) ? new Date(after.getTime() + backoffMs(row.attempts)) : held ? new Date(after.getTime() + HELD_MS) : after, tried: results.length > (cut || held ? 1 : 0), unknown });
  }

  // one transaction: the row and the alert. An open counts on the alert once, when it first reaches a channel (`first`);
  // only the update that finds the row still pending writes anything, so a retried record after a lost answer does not
  // count twice. The alert always gets the outcome (last_channel_result): an open that ended unsent is not queued again.
  async function record(row, { state, result, at, sent = null, next = null, first = false, tried = true, unknown = false }) {
    await inTx(async req => {
      const r = await req().input('id', sql.BigInt, row.id).input('st', sql.NVarChar(8), state).input('res', sql.NVarChar(200), result).input('sc', sql.NVarChar(sql.MAX), sent)
        .input('nx', sql.DateTime2(3), next).input('at', sql.DateTime2(3), at).input('was', sql.Int, row.attempts).input('tr', sql.Bit, tried).input('un', sql.Bit, unknown)
        .query(`UPDATE notify_outbox SET state = @st, last_result = @res, sent_channels = COALESCE(@sc, sent_channels), next_try_utc = @nx, tried_utc = CASE WHEN @un = 1 THEN tried_utc END,
            attempts = attempts + CASE WHEN @tr = 1 AND @st IN ('pending', 'sent') THEN 1 ELSE 0 END, done_utc = CASE WHEN @st = 'pending' THEN NULL ELSE @at END
          WHERE id = @id AND state = 'pending' AND attempts = @was`);
      if (r.rowsAffected[0] !== 1) return;
      const counted = first && row.kind === 'alert_open' ? ', last_notified_utc = @at, notify_count = notify_count + 1' : '';
      await req().input('id', sql.BigInt, row.alert_id).input('at', sql.DateTime2(3), at).input('res', sql.NVarChar(200), `${state === 'pending' ? '' : state + ':'}${result}`.slice(0, 200))
        .query(`UPDATE alert SET last_channel_result = @res${counted} WHERE id = @id`);
    });
    return state;
  }

  // rows that are due, oldest first; of each alert only its earliest pending row (a later one waits for it, due or not),
  // filtered in the query so that rows waiting for their retry, or for the end of a hold, never keep newer notifications
  // from being read
  async function pass() {
    const rows = (await pool.request().input('now', sql.DateTime2(3), now()).query(`SELECT TOP (${BATCH}) o.id, o.alert_id, o.kind, o.payload_json, o.attempts, o.next_try_utc, o.sent_channels, o.last_result, o.tried_utc
      FROM notify_outbox o WHERE o.state = 'pending' AND (o.next_try_utc IS NULL OR o.next_try_utc <= @now OR o.next_try_utc > DATEADD(minute, 11, @now))   -- (no back-off is that long: the clock was set back)
        AND NOT EXISTS (SELECT 1 FROM notify_outbox p WHERE p.alert_id = o.alert_id AND p.state = 'pending' AND p.id < o.id)
        AND NOT ${WAITS_FOR_HOLD} ORDER BY o.id`)).recordset;
    if (!rows.length) return 0;
    const chans = await channels();
    let moved = 0;
    for (const row of rows) {
      if (!usable()) return 0;
      if (await one(row, chans) !== 'pending') moved++;
    }
    // something left the queue: rows behind it (the resolved of an open just sent) may be due now. A full batch that
    // only moved its retry times on: more may be waiting behind it
    return moved || (rows.length === BATCH ? 1 : 0);
  }

  // -> resolves when the queue has been worked through once (and once more for every call made meanwhile). Never throws.
  function drain() {
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        do {
          again = false;
          try { for (let n = 0; n < 100 && usable() && await pass(); n++) { /* next batch */ } } catch (e) { if (e.code !== 'ESUPERSEDED') log({ event: 'outbox_drain_failed', code: e.code || e.name }); }
        } while (again && usable());
      } finally { running = null; }   // cleared before the promise settles: a call made right after starts its own pass
    })();
    return running;
  }

  return { drain, idle: () => running || Promise.resolve(), backoffMs };
}

module.exports = { createOutbox, backoffMs, GIVE_UP_AFTER, WAITS_FOR_HOLD };
