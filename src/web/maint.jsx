// Maintenance for the people on shift (U2b): one snapshot of the windows (read every 30 s, and again after every
// change) feeds the banner in the frame and the screen; a quick start for one signal (an administrator: also one
// target); ending or extending a running one. The windows are the administration form's rows; the engine applies a
// change at its next cycle — the screen says so.
import { createContext, useContext, useMemo, useRef, useState, useEffect } from 'react';
import { t } from './strings';
import { api, useApi, href, full, minute, dur, until, displayTz } from './lib';
import { Page, Loading } from './ui';
import { useSummary } from './board';
import { WEEKDAY_BITS } from './forms';

const MaintCtx = createContext({ data: null, error: null, reload: () => {} });
export function MaintProvider({ children }) {
  const m = useApi('/api/v1/maintenance', 30000);
  // (a write that ends after the frame is gone — signed out, a wall opened — asks for nothing more)
  const alive = useRef(true); useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = m.reload;
  const reload = useMemo(() => () => { if (alive.current) load(); }, [load]);
  const value = useMemo(() => ({ data: m.data, error: m.error, reload }), [m.data, m.error, reload]);
  return <MaintCtx.Provider value={value}>{children}</MaintCtx.Provider>;
}
export const useMaint = () => useContext(MaintCtx);

export const windowName = w => (w.name === 'quick' ? t('mw.quick') : w.name);
const scopeWord = w => (w.scope === 'all' ? t('o.all') : `${t(`o.${w.scope}`)} 「${w.scope_name ?? t('mw.scope_off')}」`);
const days = bits => WEEKDAY_BITS.map((b, i) => (bits & b ? t('mw.wd')[i] : '')).join('');
export const weekly = w => `${t('mw.weekly', { days: days(w.weekdays), at: w.local_start, min: w.duration_min })}${w.tz && w.tz !== displayTz() ? ` (${w.tz})` : ''}`;
export const span = o => `${minute(o.start_utc)} ~ ${until(o.end_utc)}`;

// the frame's line: what is in maintenance now, and what starts within the hour (neutral — nothing is wrong)
export function MaintBanner() {
  useSummary();   // (drawn again when the display zone arrives)
  const { data } = useMaint();
  if (!data) return null;
  const now = Date.parse(data.as_of_utc);
  const active = data.windows.filter(w => w.phase === 'active');
  const soon = data.windows.filter(w => w.phase === 'upcoming' && Date.parse(w.next[0].start_utc) - now <= 3600e3);
  if (!active.length && !soon.length) return null;
  const last = active.some(w => w.current.endless) ? null : active.map(w => w.current.end_utc).sort().pop();
  const first = soon.map(w => w.next[0].start_utc).sort()[0];
  return <a className="mw-band no-print" href={href(['maintenance'])} data-testid="mw-band">
    {active.length ? <span data-testid="mw-band-active"><svg className="shape" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false"><path d="M2 1 h3 v10 h-3 Z M7 1 h3 v10 h-3 Z" /></svg> {last ? t('mw.band_active', { n: active.length, until: until(last) }) : t('mw.band_endless', { n: active.length })}</span> : null}
    {soon.length ? <span className="muted" data-testid="mw-band-soon">{t('mw.band_soon', { n: soon.length, at: until(first) })}</span> : null}
  </a>;
}

const refusal = e => {
  const b = e.body || {};
  if (e.status === 409 && b.error === 'already_held') return b.window.end_utc ? t('mw.already', { name: windowName(b.window), until: until(b.window.end_utc) }) : t('mw.already_endless', { name: windowName(b.window) });
  if (e.status === 409 && b.error === 'reason_required') return t('mw.no_reason');
  if (e.status === 409) return t('mw.changed');
  if (e.status === 400 && b.error === 'too_long') return t('mw.too_long');
  if (e.status === 400) return t('mw.refused', { why: e.message });
  if (e.status === 403) return t('mw.not_allowed');
  return t('mw.failed');
};

// "this signal (or target), this long, because …" — a one-time window from now. fixed: { id, name, state } of the
// signal the form is for (the signal page); otherwise what is chosen from the signal list.
const MINUTES = [30, 60, 120];
export function QuickForm({ me, fixed = null, onDone }) {
  const maint = useMaint();
  const admin = me.role === 'admin';
  const sigs = useApi(fixed ? null : '/api/v1/signals', 0);
  const [scope, setScope] = useState('signal'); const [sid, setSid] = useState(''); const [min, setMin] = useState('60'); const [custom, setCustom] = useState('');
  const [reason, setReason] = useState(''); const [busy, setBusy] = useState(false); const [msg, setMsg] = useState(null);
  const alive = useRef(true); useEffect(() => () => { alive.current = false; }, []);
  const rows = (sigs.data || []).filter(r => !(r.category === 'platform' && r.target === 'platform' && r.metric === 'self'));   // (the platform's own signal is never held)
  const targets = [...new Map(rows.map(r => [r.target_id, r.target])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const most = admin ? 10080 : 480;
  const chosen = fixed ? [fixed] : scope === 'signal' ? rows.filter(r => String(r.id) === sid) : rows.filter(r => String(r.target_id) === sid);
  const red = chosen.filter(r => r.state === 'red' || (r.hold_kind && r.raw_state === 'red')).length;
  const send = async e => {
    e.preventDefault();
    if (busy) return;
    const minutes = min === 'custom' ? Number(custom) : Number(min);
    const id = fixed ? fixed.id : Number(sid);
    if (!id) { setMsg({ err: t('mw.pick') }); return; }
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > most) { setMsg({ err: t('mw.bad_minutes', { max: most }) }); return; }
    if (!reason.trim()) { setMsg({ err: t('mw.need_reason') }); return; }
    setBusy(true); setMsg(null);
    try {
      await api('/api/v1/maintenance/quick', { method: 'POST', body: JSON.stringify({ scope: fixed ? 'signal' : scope, scope_id: id, minutes, reason: reason.trim() }) });
      maint.reload();
      if (!alive.current) return;
      setReason(''); setMsg({ ok: t('mw.started') });
      if (onDone) onDone();
    } catch (err) { maint.reload(); if (alive.current) setMsg({ err: refusal(err) }); } finally { if (alive.current) setBusy(false); }
  };
  return <form className="mw-quick" onSubmit={send} data-testid="mw-quick">
    {!fixed ? <>
      {admin ? <label>{t('mw.what')} <select value={scope} onChange={e => { setScope(e.target.value); setSid(''); }} data-testid="mw-scope"><option value="signal">{t('o.signal')}</option><option value="target">{t('o.target')}</option></select></label> : null}
      <label>{scope === 'signal' ? t('o.signal') : t('o.target')} <select value={sid} onChange={e => setSid(e.target.value)} data-testid="mw-sid"><option value="">{t('mw.choose')}</option>
        {scope === 'signal' ? rows.map(r => <option key={r.id} value={r.id}>{r.target} / {r.name}</option>) : targets.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label></> : null}
    <label>{t('mw.how_long')} <select value={min} onChange={e => setMin(e.target.value)} data-testid="mw-min">
      {MINUTES.map(m => <option key={m} value={m}>{t('mw.min', { d: dur(m * 60) })}</option>)}<option value="custom">{t('alerts.exp.custom')}</option></select></label>
    {min === 'custom' ? <label>{t('mw.minutes', { max: most })} <input type="number" min={5} max={most} step={1} value={custom} onChange={e => setCustom(e.target.value)} data-testid="mw-custom" /></label> : null}
    <label className="grow">{t('f.mw.reason')} <input value={reason} maxLength={400} onChange={e => setReason(e.target.value)} data-testid="mw-reason" /></label>
    <button type="submit" className="primary" disabled={busy} data-testid="mw-start">{t('mw.start')}</button>
    {chosen.length ? <p className="muted hint" data-testid="mw-covers">{t('mw.covers', { n: chosen.length })}{red ? <span className="warn"> {t('mw.hides_red', { n: red })}</span> : null}</p> : null}
    <div role="status">{msg && msg.ok ? <p className="ok" data-testid="mw-done">{msg.ok} {t('mw.next_cycle')}</p> : null}</div>
    <div role="alert">{msg && msg.err ? <p className="err" data-testid="mw-err">{msg.err}</p> : null}</div>
  </form>;
}

// end now / later, for a running one-time window the caller may change (the list says which)
// onActed: where the word about what was done is shown (this row may be gone when the snapshot is read again), with the
// number of the click: answers do not come in the order of the clicks, and what was asked last is what is said
let clicks = 0;
export function WindowActions({ w, onActed }) {
  const maint = useMaint();
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState(null);
  const alive = useRef(true); useEffect(() => () => { alive.current = false; }, []);
  if (!w.can_end && !w.can_extend) return null;
  const act = async (name, body, ok) => {
    if (busy) return;
    setBusy(true); setMsg(null); const nth = ++clicks;
    try { await api(`/api/v1/maintenance/${w.id}/${name}`, { method: 'POST', body: JSON.stringify({ updated_utc: w.updated_utc, ...body }) }); if (onActed) onActed(ok, name, w, nth); else if (alive.current) setMsg({ ok }); }
    catch (e) { if (alive.current) setMsg({ err: refusal(e) }); } finally { maint.reload(); if (alive.current) setBusy(false); }
  };
  return <span className="mw-actions no-print">
    {w.can_end ? <button type="button" disabled={busy} data-testid="mw-end" onClick={() => window.confirm(t(w.will_alert ? 'mw.ask_end_red' : 'mw.ask_end', { name: windowName(w), n: w.will_alert })) && act('end', {}, t('mw.ended'))}>{t('mw.end')}</button> : null}
    {w.can_extend ? [30, 60].map(m => <button key={m} type="button" disabled={busy} data-testid={`mw-plus-${m}`} onClick={() => act('extend', { minutes: m }, t('mw.extended'))}>{t('mw.plus', { d: dur(m * 60) })}</button>) : null}
    <span role="status">{msg && msg.ok ? <span className="ok" data-testid="mw-acted"> {msg.ok} {t('mw.next_cycle')}</span> : null}</span>
    <span role="alert">{msg && msg.err ? <span className="err" data-testid="mw-act-err"> {msg.err}</span> : null}</span>
  </span>;
}

export function MaintPage({ me }) {
  useSummary();
  const [acted, setActed] = useState(null);
  const { data, error } = useMaint();
  const can = me.role === 'admin' || me.role === 'operator';
  const now = data ? Date.parse(data.as_of_utc) : 0;   // the server's clock, as of the reading (not this machine's)
  const ws = data ? data.windows : [];
  const active = ws.filter(w => w.phase === 'active'); const coming = ws.filter(w => w.phase === 'upcoming'); const rest = ws.filter(w => !['active', 'upcoming'].includes(w.phase));
  const who = w => (w.created_by ? ` · ${w.created_by}` : '');
  const why = w => (w.reason ? ` · ${w.reason}` : '');
  const shared = w => (w.shared ? ` · ${t('mw.shared', { n: w.shared })}` : '');   // (a service's window: what it leaves alone)
  return <Page title={t('page.maintenance')}>
    {me.role === 'admin' ? <p className="no-print"><a href={href(['admin', 'maintenance'])} data-testid="mw-admin">{t('mw.to_form')}</a></p> : null}
    {can ? <section className="widget"><h2>{t('mw.quick_title')}</h2><p className="muted hint">{t(me.role === 'admin' ? 'mw.quick_hint_admin' : 'mw.quick_hint')}</p><QuickForm me={me} /></section> : null}
    {error && !data ? <p className="err" role="alert">{t('common.failed')}</p> : !data ? <Loading /> : <>
      {error ? <p className="warn" role="status">{t('alerts.stale')}</p> : null}
      <div role="status">{acted ? <p className="ok" data-testid="mw-acted">{acted} {t('mw.next_cycle')}</p> : null}</div>
      <section className="widget" data-testid="mw-active"><h2>{t('mw.active', { n: active.length })}</h2>
        {!active.length ? <p className="muted">{t('mw.none_active')}</p> : <ul className="mw-list">{active.map(w => <li key={w.id} data-id={w.id}>
          <b>{windowName(w)}</b> · {scopeWord(w)} · {w.current.endless ? t('mw.endless') : t('mw.until', { until: until(w.current.end_utc), left: dur(Math.max(0, (Date.parse(w.current.end_utc) - now) / 1000)) })} · {t('mw.signals', { n: w.signals })}{shared(w)}
          {w.kind === 'weekly' ? ` · ${weekly(w)}` : ''}{who(w)}{why(w)}
          {w.pending ? <span className="warn" data-testid="mw-pending"> · {t('mw.pending')}</span> : null}{w.will_alert ? <span className="warn" data-testid="mw-will-alert"> · {t('mw.will_alert', { n: w.will_alert })}</span> : null}
          {w.kind === 'weekly' && me.role === 'admin' ? <span className="muted"> · {t('mw.weekly_end')}</span> : null}
          {' '}<WindowActions key={w.id} w={w} onActed={setActed} /></li>)}</ul>}
      </section>
      <section className="widget" data-testid="mw-coming"><h2>{t('mw.coming', { n: coming.length })}</h2>
        {!coming.length ? <p className="muted">{t('mw.none_coming')}</p> : <ul className="mw-list">{coming.map(w => <li key={w.id} data-id={w.id}>
          <b>{windowName(w)}</b> · {scopeWord(w)} · {span(w.next[0])} · {t('mw.signals', { n: w.signals })}{shared(w)}{w.kind === 'weekly' ? ` · ${weekly(w)}` : ''}
          {w.next.length > 1 ? ` · ${t('mw.then', { list: w.next.slice(1).map(o => full(o.start_utc)).join(', ') })}` : ''}{who(w)}{why(w)}</li>)}</ul>}
      </section>
      {rest.length ? <section className="widget" data-testid="mw-rest"><h2>{t('mw.rest')}</h2>
        <ul className="mw-list muted">{rest.map(w => <li key={w.id} data-id={w.id}>{windowName(w)} · {scopeWord(w)} · {w.kind === 'weekly' ? weekly(w) : `${full(w.start_utc)} ~ ${full(w.end_utc)}`} · {t(`mw.phase.${w.phase}`)}{who(w)}{why(w)}</li>)}</ul>
      </section> : null}
    </>}
  </Page>;
}
