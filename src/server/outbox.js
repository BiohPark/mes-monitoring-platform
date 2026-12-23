'use strict';
// Notification outbox (S-34). Rows are written by the transaction that opens or closes an alert (alerts.enqueue, called
// by the engine before its commit); this module sends them.
//   - one pass at a time; a call while one runs asks for one more pass afterwards (C12)
//   - due rows in id order; a row is never sent while an earlier row of the same alert is still waiting, so a
//     "resolved" cannot overtake its "open"
//   - a row that no longer means anything is not sent ('skipped'): an open whose alert is no longer open (acknowledged,
//     resolved) or whose signal is held now; a resolved whose open never went out. A resolved is sent under a hold too:
//     it closes an open that was announced
//   - before a row is sent, the attempt is written down (tried_utc, through the fenced transaction: an engine that has
//     been replaced stops here, right before the send); the record of the outcome clears it. A row found with an
//     attempt whose outcome was never recorded (the database dropped, the process died) may have gone out: when its
//     alert is over meanwhile, the open counts as sent, so that its resolved follows it (also when that is found only
//     between two channels, or after a further attempt that failed)
//   - what a person did while an earlier row was being sent (an acknowledgement, a hold) counts: whether an open still
//     means anything is asked again in the transaction that writes the attempt down
//   - a stop between two channels leaves the rest due at once ('interrupted'), not after a back-off
//   - each enabled channel gets it at least once: channels that have it are remembered per row, a failed one is tried
//     again with back-off (30 s doubling to 10 min) for 24 hours, then the row is 'failed' and the log says so
//   - the record (row state, the alert's notify_count once) goes through the engine's fenced transaction: an engine that
//     has been replaced records nothing. A send whose record is lost is sent again with the same notification_id.
const { sql } = require('./db');

const BATCH = 200;
const GIVE_UP_MS = 24 * 3600e3;
const backoffMs = attempts => Math.min(30e3 * 2 ** Math.min(attempts, 10), 600e3);

// send(channel, payload) -> resolves when the channel has it (throws otherwise); channels() -> enabled channel rows;
// inTx(fn) -> the engine's transaction; usable() -> false while the engine may not write (replaced, stopping)
function createOutbox({ pool, send, channels, inTx, log = () => {}, now = () => new Date(), usable = () => true }) {
  let running = null; let again = false;

  // may this row still go out? An open says nothing any more once somebody has acknowledged the alert, it has ended or is held.
  async function wanted(req, row) {
    if (row.kind !== 'alert_open') return true;
    const b = (await req().input('id', sql.BigInt, row.alert_id).query('SELECT a.status, a.notify_count, st.hold_kind FROM alert a LEFT JOIN signal_state st ON st.signal_id = a.signal_id WHERE a.id = @id')).recordset[0];
    return !!b && b.status === 'open' && !b.hold_kind;
  }

  async function one(row, chans) {
    const at = now();
    // the alert as it is now (an earlier row of this pass may just have changed it)
    const a = (await pool.request().input('id', sql.BigInt, row.alert_id).query(`SELECT a.status, a.notify_count, st.hold_kind FROM alert a LEFT JOIN signal_state st ON st.signal_id = a.signal_id WHERE a.id = @id`)).recordset[0];
    const done = (state, result, extra = {}) => record(row, { state, result, at, ...extra });
    if (!a) return done('skipped', 'obsolete');
    const unknown = row.tried_utc != null;   // an attempt whose outcome was not recorded
    if (row.kind === 'alert_open') {
      if (a.status !== 'open' || a.hold_kind) return unknown ? done('sent', 'unconfirmed', { first: !String(row.sent_channels || '') }) : done('skipped', 'obsolete');
    }
    else if (a.notify_count === 0) return done('skipped', 'obsolete');   // a resolved whose open reached no channel says nothing to anyone
    if (!chans.length) return done('skipped', 'no_channel');
    // given up only after it was tried: a row that waited out a long stop still gets its attempt
    if (row.attempts > 0 && at.getTime() - new Date(row.created_utc).getTime() > GIVE_UP_MS) { log({ event: 'notify_gave_up', alert_id: String(row.alert_id), kind: row.kind, attempts: row.attempts }); return done('failed', (row.last_result || 'gave_up').slice(0, 200)); }
    const had = new Set(String(row.sent_channels || '').split(',').filter(Boolean));
    let payload;
    try { payload = { ...JSON.parse(row.payload_json), notification_id: String(row.id) }; } catch { return done('failed', 'bad_payload'); }
    const results = [];
    if (chans.every(ch => had.has(String(ch.id)))) return done('sent', 'ok');   // (channels switched off since: nothing left to send)
    const mine = await inTx(async req => {
      if (!await wanted(req, row)) return false;
      return (await req().input('id', sql.BigInt, row.id).input('at', sql.DateTime2(3), at).input('was', sql.Int, row.attempts)
      .query("UPDATE notify_outbox SET tried_utc = @at WHERE id = @id AND state = 'pending' AND attempts = @was")).rowsAffected[0] === 1;
    });
    if (!mine) return 'pending';   // changed by someone else meanwhile: read again at the next pass
    let cut = false; let over = false; let failed = false; let asked = true;   // asked: just now, by the transaction above
    for (const ch of chans) {
      if (had.has(String(ch.id))) continue;
      if (!usable()) { cut = true; break; }   // a stop has begun (or the store went away)
      // asked again before every further channel (each may take its whole timeout): taken meanwhile, or another engine has
      // the database — inTx refuses then, and that engine sends the rest
      if (!asked) try { if (!await inTx(req => wanted(req, row))) { over = true; break; } } catch { cut = true; break; }   // (replaced: writing down how far it came is refused as well)
      asked = false;
      if (!usable()) { cut = true; break; }   // (the stop began while that was asked)
      try { await send(ch, payload); had.add(String(ch.id)); results.push(`${ch.name}:ok`); } catch (e) {
        failed = true; results.push(`${ch.name}:failed:${e.code || e.name}`);
        log({ event: 'channel_failed', channel: ch.name, code: e.code || e.name });
      }
    }
    const all = chans.every(ch => had.has(String(ch.id)));
    if (cut) results.push('interrupted');
    if (over) results.push(unknown ? 'unconfirmed' : 'obsolete');
    const result = results.join(',').slice(0, 200) || 'ok';
    const sent = [...had].join(',');
    const first = !String(row.sent_channels || '') && (had.size > 0 || (over && unknown));   // it has gone out now, to at least one channel (or may have, before)
    const after = now();   // the retry is counted from the end of the attempt (a slow failure must not eat its own back-off)
    if (all || over) return record(row, { state: had.size || (over && unknown) ? 'sent' : 'skipped', result, at: after, sent, first });
    return record(row, { state: 'pending', result, at: after, sent, first, next: cut && !failed ? after : new Date(after.getTime() + backoffMs(row.attempts)), tried: results.length > (cut ? 1 : 0), unknown });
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
  // filtered in the query so that rows waiting for their retry never keep newer notifications from being read
  async function pass() {
    const rows = (await pool.request().input('now', sql.DateTime2(3), now()).query(`SELECT TOP (${BATCH}) o.id, o.alert_id, o.kind, o.payload_json, o.created_utc, o.attempts, o.next_try_utc, o.sent_channels, o.last_result, o.tried_utc
      FROM notify_outbox o WHERE o.state = 'pending' AND (o.next_try_utc IS NULL OR o.next_try_utc <= @now OR o.next_try_utc > DATEADD(minute, 11, @now))   -- (no back-off is that long: the clock was set back)
        AND NOT EXISTS (SELECT 1 FROM notify_outbox p WHERE p.alert_id = o.alert_id AND p.state = 'pending' AND p.id < o.id) ORDER BY o.id`)).recordset;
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

module.exports = { createOutbox, backoffMs, GIVE_UP_MS };
