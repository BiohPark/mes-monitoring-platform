// What the screens of a service say about it: what it is judged to be and since when, which signal that is about, and what
// was last observed — three things with times of their own, never one in the place of another. And whom to tell, and what:
// only what is known (docs/adr/011). Pure: the words and the clock come from the caller, so every case is tested without a browser.
//
// f: a signal as /services/:id and /systems/:id give it (factOf in src/server/summary.js); j: a judged service or system.
// Tools: t, hasKey (strings.js); at (a moment, to the second), until (an end), dur (seconds), val (a value with its unit).
import { classifyValue } from '../server/rag.js';   // (which limit a value meets: the engine's own rule)

// the engine's own words for a Gray that says nothing about a last collection
const WAITS = new Set(['no_data', 'key_changed', 'switched_on']); const UNWIRED = new Set(['not_collectable', 'source_unsupported']);
// What to tell the people of a system, by the failure the system reported; and what MMP itself lacks, by the failure of the
// collection. The same code can be either (failure_class_map, a source's own settings): the stored quality says which.
const TELL = { http_timeout: 'no_answer', http_conn_refused: 'no_answer', sql_conn_fail: 'no_answer', sql_query_timeout: 'no_answer', http_5xx: 'error', http_cond_fail: 'cond', http_4xx_other: 'refused',
  sql_blocked: 'blocked', http_tls: 'tls', http_dns: 'dns', http_auth: 'account', sql_login_fail: 'account', sql_permission: 'account' };
const OURS = { http_auth: 'account', sql_login_fail: 'account', sql_permission: 'account', secret_env_missing: 'secret', secret_env_forbidden: 'secret', instance_missing: 'instance' };

export const kindOf = f => (f.state === 'gray' ? (f.gray_kind === 'hold' ? 'hold' : 'unknown') : f.state);
export const isPlatform = f => f.category === 'platform' && f.target === 'platform' && ['self', 'capacity_pct'].includes(f.metric);   // (MMP's own signals)

export function evidence({ t, hasKey, at, until, dur, val }) {
  const word = kind => t(`state.${kind === 'unknown' ? 'gray' : kind}`);
  const why = code => (!code ? null : hasKey(`reason.${code}`) ? t(`reason.${code}`) : code);
  // `bare`: on the page of its own system. The instance only when the name does not say it already.
  const nameOf = (f, bare) => `${bare ? '' : `${f.target} · `}${f.name}${f.instance && !f.name.toLowerCase().includes(f.instance.toLowerCase()) ? ` (${f.instance})` : ''}`;
  const lasting = (f, nowMs) => (f.since_utc ? t('ev.for', { state: word(kindOf(f)), d: dur(Math.max(0, (nowMs - Date.parse(f.since_utc)) / 1000)) }) : word(kindOf(f)));

  // the rule: from which value on it is Amber, Red
  const limitOf = (f, kind) => { const v = f.rule && (kind === 'red' ? f.rule.red_on : kind === 'amber' ? f.rule.amber_on : null); if (v == null) return null;
    return t('ev.limit_of', { state: word(kind), limit: t(`ev.limit.${f.rule.direction === 'low' ? 'low' : 'high'}${f.rule.inclusive ? '_inc' : ''}`, { v: val(v, f.unit) }) }); };
  const ruleOf = f => ['amber', 'red'].map(k => limitOf(f, k)).filter(Boolean).join(' · ') || null;
  // The limit a value is read against: the one it meets itself — while a state is being counted up or down that is not the
  // state's — else the one it is still judged by (under a hold: is really at).
  const against = f => [f.rule && classifyValue(f.rule, f.last_value), f.hold ? f.hold.raw_state : f.state, f.pending && f.pending.state].map(k => limitOf(f, k)).find(Boolean) || null;

  // the last observation, with its own time
  function seen(f) {
    const code = f.hold ? f.hold.raw_reason_code : f.reason_code;
    const last = f.last_ok_utc ? t('ev.last_ok', { at: at(f.last_ok_utc) }) : null;
    if (f.off || WAITS.has(code) || UNWIRED.has(code)) return why(code);
    if (code === 'stale') return [t('ev.stale'), last].filter(Boolean).join(', ');
    if (!f.last_sample_utc || !f.quality) return why(code) || t('reason.no_data');
    if (f.quality === 'ok' && f.last_value != null) { const limit = against(f); return t(limit ? 'ev.value_limit' : 'ev.value', { at: at(f.last_sample_utc), v: val(f.last_value, f.unit), limit }); }
    return [`${at(f.last_sample_utc)} ${(f.quality !== 'ok' && why(code)) || t('ev.failed')}`, last].filter(Boolean).join(' · ');
  }
  // counting up to another state: named after the state it is on its way to
  const pendingOf = f => (!f.pending ? null : t(f.pending.state === 'gray' ? 'ev.pending_gray' : 'ev.pending', { state: word(f.pending.state), c: f.pending.count, n: f.pending.need }));
  const observed = f => [seen(f), pendingOf(f)].filter(Boolean).join(' · ');
  const heldBy = f => { const w = f.hold && f.hold.window; return !f.hold ? null : w ? (w.end_utc ? t('ev.hold_until', { name: w.name, at: until(w.end_utc) }) : w.name) : f.hold.reason || t('reason.hold'); };

  // The line that says why: { before, signal, timed, system, after, beside }. `signal`, `system`: what to link (or null);
  // timed: how long that signal has been so belongs beside its name (it is the signal's time, not the service's). `beside`:
  // what else is wrong, counted — a Red never hides an unknown one.
  function verdict(j, bare) {
    const n = j.counts; const f = j.lead; const more = [];
    const add = (k, x) => { if (x > 0) more.push(t(`ev.more.${k}`, { n: x })); };
    if (j.reason === 'red') add('red', n.red - 1);
    add(j.reason === 'unknown' ? 'unknown' : 'unknown_too', n.unknown - (j.reason === 'unknown' ? 1 : 0));
    add(j.optional ? 'off_any' : 'off', n.off - (j.reason === 'switched_off' ? 1 : 0)); add('unwatched', n.unwatched - (j.reason === 'not_watched' ? 1 : 0));
    add(j.reason === 'amber' ? 'amber' : 'amber_too', n.amber - (j.reason === 'amber' ? 1 : 0));
    if (j.reason !== 'hold') add('hold', n.hold);
    if (j.reason !== 'green') add('watching', n.watching);
    add('optional_red', n.optional_red - (j.reason === 'optional_red' ? 1 : 0)); add('optional_unknown', n.optional_unknown);
    const of = (before, after, timed = false) => ({ before, signal: f ? { id: f.id, text: nameOf(f, bare) } : null, timed, system: null, after: after || null, beside: more });
    switch (j.reason) {
      case 'red': case 'unknown': case 'amber': return of(null, observed(f), true);
      case 'optional_red': return of(t('ev.v.optional_red'), observed(f), true);
      case 'switched_off': return of(t(j.optional ? 'ev.v.switched_off_any' : 'ev.v.switched_off'), `(${why(f.reason_code)})`);
      case 'not_watched': return { before: null, signal: null, timed: false, system: bare ? null : { id: j.lead_system.id, text: j.lead_system.name }, after: t('ev.v.not_watched'), beside: more };
      case 'no_required': return { ...of(null, t('ev.v.no_required')), signal: null };
      case 'hold': if (n.green) more.unshift(t('ev.more.rest_green', { n: n.green })); return of(t('ev.v.hold', { n: n.hold }), `(${heldBy(f)})`);
      default: return n.watching ? of(t('ev.v.watching', { n: n.watching }), observed(f)) : { ...of(null, t(j.optional ? 'ev.v.green_any' : 'ev.v.green', { n: n.judged })), signal: null };
    }
  }

  // The first thing to do: { who, contact, missing, say } — `missing`: somebody should be there and no contact is registered — or null when there is nothing (Green, or a maintenance on purpose).
  // system, service: { name, contact } of the signal's own; the service may be null (a system's page).
  function action(j, { system = null, service = null } = {}) {
    const f = j.lead;
    if (j.reason === 'green' || j.reason === 'hold') return null;
    const admin = k => ({ who: t('ev.who.admin'), contact: null, say: [t(`ev.do.${k}`)] });
    if (j.reason === 'switched_off' && j.optional) return admin('switched_off_any');
    if (j.reason === 'switched_off' || j.reason === 'not_watched' || j.reason === 'no_required') return admin(j.reason);
    // A signal that names its service is that service's own, on a system others use too: its people first.
    const side = say => {
      const order = f.service_group_id != null ? [['service', service], ['system', system]] : [['system', system], ['service', service]];
      const found = order.find(([, x]) => x && x.contact);
      return { who: found ? t(`ev.who.${found[0]}`, { name: found[1].name }) : t(`ev.who.${order[0][0]}_none`), contact: found ? found[1].contact : null, missing: !found, say };
    };
    const ops = say => ({ who: t('ev.who.ops'), contact: null, say }); const nobody = k => ({ who: null, contact: null, say: [t(`ev.do.${k}`)] });
    const kind = kindOf(f); const code = f.reason_code;
    if (isPlatform(f)) return ops([t('ev.do.platform')]);
    const reported = () => side([t(`ev.do.${TELL[code] || 'target'}`)]);
    if (kind === 'red' || kind === 'amber') {
      if (f.quality === 'target_fail') return reported();
      // it was so when it was last seen; what it is now nobody knows: the people of the system can look, those of MMP mend it
      if (f.quality === 'collector_fail') return side([t('ev.do.last_known', { state: word(kind) }), t('ev.do.look'), t('ev.do.ops_too')]);
      return side([t(f.pending && f.pending.state === 'green' ? 'ev.do.recovering' : 'ev.do.value')]);
    }
    if (code === 'stale') return ops([t('ev.do.stale'), t('ev.do.not_known')]);
    if (UNWIRED.has(code)) return admin(code);   // (before the next: it has no observation either, and none will come)
    if (WAITS.has(code) || !f.quality) return nobody('first');
    if (f.quality === 'ok') return f.pending && f.pending.state !== 'green' ? side([t('ev.do.value')]) : nobody('counting');
    if (f.quality === 'target_fail') return reported();
    const say = [OURS[code] ? t(`ev.do.our_${OURS[code]}`) : t('ev.do.our', { why: why(code) || t('ev.failed') }), t('ev.do.not_known')];
    return code === 'instance_missing' ? side(say) : ops(say);
  }
  return { word, why, nameOf, lasting, ruleOf, seen, pendingOf, observed, heldBy, verdict, action };
}
// the line as one text (a title, a test)
export const lineOf = v => [v.before, v.signal && v.signal.text, v.system && `${v.system.text}:`, v.after, v.beside.length ? `· ${v.beside.join(' · ')}` : null].filter(Boolean).join(' ');
