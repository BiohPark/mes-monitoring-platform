// The alert console (U2a): the queue a shift works in, one alert with what can be done to it and its story, the
// closed ones, and the handover page. The arithmetic is in alerts.mjs. Every change goes through the alert actions
// of the API (B5c); the screen sends what it saw (which acknowledgement, whose alert), so a late click does not land
// on something newer.
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from './strings';
import { api, useApi, go, href, full, dur, until, displayTz, wallOf, typedRange } from './lib';
import { Page, StateBadge, stateLabel, Loading, Reason, Value } from './ui';
import { useSummary, useFilterDraft } from './board';
import { windowName } from './maint';
import { fmtVal } from './format.mjs';
import { sortActive, mineOf, alertId, expiryChoices, alertWindow, timeline, foldClosed } from './alerts.mjs';

const TABS = ['open', 'history', 'handover'];
const ENDS = ['recovered', 'observed_again', 'turned_red', 'signal_disabled', 'target_disabled', 'source_disabled', 'key_changed', 'config_changed', 'hold_ended'];
const NOTE_MAX = 2000; const PAGE = 50; const DAY = 86400e3;
const endWord = a => t(`alerts.end.${ENDS.includes(a.resolved_reason) ? a.resolved_reason : 'other'}`);
// what kind of alert: trouble, or nothing known for too long (another matter, with other things to do)
const kindWord = a => t(`alerts.kind.${a.severity === 'unknown' ? 'unknown' : 'red'}`);
const sameId = (a, id) => String(a.id) === String(id);
// how the acknowledgement of an alert stands, in words
function ackWord(a, now = Date.now()) {
  if (a.status === 'ack') {
    if (!a.ack_expires_utc) return t('alerts.acked_never', { by: a.ack_by || '' });
    const left = (Date.parse(a.ack_expires_utc) - now) / 1000;
    return `${t('alerts.acked_until', { by: a.ack_by || '', until: until(a.ack_expires_utc) })} (${left > 0 ? t('alerts.left', { d: dur(left) }) : t('alerts.overdue')})`;
  }
  if (a.status === 'open') return a.ack_ended ? t('alerts.again', { by: a.ack_ended.by || t('common.none'), at: until(a.ack_ended.at_utc) }) : t('alerts.unacked');
  return '';
}
const spanOf = (a, now = Date.now()) => dur(Math.max(0, (a.resolved_utc ? Date.parse(a.resolved_utc) : now) - Date.parse(a.opened_utc)) / 1000);

// what is being typed for an alert stays with that alert while this browser tab lives (closing the panel, another
// alert, back and forward lose nothing); another person signing in starts empty
const drafts = new Map(); let draftsOf = null;
export function clearDrafts() { drafts.clear(); draftsOf = null; }
// asked before the page is unloaded while something typed is unsent — on whatever screen that happens (one listener for the life of the page)
window.addEventListener('beforeunload', e => { if ([...drafts.values()].some(v => v.trim())) { e.preventDefault(); e.returnValue = ''; } });
// a change that is on its way, by alert: a panel opened again meanwhile waits for it like the one that sent it
const inFlight = new Map();

export function Alerts({ query, me }) {
  useSummary();
  const can = me.role === 'admin' || me.role === 'operator';
  if (draftsOf !== me.login || !can) { drafts.clear(); draftsOf = me.login; }   // (somebody who cannot send a note keeps none)
  const tab = TABS.includes(query.tab) ? query.tab : 'open';
  const openId = tab === 'handover' ? null : alertId(query.open);
  const act = useApi(tab === 'handover' ? null : '/api/v1/alerts?status=active', 10000);
  const rows = act.data || [];
  const here = patch => href(['alerts'], { ...query, ...patch });
  // the panel closed: the focus goes back to the row it was opened from (or to the tabs)
  const was = useRef(openId);
  useEffect(() => {
    if (was.current && !openId) { const el = document.querySelector(`[data-open="${was.current}"]`) || document.querySelector('[data-testid=alerts-tab-open]'); if (el) el.focus(); }
    was.current = openId;
  }, [openId]);
  return <Page title={t('page.alerts')}>
    <nav aria-label={t('alerts.tabs')} className="tabs no-print">{TABS.map(k => <a key={k} href={href(['alerts'], { tab: k === 'open' ? '' : k })} aria-current={tab === k ? 'page' : undefined} data-testid={`alerts-tab-${k}`}>
      {k === 'open' && act.data ? t('alerts.tab.open_n', { n: rows.length, u: rows.filter(a => a.status === 'open').length }) : t(`alerts.tab.${k}`)}</a>)}</nav>
    {openId && <Panel key={openId} id={openId} row={rows.find(a => sameId(a, openId)) || null} active={rows} listTick={act.data} me={me} can={can} reload={act.reload} closeHref={here({ open: '' })} />}
    {tab === 'open' ? <Queue act={act} rows={rows} query={query} me={me} here={here} openId={openId} />
      : tab === 'history' ? <History query={query} here={here} openId={openId} /> : <Handover query={query} can={can} />}
  </Page>;
}

function Queue({ act, rows, query, me, here, openId }) {
  const shown = sortActive(rows.filter(a => (!query.unacked || a.status === 'open') && (!query.mine || mineOf(a, me.login))));
  const chip = k => <a href={here({ [k]: query[k] ? '' : '1' })} aria-current={query[k] ? 'true' : undefined} className="chip" data-testid={`alerts-chip-${k}`} onClick={e => { e.preventDefault(); go(here({ [k]: query[k] ? '' : '1' }), { replace: true }); }}>{t(`alerts.chip.${k}`)}</a>;
  const now = Date.now();
  return <section className="widget">
    <p className="tabs">{chip('unacked')}{chip('mine')}</p>
    {act.error && act.data ? <p className="warn" role="status">{t('alerts.stale')}</p> : null}
    {act.error && !act.data ? <p className="err" role="alert">{t('common.failed')}</p> : !act.data ? <Loading /> : !rows.length ? <p data-testid="alerts-none">{t('alerts.none')}</p>
      : !shown.length ? <p data-testid="alerts-none">{t('alerts.none_filtered')}</p> : <div className="scroll"><table data-testid="alerts">
        <caption>{t('alerts.caption', { n: shown.length, total: rows.length })}</caption>
        <thead><tr>{['id', 'kind', 'now', 'signal', 'reason', 'opened', 'ack', 'assignee', 'notes'].map(c => <th key={c} scope="col">{t(`alerts.col.${c}`)}</th>)}</tr></thead>
        <tbody>{shown.map(a => <tr key={a.id} data-id={a.id} data-group={a.status === 'ack' ? 'ack' : a.ack_ended ? 'again' : 'new'} data-kind={a.severity} className={a.status === 'ack' ? 'acked' : undefined}>
          <th scope="row"><a href={here({ open: a.id })} aria-current={openId && sameId(a, openId) ? 'true' : undefined} data-testid="alert-open" data-open={a.id}>#{a.id}</a></th>
          <td>{kindWord(a)}</td>
          <td><StateBadge state={a.state} grayKind={a.gray_kind} /></td>
          <td><a href={href(['signals', String(a.signal_id)])}>{a.signal_name}</a> <span className="muted">{a.target_name}</span></td>
          <td><Reason code={a.reason_code} /></td>
          <td className="nw">{full(a.opened_utc)} <span className="muted">({spanOf(a, now)})</span></td>
          <td>{ackWord(a, now)}</td><td>{a.assignee || ''}</td>
          <td>{a.note_count || ''}{(drafts.get(String(a.id)) || '').trim() ? <span className="muted"> {t('alerts.draft')}</span> : null}</td></tr>)}</tbody></table></div>}
  </section>;
}

// What was known when the alert opened: the value and the limit it crossed — or, of an unknown, since when nothing is known
// and what was read last (two different times: the last answer is older than the moment MMP stopped taking it for the present).
function Opened({ a, o, before }) {
  const lines = [];
  if (o) {
    const last = o.last_ok_utc && o.last_value != null ? <>{t('alerts.op.last')} <Value v={o.last_value} unit={o.unit} /> ({full(o.last_ok_utc)})</> : a.severity === 'unknown' ? t('alerts.op.never') : null;
    const limit = o.rule && o.rule.red_on != null ? t(`chart.rule.${o.rule.direction === 'low' ? 'low' : 'high'}${o.rule.inclusive ? '' : '_x'}`, { v: fmtVal(o.rule.red_on, o.unit), unit: '', state: t('state.red') }) : null;
    if (a.severity === 'unknown') lines.push(<>{o.since_utc ? t('alerts.op.unknown_since', { at: full(o.since_utc) }) : null}{o.since_utc && last ? ' · ' : null}{last}</>);
    else if (o.value != null) lines.push(<>{t('alerts.op.value')} <Value v={o.value} unit={o.unit} />{limit ? ` · ${limit}` : ''}</>);
    else if (last) lines.push(last);
    if (o.services.length) lines.push(t('signal.services', { list: o.services.join(', ') }));
    if ((o.signal && o.signal !== a.signal_name) || (o.target && o.target !== a.target_name)) lines.push(t('alerts.op.name', { signal: o.signal || '', target: o.target || '' }));
  }
  return <>{lines.length ? <p data-testid="alert-opened">{lines.map((x, i) => <span key={i}>{i ? ' · ' : null}{x}</span>)}</p> : null}
    {before ? <p data-testid="alert-previous">{t('alerts.previous')} <a href={href(['alerts'], { open: before.id })}>#{before.id}</a> · {kindWord(before)}{before.status === 'resolved' ? ` · ${endWord(before)}` : ''}{before.assignee ? ` · ${t('alerts.held_by', { who: before.assignee })}` : ''}{before.ack_by ? ` · ${t('handover.acked_by', { by: before.ack_by })}` : ''}</p> : null}</>;
}

// what a row of the alert's history says
function eventText(e) {
  const k = ['ack', 'unack', 'ack_expired', 'take', 'release', 'note'].includes(e.action) ? e.action : null;
  if (!k) return `${e.actor} · ${e.action}`;
  const head = t(`alerts.ev.${k}`, { actor: e.actor, by: e.ack_by || t('common.none'), was: e.was || '', until: e.expires_utc ? until(e.expires_utc) : '' });
  const tail = k === 'ack' ? ` · ${e.expires_utc ? t('alerts.ev.until', { until: until(e.expires_utc) }) : t('alerts.ev.never')}` : k === 'take' && e.was && e.was !== e.actor ? ` ${t('alerts.ev.from', { was: e.was })}` : '';
  return `${head}${tail}`;
}

function Panel({ id, row, active, listTick, me, can, reload, closeHref }) {
  const sum = useSummary();
  const rule = sum.data && typeof sum.data.platform.ack_expire_h === 'number' ? sum.data.platform.ack_expire_h : null;
  const [one, setOne] = useState(null); const [oneErr, setOneErr] = useState(null);
  const [story, setStory] = useState(null);
  const [text, setTextRaw] = useState(drafts.get(id) || '');
  const [exp, setExp] = useState(''); const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(inFlight.has(id)); const [msg, setMsg] = useState(null);
  const run = useRef({ alive: true, ctl: new AbortController(), seq: 0, oneSeq: 0 });
  const head = useRef(null);
  const setText = v => { setTextRaw(v); if (v) drafts.set(id, v); else drafts.delete(id); };
  const loadOne = useCallback(() => {
    const r = run.current; const n = ++r.oneSeq;
    return api(`/api/v1/alerts/${id}`, { signal: r.ctl.signal }).then(v => { if (r.alive && n === r.oneSeq) { setOne(v); setOneErr(null); } }, e => { if (r.alive && n === r.oneSeq && !r.ctl.signal.aborted) setOneErr(e); });
  }, [id]);
  // what follows a change that was sent, whichever panel is open for this alert when its answer comes
  const settle = useCallback(() => { const r = run.current; if (!r.alive) return; setBusy(false); setTextRaw(drafts.get(id) || ''); reload(); loadOne(); }, [id, reload, loadOne]);
  useEffect(() => {
    const r = run.current; r.alive = true;
    if (inFlight.has(id)) inFlight.get(id).then(settle);
    // opened from a row (the focus is on its link): the focus moves into the panel, so Tab and Esc work there
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest('[data-open]') && head.current) head.current.focus();
    return () => { r.alive = false; r.ctl.abort(); };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  // read by itself once, for what the list does not say (what was known when it opened, which alert it follows). Not among
  // the open ones (it ended, or the address named it): again with every reading of the list until it is known to have
  // ended (what was read while it was open is not kept as how it is)
  const listed = !!row; const ended = !!one && one.status === 'resolved'; const read = !!one;
  useEffect(() => { if (!read || (!listed && !ended)) loadOne(); }, [read, listed, ended, listTick, loadOne]);
  const a = row || one;
  const unsure = !listed && !!one && !ended && !!listTick;   // the list no longer has it, and how it ended is not read yet
  // its story: what people did and what the signal showed, from when it opened to when it ended (or now). Read again
  // when the facts of the alert change.
  const sig = a ? [a.signal_id, a.opened_utc, a.resolved_utc || '', a.status, a.ack_utc || '', a.assignee || '', a.note_count].join('|') : null;
  useEffect(() => {
    if (!a) return;
    const r = run.current; const n = ++r.seq;
    const end = a.resolved_utc ? Date.parse(a.resolved_utc) + 1 : Date.now();
    const from = Math.max(Date.parse(a.opened_utc), end - 399 * DAY); const to = Math.max(end, from + 1000);
    const qs = `from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`;
    Promise.all([
      api(`/api/v1/alerts/${id}/events?limit=200`, { raw: 'json', signal: r.ctl.signal }).then(x => ({ events: x.data, more: x.headers.get('x-has-more') === 'true' }), () => ({ failed: true })),
      api(`/api/v1/signals/${a.signal_id}/states?${qs}`, { signal: r.ctl.signal }).then(x => ({ changes: x.changes, cut: x.meta.truncated }), () => ({ failed: true })),
    ]).then(([e, s]) => { if (r.alive && n === r.seq) setStory({ events: e.events || null, more: !!e.more, changes: s.changes || null, cut: !!s.cut, failed: !!(e.failed || s.failed) }); });
  }, [sig, id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const refusal = (name, e) => {
    const b = e.body || {};
    if (e.status === 409 && name === 'ack' && b.status === 'ack') return { conflict: b.ack_by || '' };
    if (e.status === 409) return { err: b.status === 'resolved' ? t('alerts.changed_resolved') : t('alerts.changed') };
    if (e.status === 400) return { err: t('alerts.refused', { why: e.message }) };
    if (e.status === 403) return { err: t('alerts.not_allowed') };
    if (e.status === 404) return { err: t('alerts.gone') };
    return { err: t('alerts.failed') };
  };
  const send = async (name, body, clears) => {
    const r = run.current;
    if (inFlight.has(id)) return;
    setBusy(true); setMsg(null);
    const sent = drafts.get(id) || '';   // (the note box cannot be typed in while this is on its way)
    const p = api(`/api/v1/alerts/${id}/${name}`, { method: 'POST', body: JSON.stringify(body) }).then(() => {
      if (clears && (drafts.get(id) || '') === sent) drafts.delete(id);
      if (r.alive) setMsg({ ok: t(`alerts.done.${name}`) });
    }, e => { if (r.alive) setMsg(refusal(name, e)); }).then(() => { inFlight.delete(id); });
    inFlight.set(id, p);
    await p; settle();
  };
  const note = () => { const v = text.trim(); if (v) send('note', { text: v }, true); };
  const ack = () => {
    const body = {}; const v = text.trim();
    if (v) body.note = v;
    if (rule == null) return;
    if (expNow === 'never') body.expires_in_h = 0;
    else if (expNow === 'custom') { const h = Number(custom); if (!Number.isInteger(h) || h < 1 || h > choices.max) { setMsg({ err: t('alerts.bad_hours', { max: choices.max }) }); return; } body.expires_in_h = h; } else if (expNow) body.expires_in_h = Number(expNow);
    send('ack', body, !!v);
  };
  const choices = expiryChoices(rule == null ? 8 : rule, me.role === 'admin');
  // (a choice made before the site's rule was known, or under another rule, is not sent)
  const expNow = exp === '' || exp === 'custom' || (exp === 'never' ? choices.never : choices.hours.includes(Number(exp))) ? exp : '';
  const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); go(closeHref); } };
  const noteKey = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); note(); } };   // always a note, never an acknowledgement

  if (!a) return <section className="widget alert-panel" data-testid="alert-panel" onKeyDown={onKey}><h2 tabIndex={-1} ref={head}>{t('alerts.panel', { id })}</h2>
    {oneErr ? <p className="err" role="alert">{oneErr.status === 404 ? t('alerts.gone') : t('common.failed')}</p> : <Loading />}<p><a href={closeHref}>{t('alerts.close')}</a></p></section>;
  const closed = a.status === 'resolved';
  const newer = closed ? active.find(x => x.signal_id === a.signal_id && !sameId(x, id)) : null;
  const other = a.assignee && a.assignee !== me.login ? a.assignee : null;
  const lines = story ? timeline(a, story.events, story.changes) : null;
  return <section className="widget alert-panel" data-testid="alert-panel" data-id={id} data-status={a.status} onKeyDown={onKey}>
    <h2 tabIndex={-1} ref={head}>{t('alerts.panel', { id })} · {kindWord(a)} · {a.signal_name} <span className="muted">{a.target_name}</span></h2>
    {oneErr && !listed ? <p className="warn" role="alert" data-testid="alert-stale">{t('alerts.one_failed')} <button type="button" onClick={loadOne}>{t('alerts.retry')}</button></p> : null}
    <p><StateBadge state={a.state} grayKind={a.gray_kind} /> {t('alerts.now_state')} · {t('alerts.opened_at', { at: full(a.opened_utc), d: spanOf(a) })}{a.reason_code ? <> · <Reason code={a.reason_code} full /></> : null}</p>
    <p data-testid="alert-facts">{closed ? <b>{t('alerts.ended_at', { how: endWord(a), at: full(a.resolved_utc) })}</b> : <b>{ackWord(a)}</b>}
      {!closed ? ` · ${a.assignee ? t('alerts.held_by', { who: a.assignee }) : t('alerts.held_none')}` : ''}</p>
    <Opened a={a} o={one && one.opened} before={one && one.previous} />
    {newer ? <p className="warn" data-testid="alert-newer">{t('alerts.newer')} <a href={href(['alerts'], { open: newer.id })}>{t('alerts.newer_link', { id: newer.id })}</a></p> : null}
    <p className="no-print"><a href={href(['signals', String(a.signal_id)], alertWindow(a, Date.now()))} data-testid="alert-chart">{t('alerts.chart')}</a> · <a href={href(['systems', String(a.target_id)])} data-testid="alert-system">{t('page.system', { name: a.target_name })}</a>{((one && one.services) || []).map(g => <span key={g.id}> · <a href={href(['services', String(g.id)])} data-testid="alert-service">{t('page.service', { name: g.name })}</a></span>)} · <a href={closeHref} data-testid="alert-close">{t('alerts.close')}</a></p>
    {can ? <div className="alert-form no-print">
      <label>{closed ? t('alerts.note_closed') : t('alerts.note')}<textarea value={text} maxLength={NOTE_MAX} rows={3} readOnly={busy} onChange={e => setText(e.target.value)} onKeyDown={noteKey} data-testid="alert-note" /></label>
      <p className="muted hint">{t('alerts.note_left', { n: NOTE_MAX - text.length })}</p>
      <div className="row">
        {a.status === 'open' && !unsure ? <>
          <label>{t('alerts.expires')} <select value={expNow} onChange={e => setExp(e.target.value)} data-testid="alert-expires">
            <option value="">{rule == null ? t('alerts.exp.rule') : rule === 0 ? t('alerts.exp.rule_never') : t('alerts.exp.rule_h', { h: rule })}</option>
            {choices.hours.map(h => <option key={h} value={h}>{t('alerts.exp.h', { h })}</option>)}
            <option value="custom">{t('alerts.exp.custom')}</option>{choices.never ? <option value="never">{t('alerts.exp.never')}</option> : null}</select></label>
          {expNow === 'custom' ? <label>{t('alerts.exp.hours', { max: choices.max })} <input type="number" min={1} max={choices.max} step={1} value={custom} onChange={e => setCustom(e.target.value)} data-testid="alert-hours" /></label> : null}
          <button type="button" className="primary" disabled={busy || rule == null} onClick={ack} data-testid="alert-ack">{t('alerts.do.ack')}</button>
          {rule == null ? <span className="muted">{t('alerts.rule_wait')}</span> : null}</> : null}
        <button type="button" disabled={busy || !text.trim()} onClick={note} data-testid="alert-note-save">{t('alerts.do.note')}</button>
        {a.status === 'ack' && !unsure ? <button type="button" disabled={busy} data-testid="alert-unack" onClick={() => window.confirm(t('alerts.ask.unack', { by: a.ack_by || '' })) && send('unack', { ack_utc: new Date(a.ack_utc).toISOString() })}>{t('alerts.do.unack')}</button> : null}
        {!closed && !unsure && !a.assignee ? <button type="button" disabled={busy} data-testid="alert-take" onClick={() => send('take', {})}>{t('alerts.do.take')}</button> : null}
        {!closed && !unsure && a.assignee === me.login ? <button type="button" disabled={busy} data-testid="alert-release" onClick={() => send('release', {})}>{t('alerts.do.release')}</button> : null}
        {!closed && !unsure && other && me.role === 'admin' ? <>
          <button type="button" disabled={busy} data-testid="alert-take-over" onClick={() => window.confirm(t('alerts.ask.take', { who: other })) && send('take', { from: other })}>{t('alerts.do.take_over')}</button>
          <button type="button" disabled={busy} data-testid="alert-release-for" onClick={() => window.confirm(t('alerts.ask.release', { who: other })) && send('release', { from: other })}>{t('alerts.do.release_for')}</button></> : null}
      </div>
      <div role="status">{msg && msg.ok ? <p className="ok" data-testid="alert-done">{msg.ok}</p> : null}</div>
      <div role="alert">{msg && msg.err ? <p className="err" data-testid="alert-err">{msg.err}</p> : null}
        {msg && 'conflict' in msg ? <p className="warn" data-testid="alert-conflict">{t('alerts.conflict', { by: msg.conflict })}
          {text.trim() ? <> {t('alerts.conflict_note')} <button type="button" disabled={busy} onClick={note} data-testid="alert-conflict-note">{t('alerts.do.note')}</button></> : null}</p> : null}</div>
      {!closed ? <p className="muted hint">{t(a.severity === 'unknown' ? 'alerts.help_unknown' : 'alerts.help')}</p> : null}
      <p className="muted hint">{t('alerts.keys')}</p>
    </div> : null}
    <h3>{t('alerts.story')}</h3>
    {!lines ? <Loading /> : <ol className="alert-story" data-testid="alert-story">{lines.map(l => <li key={l.key} data-kind={l.kind === 'event' ? l.e.action : l.kind}><span className="when">{full(l.at)}</span> · {
      l.kind === 'opened' ? t('alerts.tl.opened') : l.kind === 'resolved' ? endWord(a) : l.kind === 'state' ? <>{t('alerts.tl.state')} <StateBadge state={l.c.to_state} grayKind={l.c.gray_kind} /></>
        : <>{eventText(l.e)}{l.e.text !== undefined ? <span className="note-text">{l.e.text}</span> : null}</>}</li>)}</ol>}
    {story && story.failed ? <p className="warn">{t('alerts.story_failed')}</p> : null}
    {story && (story.more || story.cut) ? <p className="muted">{t('alerts.story_more')}</p> : null}
  </section>;
}

// closed alerts, newest by number (the order they opened in), a page at a time; which ones — ended when, of which signal —
// is in the address (an open panel stays, and opening one does not start the list over)
const HIST = ['from', 'to', 'signal_id'];
function History({ query, here, openId }) {
  const f = Object.fromEntries(HIST.filter(k => query[k]).map(k => [k, query[k]])); const key = JSON.stringify(f); const filtered = key !== '{}';
  const [now, setSt] = useState({ key, rows: [], next: null, more: false, error: null, busy: true });
  const st = now.key === key ? now : { key, rows: [], next: null, more: false, error: null, busy: true };   // (never the rows of another filter)
  const seq = useRef(0); const ctl = useRef(null);
  const load = (before, prev) => {
    const n = ++seq.current;
    if (ctl.current) ctl.current.abort();
    ctl.current = new AbortController();
    setSt(s => ({ ...s, key, rows: prev, busy: true, error: null, ...(prev.length ? {} : { next: null, more: false }) }));
    api(`/api/v1/alerts?${new URLSearchParams({ status: 'resolved', limit: PAGE, ...f, ...(before ? { before_id: before } : {}) })}`, { raw: 'json', signal: ctl.current.signal }).then(r => {
      if (n === seq.current) setSt({ key, rows: [...prev, ...r.data], next: r.headers.get('x-next-before-id'), more: r.headers.get('x-has-more') === 'true', error: null, busy: false });
    }, e => { if (n === seq.current) setSt(s => ({ ...s, busy: false, error: e })); });
  };
  useEffect(() => { load(null, []); return () => { seq.current++; if (ctl.current) ctl.current.abort(); }; }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const rows = st.rows;
  // the last page takes the button away: whoever pressed it goes on at the first row that came with it
  const table = useRef(null); const from = useRef(null);
  useEffect(() => {
    if (st.busy || from.current == null) return;
    const i = from.current; from.current = null;
    if (!st.more && !st.error && table.current) { const a = table.current.querySelectorAll('a[data-open]')[i]; if (a && (!document.activeElement || document.activeElement === document.body)) a.focus(); }   // (not away from where they went meanwhile)
  }, [st]);
  // the form: what is typed stays here until it is asked for; times are typed in the display zone
  const sigs = useApi('/api/v1/signals', 0); const { zone, draft, setDraft } = useFilterDraft(f, key, { signal_id: f.signal_id || '' });
  const [bad, setBad] = useState(null);
  useEffect(() => { setBad(null); }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const put = k => e => setDraft(d => ({ ...d, [k]: e.target.value }));
  const submit = e => {
    e.preventDefault();
    const span = typedRange(draft, f, zone); if (span.bad) { setBad(t(span.bad)); return; }
    setBad(null); go(here({ from: '', to: '', ...span, signal_id: draft.signal_id }));
  };
  // a signal that is not in the list (switched off): by the name its alerts carry
  const choices = (sigs.data || []).map(s => [String(s.id), `${s.target} / ${s.name}`]).sort((a, b) => a[1].localeCompare(b[1]));
  for (const id of new Set([f.signal_id, draft.signal_id])) if (id && !choices.some(([v]) => v === id)) { const a = rows.find(x => String(x.signal_id) === id); choices.push([id, a ? `${a.target_name} / ${a.signal_name}` : `#${id}`]); }
  const said = [f.signal_id && (choices.find(([v]) => v === f.signal_id) || [])[1], (f.from || f.to) && t('alerts.hist.ended', { from: wallOf(f.from), to: wallOf(f.to) })].filter(Boolean).join(' · ');
  return <section className="widget hist">
    <form className="filters" onSubmit={submit} aria-label={t('alerts.hist.filters')} data-testid="history-filters">
      <label>{t('col.signal')}<select value={draft.signal_id} onChange={put('signal_id')}><option value="">{t('common.all')}</option>{choices.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
      <label>{t('alerts.hist.from')} <span className="muted hint">{zone}</span><input value={draft.from} placeholder="2026-01-31 22:00" onChange={put('from')} /></label>
      <label>{t('alerts.hist.to')} <span className="muted hint">{zone}</span><input value={draft.to} placeholder="2026-02-01 06:00" onChange={put('to')} /></label>
      <div className="row"><button type="submit" className="primary">{t('audit.apply')}</button></div>
      {bad ? <p className="err" role="alert">{bad}</p> : null}
    </form>
    {filtered ? <p data-testid="history-said">{t('alerts.hist.said', { what: said })} <a className="no-print" href={here({ from: '', to: '', signal_id: '' })} data-testid="history-clear">{t('audit.clear')}</a></p> : null}
    <p className="row no-print"><button type="button" disabled={st.busy} onClick={() => load(null, [])} data-testid="history-reload">{t('alerts.reload')}</button><span className="muted">{t('alerts.history_hint')}</span></p>
    {st.error ? <p className="err" role="alert">{t(st.error.status === 400 ? 'audit.bad_filter' : 'common.failed')}</p> : null}
    {rows.length ? <div className="scroll"><table ref={table} data-testid="alerts-history">
      <thead><tr>{['id', 'kind', 'signal', 'opened_at', 'ended', 'length', 'how', 'notes'].map(c => <th key={c} scope="col">{t(`alerts.col.${c}`)}</th>)}</tr></thead>
      <tbody>{rows.map(a => <tr key={a.id} data-id={a.id}>
        <th scope="row"><a href={here({ open: a.id })} aria-current={openId && sameId(a, openId) ? 'true' : undefined} data-open={a.id}>#{a.id}</a></th>
        <td>{kindWord(a)}</td>
        <td><a href={href(['signals', String(a.signal_id)])}>{a.signal_name}</a> <span className="muted">{a.target_name}</span></td>
        <td className="nw">{full(a.opened_utc)}</td><td className="nw">{full(a.resolved_utc)}</td><td className="nw">{spanOf(a)}</td><td>{endWord(a)}</td><td>{a.note_count || ''}</td></tr>)}</tbody></table></div>
      : st.busy ? <Loading /> : null}
    {st.more ? <button type="button" disabled={st.busy} data-testid="history-more" onClick={() => { from.current = rows.length; load(st.next, rows); }}>{t('alerts.more')}</button> : null}
    <div role="status">{st.busy || st.error ? null : rows.length ? <p className="muted" data-testid="history-shown">{t(st.more ? 'alerts.hist.shown_more' : 'alerts.hist.shown', { n: rows.length })}</p>
      : <p data-testid="history-none">{t(filtered ? 'alerts.history_none_filtered' : 'alerts.history_none')}</p>}</div>
  </section>;
}

// The handover: one page of what the next shift needs — read once (and again on request), printed or copied as text.
const HOURS = [8, 12, 24];
const oneLine = s => String(s).replace(/\s+/g, ' ').trim();
function Handover({ query, can }) {
  useSummary();
  const h = HOURS.includes(Number(query.h)) ? Number(query.h) : 12;
  const [st, setSt] = useState({ busy: true });
  const [notes, setNotes] = useState(false); const [copied, setCopied] = useState(null);
  const seq = useRef(0); const box = useRef(null); const ctl = useRef(null);
  const load = useCallback(() => {
    const n = ++seq.current; const to = new Date(); const from = new Date(to.getTime() - h * 3600e3);
    setSt(s => ({ ...s, busy: true, error: null })); setCopied(null);
    if (ctl.current) ctl.current.abort();
    const signal = (ctl.current = new AbortController()).signal;
    // (the platform's line is read with the rest: the page is of one moment)
    Promise.all([api('/api/v1/alerts?status=active&include=last_note', { signal }),
      api(`/api/v1/alerts?status=resolved&limit=200&include=last_note&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`, { raw: 'json', signal }),
      api('/api/v1/signals', { signal }), api('/api/v1/summary', { signal }).then(x => x.platform, () => null)]).then(([act, res, sigs, platform]) => {
      if (n === seq.current) setSt({ busy: false, h, at: to, from, act: sortActive(act), closed: res.data, more: res.headers.get('x-has-more') === 'true', held: sigs.filter(s => s.hold_kind), platform });
    }, error => { if (n === seq.current) setSt(s => ({ ...s, busy: false, error })); });
  }, [h]);
  useEffect(() => { load(); return () => { seq.current++; if (ctl.current) ctl.current.abort(); }; }, [load]);
  useEffect(() => { if (copied === 'box' && box.current) { box.current.focus(); box.current.select(); } }, [copied]);
  const head = <nav className="tabs no-print" aria-label={t('handover.hours')}>{HOURS.map(x => <a key={x} href={href(['alerts'], { tab: 'handover', h: x === 12 ? '' : x })} aria-current={x === h ? 'true' : undefined}>{t('handover.h', { h: x })}</a>)}</nav>;
  if (!st.at) return <section className="widget">{head}{st.error ? <p className="err" role="alert">{t('common.failed')} <button type="button" onClick={load}>{t('alerts.reload')}</button></p> : <Loading />}</section>;
  const now = st.at.getTime(); const hr = st.h;   // (the hours of what is on the screen — another choice is being read)
  const noteOf = a => (notes && a.last_note ? ` · ${t('handover.note', { by: a.last_note.by, at: until(a.last_note.at_utc), text: oneLine(a.last_note.text) })}` : '');
  const closedLine = a => `#${a.id} ${kindWord(a)} · ${a.signal_name} (${a.target_name}) · ${full(a.opened_utc)} ~ ${full(a.resolved_utc)} (${spanOf(a)}) · ${endWord(a)}${a.note_count ? ` · ${t('handover.notes', { n: a.note_count })}` : ''}${a.assignee ? ` · ${t('alerts.held_by', { who: a.assignee })}` : ''}${a.ack_by ? ` · ${t('handover.acked_by', { by: a.ack_by })}` : ''}${noteOf(a)}`;
  const foldLine = ({ many, total, longest }) => { const last = many[0]; const first = many[many.length - 1];
    return `${kindWord(last)} · ${last.signal_name} (${last.target_name}) · ${t('handover.fold', { n: many.length, first: first.id, last: last.id, from: full(first.opened_utc), to: full(last.resolved_utc), total: dur(total / 1000), longest: dur(longest / 1000), end: endWord(last) })}${st.more ? ` · ${t('handover.fold_cut', { n: st.closed.length })}` : ''}`; };
  const p = st.platform; const unk = st.act.filter(a => a.severity === 'unknown').length;
  const parts = [
    { key: 'open', title: `${t('handover.open', { n: st.act.length })}${unk ? ` (${t('handover.open_kinds', { red: st.act.length - unk, unknown: unk })})` : ''}`, none: t('handover.open_none'),
      lines: st.act.map(a => `#${a.id} ${kindWord(a)} · ${a.signal_name} (${a.target_name}) · ${t('handover.opened', { at: full(a.opened_utc), d: spanOf(a, now) })} · ${ackWord(a, now)}${a.assignee ? ` · ${t('alerts.held_by', { who: a.assignee })}` : ''}${a.note_count ? ` · ${t('handover.notes', { n: a.note_count })}` : ''}${noteOf(a)}`) },
    { key: 'closed', title: t(st.more ? 'handover.closed_cut' : 'handover.closed', { h: hr, n: st.closed.length }), none: t('handover.closed_none'), more: st.more,
      lines: foldClosed(st.closed).map(x => (x.one ? closedLine(x.one) : { key: x.key, text: foldLine(x), each: x.many.map(closedLine) })) },
    { key: 'held', title: t('handover.held', { n: st.held.length }), none: t('handover.held_none'),
      lines: st.held.map(s => `${s.name} (${s.target}) · ${s.hold_kind === 'maintenance' ? t('signal.held_maintenance', { name: s.maintenance_window ? windowName(s.maintenance_window) : '' }) : t('signal.held')}`) },
    { key: 'platform', title: t('handover.platform'), none: t('handover.platform_none'),
      lines: p ? [t('handover.platform_line', { state: stateLabel(p.state, null), at: p.last_heartbeat_utc ? full(p.last_heartbeat_utc) : t('common.none') })] : [] },
  ];
  const title = t('handover.title', { at: full(st.at), tz: displayTz(), h: hr });
  const fresh = !st.busy && hr === h;
  const textOut = [title, t('handover.inside'), '', ...parts.flatMap(x => [`■ ${x.title}`, ...(x.lines.length ? x.lines.map(l => `- ${l.text || l}`) : [`- ${x.none}`]), ...(x.more ? [`- ${t('handover.more')}`] : []), ''])].join('\n').trimEnd();
  const copy = async () => {
    try { if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard'); await navigator.clipboard.writeText(textOut); setCopied('ok'); } catch { setCopied('box'); }
  };
  return <section className="widget handover" data-testid="handover">{head}
    <div className="row no-print">
      <button type="button" disabled={st.busy} onClick={load} data-testid="handover-reload">{t('alerts.reload')}</button>
      <button type="button" disabled={!fresh} onClick={() => window.print()}>{t('handover.print')}</button>
      <button type="button" disabled={!fresh} onClick={copy} data-testid="handover-copy">{t('handover.copy')}</button>
      {can ? <label className="check"><input type="checkbox" checked={notes} onChange={e => { setNotes(e.target.checked); setCopied(null); }} data-testid="handover-notes" /> {t('handover.with_notes')}</label> : null}
    </div>
    <div role="status" className="no-print">{copied === 'ok' ? <p className="ok" data-testid="handover-copied">{t('handover.copied')}</p> : null}
      {copied === 'box' ? <><p className="warn" data-testid="handover-nocopy">{t('handover.copy_failed')}</p><textarea ref={box} readOnly rows={10} value={textOut} data-testid="handover-box" aria-label={t('handover.copy')} /></> : null}</div>
    {st.error ? <p className="warn" role="status">{t('alerts.stale')}</p> : null}
    <p data-testid="handover-title"><b>{title}</b></p>
    <p className="muted hint">{t('handover.inside')}</p>
    {parts.map(x => <div key={x.key} data-testid={`handover-${x.key}`}><h3>{x.title}</h3>
      {x.lines.length ? <ul>{x.lines.map((l, i) => <li key={l.key || i}>{l.each ? <>{l.text}<details><summary>{t('handover.fold_show')}</summary><ul>{l.each.map((o, j) => <li key={j}>{o}</li>)}</ul></details></> : l}</li>)}</ul> : <p className="muted">{x.none}</p>}
      {x.more ? <p className="warn">{t('handover.more')}</p> : null}</div>)}
  </section>;
}
