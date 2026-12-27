// Screens behind the routes: signal list (filters in the URL), signal detail, administration. (Alerts: alerts.jsx.)
import { useEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { api, useApi, go, href, full, dur, until, displayTz } from './lib';
import { Page, StateBadge, stateKey, Loading, Reason, Value } from './ui';
import { SignalTable } from './board';
import { useWindow, useChanges, rangeOf, RangeTabs, SignalChart } from './signal';
import { AuditPage } from './audit';
import { fixedWindow, periodsOf } from './alerts.mjs';
import { flat } from './flat.mjs';
import { isPlatform } from './evidence.mjs';
import { useMaint, QuickForm, WindowActions, windowName } from './maint';
import { AdminTab, ProbeResult } from './admin';
import { SettingsPage } from './settings';
import { applies } from '../server/maintenance';   // (what a window holds: the engine's own rule)

const STATES = ['red', 'amber', 'green', 'gray', 'hold'];

export function Signals({ query }) {
  const s = useApi('/api/v1/signals', 10000);
  const set = (k, v) => go(href(['signals'], { ...query, [k]: v }), { replace: true });   // a filter is not a new page
  const rows = s.data || [];
  const cats = [...new Map(rows.map(r => [r.category, r.category_name || r.category])).entries()];   // (in the order of the list: the categories' own)
  const q = (query.q || '').toLowerCase();
  const svcs = [...new Map(rows.flatMap(r => r.services.map(g => [String(g.id), g.name]))).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const shown = rows.filter(r => (!query.state || stateKey(r.state, r.gray_kind) === query.state) && (!query.cat || r.category === query.cat)
    && (!query.svc || (query.svc === 'none' ? !r.services.length && !isPlatform(r) : r.services.some(g => String(g.id) === query.svc)))
    && (!q || `${r.name} ${r.target}`.toLowerCase().includes(q)));
  return <Page title={t('page.signals')}>
    <form className="filters" role="search" aria-label={t('signals.filter')} onSubmit={e => e.preventDefault()}>
      <label>{t('signals.state')} <select value={query.state || ''} onChange={e => set('state', e.target.value)}>
        <option value="">{t('common.all')}</option>{STATES.map(x => <option key={x} value={x}>{t(`state.${x}`)}</option>)}</select></label>
      <label>{t('signals.category')} <select value={query.cat || ''} onChange={e => set('cat', e.target.value)}>
        <option value="">{t('common.all')}</option>{cats.map(([c, name]) => <option key={c} value={c}>{name}</option>)}{query.cat && !cats.some(([c]) => c === query.cat) ? <option value={query.cat}>{query.cat}</option> : null}</select></label>
      <label>{t('signals.service')} <select value={query.svc || ''} onChange={e => set('svc', e.target.value)} data-testid="svc-filter">
        <option value="">{t('common.all')}</option>{svcs.map(([k, n]) => <option key={k} value={k}>{n}</option>)}<option value="none">{t('signals.no_service')}</option>{query.svc && query.svc !== 'none' && !svcs.some(([k]) => k === query.svc) ? <option value={query.svc}>#{query.svc}</option> : null}</select></label>
      <label>{t('signals.q')} <input type="search" value={query.q || ''} onChange={e => set('q', e.target.value)} /></label>
    </form>
    {s.error && !s.data ? <p className="err" role="alert">{t('common.failed')}</p> : !s.data ? <Loading /> : <>
      <p role="status" className="muted" data-testid="signals-count">{t('signals.caption', { shown: shown.length, total: rows.length })}</p>
      {s.error ? <p className="warn" role="alert" data-testid="signals-stale">{t('board.stale')}</p> : null}
      {shown.length ? <SignalTable rows={shown} /> : <p>{t('signals.none')}</p>}
    </>}
  </Page>;
}

// The state periods of the window the chart shows, newest first — from the same answer as the band above the chart,
// so the table and the picture say the same thing.
function Periods({ win, sliding }) {
  const [n, setN] = useState(20);
  const band = win.band;
  if (!band) return win.bandError || win.seriesError ? <p className="err" role="alert">{t('common.failed')}</p> : <Loading />;
  const rows = periodsOf(band, sliding).reverse();
  if (!rows.length) return <p data-testid="periods-none">{t('signal.periods_none')}</p>;
  return <>{band.meta.truncated ? <p className="warn" data-testid="periods-cut">{t('signal.periods_cut')}</p> : null}<div className="scroll"><table data-testid="periods"><caption>{t('signal.periods_caption')}</caption>
    <thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.from')}</th><th scope="col">{t('col.to')}</th><th scope="col">{t('col.duration')}</th><th scope="col">{t('col.reason')}</th></tr></thead>
    <tbody>{rows.slice(0, n).map(p => <tr key={p.key} data-cut={p.cut ? 'true' : undefined}>
      <td>{p.cut ? t('signal.history_cut') : p.none ? t('signal.history_start') : <StateBadge state={p.state} grayKind={p.grayKind} />}</td>
      <td className="nw">{p.from ? `${full(p.from)}${p.earlier ? ` ${t('signal.earlier')}` : ''}` : t('common.none')}</td><td className="nw">{p.open ? t('signal.now') : full(p.to)}</td>
      <td className="nw">{p.from ? dur((Date.parse(p.to) - Date.parse(p.from)) / 1000) : t('common.none')}</td><td><Reason code={p.reason} /></td></tr>)}</tbody></table></div>
    {rows.length > n ? <button type="button" data-testid="periods-more" onClick={() => setN(n + 100)}>{t('signal.periods_more', { n: rows.length - n })}</button> : null}</>;
}
// the last n days up to the newest row, newest first, with the days that have no row shown as such (not skipped)
function dailyRows(rows, n = 31) {
  if (!rows.length) return [];
  const by = new Map(rows.map(r => [r.local_date, r]));
  const last = rows[rows.length - 1].local_date;
  let d = last; const days = [d];
  while (days.length < n) { d = new Date(Date.parse(`${d}T00:00:00Z`) - 864e5).toISOString().slice(0, 10); if (d < rows[0].local_date) break; days.push(d); }
  return days.map(x => by.get(x) || { local_date: x, missing: true });
}
const num = v => (v == null ? t('common.none') : String(Math.round(v * 1000) / 1000));

export function Signal({ id, query = {}, me = { role: 'viewer' } }) {
  const maint = useMaint(); const [quick, setQuick] = useState(false); const [acted, setActed] = useState(null); const lastAct = useRef(0);   // (the newest click answered, also when its words are gone again)
  const can = me.role === 'admin' || me.role === 'operator';
  // a window fixed in the address (from an alert): shown as it is, not refreshed; otherwise a range that slides with now
  const fixed = useMemo(() => fixedWindow(query, Date.now()), [query.from, query.to]);   // eslint-disable-line react-hooks/exhaustive-deps
  const fx = fixed && !fixed.bad ? fixed : null;
  const range = fx ? null : rangeOf(query);
  const win = useWindow(id, range, fx);
  const chg = useChanges(id, range, fx);
  const off = win.series && win.series.meta.signal;   // a signal that is switched off is not in the list; the series still knows it
  const sig = useApi('/api/v1/signals', 10000);
  const daily = useApi(`/api/v1/signals/${id}/daily`, 0);
  const r = sig.data && sig.data.find(x => String(x.id) === String(id));
  // the daily values say their own unit; when the signal has another one by now they are read again — once for each
  // unit the signal is seen with, whichever of the two answers came last
  const unit = daily.data && daily.data.length ? daily.data[0].unit : null; const now = r || off; const unitNow = now ? now.unit || null : undefined;
  const askedFor = useRef(undefined);
  useEffect(() => { askedFor.current = undefined; }, [id, unitNow]);
  useEffect(() => { if (unitNow === undefined || !daily.data || !daily.data.length || (unit || null) === unitNow || askedFor.current === unitNow) return; askedFor.current = unitNow; daily.reload(); }, [id, unitNow, daily.data]);   // eslint-disable-line react-hooks/exhaustive-deps
  // the windows running over it. What was done to one is said while it is about what runs now: a longer end while that window
  // does, an end until another window begins
  const over = r && maint.data ? maint.data.windows.filter(x => x.phase === 'active' && applies(x, { ...r, services: r.services.map(g => g.id) })) : [];
  const gone = !!acted && !!r && !!maint.data && (acted.kind === 'end' ? over.some(x => x.id !== acted.id) : !over.some(x => x.id === acted.id));
  useEffect(() => { if (gone) setActed(null); }, [gone]);
  const past = <p><a href={href(['alerts'], { tab: 'history', signal_id: id })} data-testid="signal-past">{t('signal.past_alerts')}</a></p>;
  return <Page title={t('page.signal', { name: r ? r.name : off ? off.name : id })}>
    <p><a href={href(['signals'])}>{t('signal.back')}</a></p>
    {sig.error && !sig.data ? <p className="err" role="alert">{t('common.failed')}</p> : sig.data && !r && off ? <section className="widget" data-testid="signal-head">
      <p><b>{off.name}</b> · {t('signal.meta', { category: off.category_name || off.category, target: off.target })}</p><p data-testid="signal-off">{t('signal.off')}</p>{past}</section>
      : sig.data && !r && win.missing ? <p className="err" role="alert">{t('signal.notfound', { id })}</p> : sig.data && !r && win.seriesError ? <p className="err" role="alert">{t('common.failed')}</p> : !r ? <Loading /> : <section className="widget" data-testid="signal-head">
      <p><StateBadge state={r.state} grayKind={r.gray_kind} /> <b>{r.name}</b> · {r.category_name || r.category} · <a href={href(['systems', r.target_id])} data-testid="signal-system">{t('page.system', { name: r.target })}</a>{r.instance ? ` · ${t('signal.instance', { v: r.instance })}` : ''}{r.services.length && !isPlatform(r) ? <> · {t('signals.service')} {r.services.map((g, i) => <span key={g.id}>{i ? ', ' : null}<a href={href(['services', g.id])}>{g.name}</a></span>)}</> : null}</p>
      <p data-testid="signal-now">{t(r.value_current || r.last_value == null ? 'col.value' : 'signal.last_good')} {r.last_value == null ? t('common.none') : <Value v={r.last_value} unit={r.unit} />} · {t('col.reason')} {r.last_reason_code ? <Reason code={r.last_reason_code} full /> : t('common.none')} · {t('col.last_sample')} {full(r.last_sample_utc)}</p>
      {r.hold_kind && <p data-testid="signal-hold">{r.hold_kind === 'maintenance' ? t('signal.held_maintenance', { name: r.maintenance_window ? windowName(r.maintenance_window) : '' }) : t('signal.held')}
        {' · '}{t('signal.raw_state')} <StateBadge state={r.raw_state || 'gray'} grayKind={r.raw_state === 'gray' || !r.raw_state ? 'unknown' : null} /></p>}
      {(() => {   // every running window that covers it, as the maintenance snapshot has them: when the cover ends, and ending it when it is one window of this signal alone
        const ws = r.hold_kind === 'maintenance' ? over : [];
        const said = acted && (acted.kind === 'end' ? !ws.length : ws.some(x => x.id === acted.id)) ? <span className="ok" data-testid="signal-acted" role="status">{acted.text} {t('mw.next_cycle')}</span> : null;
        if (!ws.length) return said ? <p>{said}</p> : null;
        const endless = ws.some(x => x.current.endless); const last = ws.map(x => x.current.end_utc).sort().pop(); const own = ws.length === 1 && ws[0].scope === 'signal' ? ws[0] : null;
        return <p data-testid="signal-window">{endless ? t('mw.endless') : t('mw.until_short', { until: until(last) })}{ws.length > 1 ? ` ${t('mw.several', { n: ws.length })}` : !own ? ` ${t('mw.wider', { n: ws[0].signals })}` : ''}
          {' '}{own ? <WindowActions key={own.id} w={own} onActed={(text, kind, w, nth) => { if (nth > lastAct.current) { lastAct.current = nth; setActed({ text, kind, id: w.id }); } }} /> : null} <a href={href(['maintenance'])}>{t('nav.maintenance')}</a>{said ? <> · {said}</> : null}</p>;
      })()}
      {can && !r.hold_kind && !(r.category === 'platform' && r.target === 'platform' && r.metric === 'self') ? <div className="no-print">{quick ? <QuickForm me={me} fixed={{ id: r.id, name: r.name, state: r.state }} /> : <button type="button" onClick={() => setQuick(true)} data-testid="signal-quick">{t('mw.start_here')}</button>}</div> : null}
      {r.alert && <p data-testid="signal-alert"><a href={href(['alerts'], { open: r.alert.id })}>{t('signal.alert', { id: r.alert.id })}</a> · {t(`alerts.kind.${r.alert.severity === 'unknown' ? 'unknown' : 'red'}`)} · {r.alert.status === 'ack'
        ? t(r.alert.ack_expires_utc ? 'alerts.acked_until' : 'alerts.acked_never', { by: r.alert.ack_by || '', until: until(r.alert.ack_expires_utc) }) : t('alerts.unacked')}</p>}
      {past}
    </section>}
    <section className="widget"><h2>{t('chart.title')}</h2>
      <RangeTabs id={id} range={range} />
      {fx && <p data-testid="chart-fixed">{t('chart.fixed', { from: full(fx.from), to: full(fx.to) })} <a href={href(['signals', id])} data-testid="chart-now">{t('chart.to_now')}</a></p>}
      {fixed && fixed.bad && <p className="warn" data-testid="chart-fixed-bad">{t('chart.fixed_bad')}</p>}
      <SignalChart win={win} range={range} changes={chg.data} changesFailed={!!chg.error} />
    </section>
    <section className="widget"><h2>{t('signal.periods')}</h2>
      <Periods win={win} sliding={!fx} />
    </section>
    <section className="widget"><h2>{t('signal.daily')}</h2>
      {displayTz() !== 'Asia/Seoul' && <p className="muted">{t('signal.tz_note', { tz: displayTz() })}</p>}
      {daily.error && !daily.data ? <p className="err" role="alert">{t('common.failed')}</p> : !daily.data ? <Loading /> : !daily.data.length ? <p>{t('signal.daily_none')}</p> : (() => { const rows = dailyRows(daily.data); return <div className="scroll"><table data-testid="daily">
        <caption>{t('signal.daily_caption', { n: rows.length })}{unit ? ` · ${t('signal.daily_unit', { unit })}` : ''}</caption>
        <thead><tr>{['date', 'min', 'avg', 'max', 'count', 'target_fail', 'collector_fail'].map(c => <th key={c} scope="col">{t(`col.${c}`)}</th>)}</tr></thead>
        <tbody>{rows.map(d => <tr key={d.local_date} data-missing={d.missing ? 'true' : undefined}><th scope="row" className="nw">{d.local_date}</th>
          {d.missing ? <td colSpan={6}>{t('signal.no_data_day')}</td> : <>
            <td>{num(d.min_value)}</td><td>{d.avg_value == null && d.count ? t('signal.fail_only') : num(d.avg_value)}</td><td>{num(d.max_value)}</td>
            <td>{d.count}</td><td>{d.target_fail_count}</td><td>{d.collector_fail_count}</td></>}</tr>)}</tbody></table></div>; })()}
    </section>
  </Page>;
}

export const ADMIN_TABS = ['targets', 'sources', 'signals', 'policies', 'service_groups', 'service_targets', 'maintenance', 'channels', 'boards', 'users', 'settings', 'audit', 'diagnostics'];
export function Admin({ tab, query = {} }) {
  return <Page title={t('page.admin', { tab: t(`admin.tab.${tab}`) })}>
    <nav aria-label={t('admin.tabs')} className="tabs">{ADMIN_TABS.map(k => <a key={k} href={href(['admin', k])} aria-current={k === tab ? 'page' : undefined}>{t(`admin.tab.${k}`)}</a>)}</nav>
    {tab === 'diagnostics' ? <Diagnostics /> : tab === 'audit' ? <AuditPage query={query} /> : tab === 'settings' ? <SettingsPage /> : <AdminTab key={tab} tab={tab} />}
  </Page>;
}
// --- diagnostics (D1): the full view for this screen; 「공유용 복사」 copies the share text (safe fields only) for support
const num0 = v => (v == null ? t('common.none') : String(v));
const bytes = v => (v == null ? t('common.none') : `${Math.round(v / 1048576)} MB`);
function KV({ rows }) {
  return <table className="kv"><tbody>{rows.filter(Boolean).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}</tbody></table>;
}
// the last log events, newest first: fifty, then more; one event name at a time when asked
function Events({ list }) {
  const [name, setName] = useState(''); const [n, setN] = useState(50);
  const names = [...new Set(list.map(e => e.event))].sort();
  const rows = list.filter(e => !name || e.event === name).reverse();
  return <><div className="filters"><label>{t('diag.ev.filter')} <select value={name} onChange={e => { setName(e.target.value); setN(50); }} data-testid="diag-ev-filter"><option value="">{t('common.all')}</option>
    {name && !names.includes(name) ? <option value={name}>{name}</option> : null}{names.map(k => <option key={k} value={k}>{k}</option>)}</select></label><span className="muted">{t('diag.ev.count', { n: rows.length })}</span></div>
    <div className="scroll"><table data-testid="diag-events"><tbody>{rows.slice(0, n).map((ev, i) => <tr key={i}><td className="nw">{full(ev.at)}</td><td><code>{ev.event}</code></td><td className="json"><code>{JSON.stringify(Object.fromEntries(Object.entries(ev).filter(([k]) => k !== 'at' && k !== 'event')))}</code></td></tr>)}</tbody></table></div>
    {rows.length > n ? <button type="button" data-testid="diag-ev-more" onClick={() => setN(n + 100)}>{t('diag.ev.more', { n: rows.length - n })}</button> : null}</>;
}
const line = v => flat(v, t('diag.empty'));
function Diagnostics() {
  const d = useApi('/api/v1/admin/diagnostics', 0);
  const [msg, setMsg] = useState(null); const [probes, setProbes] = useState({}); const [busy, setBusy] = useState(null);
  // what was asked for here ends with the page: a collection may take two minutes, and nobody waits for it any more
  const gone = useRef(null);
  useEffect(() => { const c = new AbortController(); gone.current = c; return () => c.abort(); }, []);
  const ask = (path, opts) => api(`/api/v1/admin/diagnostics/${path}`, { signal: gone.current.signal, ...opts });
  const left = () => gone.current.signal.aborted;
  const copy = async () => {
    try {
      const text = await (await ask('share', { raw: 'blob' })).data.text();
      let done = true; try { await navigator.clipboard.writeText(text); } catch { done = false; }
      if (left()) return;
      setMsg({ err: false, text: t(done ? 'diag.copied' : 'diag.copy_manual') }); if (!done) setProbes(p => ({ ...p, share: text }));
    } catch (e) { if (!left()) setMsg({ err: true, text: e.message }); }
  };
  const probe = async id => {
    setBusy(id);
    setProbes(p => ({ ...p, [id]: null }));
    try {
      const r = await ask(`sources/${id}/probe`, { method: 'POST', body: '{}', timeoutMs: 130000 });   // a source may take 120 s
      if (!left()) setProbes(p => ({ ...p, [id]: r }));
    } catch (e) { if (!left()) setProbes(p => ({ ...p, [id]: { error: e.message } })); } finally { if (!left()) setBusy(null); }
  };
  // D2: the PowerShell host check runs only when asked (a security product may watch it); its result stays on the server
  const hostCheck = async () => {
    setBusy('host');
    try { await ask('host-check', { method: 'POST', body: '{}', timeoutMs: 60000 }); if (!left()) { d.reload(); setMsg(null); } }
    catch (err) { if (!left()) setMsg({ err: true, text: err.message }); } finally { if (!left()) setBusy(null); }
  };
  if (d.error && !d.data) return <p className="err" role="alert">{t('common.failed')}</p>;
  if (!d.data) return <Loading />;
  const x = d.data; const db = x.db || {}; const e = x.engine || {}; const h = x.host || null;
  return <div data-testid="diagnostics">
    <div className="row"><button type="button" onClick={copy}>{t('diag.copy')}</button><button type="button" onClick={() => d.reload()}>{t('diag.reload')}</button></div>
    <p className="muted">{t('diag.copy_hint')}</p>
    <div role="status">{msg && !msg.err ? <p className="ok">{msg.text}</p> : null}</div><div role="alert">{msg && msg.err ? <p className="err">{msg.text}</p> : null}</div>
    {probes.share && <label className="block">{t('diag.share_text')}<textarea readOnly value={probes.share} /></label>}
    <section className="widget" data-testid="site-check"><h2>{t('diag.site_check')}</h2>
      <p className="muted">{t('diag.site_check_hint')}</p>
      {h && h.platform === 'windows' && <div className="row"><button type="button" disabled={busy != null} onClick={hostCheck}>{busy === 'host' ? t('diag.host_checking') : t('diag.host_check')}</button>
        <span className="muted">{h.ps ? t('diag.host_checked_at', { at: full(h.checked_utc) }) : t('diag.host_never')}</span></div>}
      {(x.verdict || []).length === 0 ? <p className="ok">{t('diag.verdict_none')}</p> : <ul className="verdict">{x.verdict.map(v => <li key={v.code} data-level={v.level}>
        <strong className={v.level === 'fail' ? 'err' : v.level === 'warn' ? 'warn' : 'muted'}>{t(`diag.level.${v.level}`)}</strong> <code>{v.code}</code> — {t(`verdict.${v.code}`)}</li>)}</ul>}
      <KV rows={[
        h && [t('diag.host'), `${h.platform} · ${h.os_tz || '-'} · ${t('diag.session')} ${h.ps && h.ps.session_id != null ? h.ps.session_id : h.session}${h.motw_zone != null ? ` · MOTW ${h.motw_zone}` : ''}`],
        h && h.ps && ['PowerShell', `${h.ps.run} · ${h.ps.ps_language || '-'} · ${h.ps.integrity} · ${h.ps.ms} ms`],
        h && h.ps && ['DPAPI', `CurrentUser ${h.ps.dpapi_current_user} · LocalMachine ${h.ps.dpapi_local_machine}`],
        h && h.exe_sha256 && ['SHA-256', <code key="h">{h.exe_sha256}</code>],
        db.ops && [t('diag.db_ops'), line(db.ops)],
        e.perf && [t('diag.write_path'), line(e.perf)],
        x.perf_db && [t('diag.cycle_24h'), line(x.perf_db)],
        x.finalize && [t('diag.finalize'), line({ ...x.finalize, ...(x.maintenance || {}) })],
      ]} />
    </section>
    <section className="widget"><h2>{t('diag.app')}</h2><KV rows={[[t('diag.version'), `${x.app.version} · ${x.app.commit}${x.app.dirty ? ' (dirty)' : ''}`], [t('diag.built'), full(x.app.built_utc)],
      ['Node · OS', `${x.app.node} · ${x.app.os}`], [t('diag.uptime'), dur(x.app.uptime_s)], [t('diag.restarts'), num0(x.app.restart_count)],
      [t('diag.bind'), `${x.config.bind} :${x.config.port}`], [t('diag.log_dir'), x.config.log_dir_state ? `${x.config.log_dir} · ${x.config.log_dir_state.writable ? t('diag.writable') : t('diag.not_writable')} · ${bytes(x.config.log_dir_state.free_bytes)}` : null],
      [t('diag.tls'), x.config.tls ? `${t(`diag.tls_${x.config.tls.mode}`)}${x.config.tls.cert ? ` · ${t('diag.cert', { until: full(x.config.tls.cert.not_after), days: x.config.tls.cert.days_left, names: [...(x.config.tls.cert.dns || []), ...(x.config.tls.cert.ips || [])].join(', ') || t('common.none') })}` : ''}` : null],
      [t('diag.directory'), x.config.directory ? t(`diag.directory_${x.config.directory.state}`, { n: x.config.directory.servers || 0, reason: x.config.directory.reason || '-' }) : null],
      [t('diag.settings'), x.config.env_file ? (x.config.env_file.error ? t('diag.settings_error', { reason: x.config.env_file.reason, line: x.config.env_file.line || '-' }) : t(`diag.settings_${x.config.env_file.source}`, { n: x.config.env_file.names, shadowed: (x.config.env_file.shadowed || []).join(' ') || t('common.none') })) : null],
      [t('diag.secrets'), x.config.secrets ? t(`diag.secrets_${x.config.secrets.source}`, { n: x.config.secrets.count, shadowed: (x.config.secrets.shadowed || []).join(' ') || t('common.none') }) : null],
      [t('diag.env_missing'), Object.entries(x.config.env).filter(([, v]) => !v).map(([k]) => k).join(' ') || t('common.none')]]} /></section>
    <section className="widget"><h2>{t('diag.db')}</h2>{db.error ? <p className="err">{db.error}</p> : <KV rows={[[t('diag.db_version'), `${db.version} (${db.edition})`],
      [t('diag.db_rtt'), `${db.rtt_ms} ms`], [t('diag.clock_skew'), `${db.clock_skew_ms} ms`], [t('diag.db_size'), `${bytes(db.data_bytes)}${db.express_used_pct != null ? ` · Express ${db.express_used_pct}%` : ''}`],
      [t('diag.schema'), line(db.schema)], [t('diag.access'), line({ powers: db.powers, ...db.access })], [t('diag.rows'), line(db.rows)]]} />}</section>
    {x.engine && <section className="widget"><h2>{t('diag.engine')}</h2><KV rows={[[t('diag.health'), line(e.health)], [t('diag.heartbeat_age'), num0(e.heartbeat_age_s)],
      [t('diag.queue'), `${num0(e.in_flight)} / ${num0(e.pending)}`], [t('diag.lock'), line(e.lock)], [t('diag.signals'), line(x.signals)], [t('diag.alerts'), line(x.alerts)]]} /></section>}
    <section className="widget"><h2>{t('diag.sources')}</h2><div className="scroll"><table data-testid="diag-sources"><thead><tr>
      {['id', 'type', 'name', 'stats', 'probe'].map(c => <th key={c} scope="col">{t(`diag.col.${c}`)}</th>)}</tr></thead><tbody>
      {(x.sources || []).map(s => { const st = s.stats; const p = probes[s.id]; return <tr key={s.id}><td>{s.id}</td><td>{s.type}{s.enabled ? '' : ` (${t('diag.off')})`}</td><td>{s.name}<br /><span className="muted">{s.host || ''}</span></td>
        <td>{st ? t('diag.stats', { runs: st.runs, fails: st.fails, last: st.last_reason || st.last_quality || '-', ms: st.last_ms ?? '-' }) : s.unsupported ? t('reason.source_unsupported') : t('common.none')}</td>
        <td><button type="button" disabled={busy != null} onClick={() => probe(s.id)}>{t('diag.probe')}</button>
          {p && <div data-testid={`probe-${s.id}`}><ProbeResult r={p} /></div>}</td></tr>; })}
    </tbody></table></div></section>
    <section className="widget"><h2>{t('diag.events')}</h2><Events list={x.events || []} /></section>
  </div>;
}
