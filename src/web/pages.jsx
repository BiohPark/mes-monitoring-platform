// Screens behind the routes: signal list (filters in the URL), signal detail, alerts (read-only), administration.
import { useEffect, useRef, useState } from 'react';
import { t } from './strings';
import { api, useApi, go, href, full, dur, displayTz } from './lib';
import { Page, StateBadge, stateKey, Loading } from './ui';
import { SignalTable } from './board';
import { useWindow, rangeOf, RangeTabs, SignalChart } from './signal';

const STATES = ['red', 'amber', 'green', 'gray', 'hold'];

export function Signals({ query }) {
  const s = useApi('/api/v1/signals', 10000);
  const set = (k, v) => go(href(['signals'], { ...query, [k]: v }), { replace: true });   // a filter is not a new page
  const rows = s.data || [];
  const cats = [...new Set(rows.map(r => r.category))].sort();
  const q = (query.q || '').toLowerCase();
  const svcs = [...new Map(rows.filter(r => r.service_group_id != null).map(r => [String(r.service_group_id), r.service_group])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const shown = rows.filter(r => (!query.state || stateKey(r.state, r.gray_kind) === query.state) && (!query.cat || r.category === query.cat)
    && (!query.svc || (query.svc === 'none' ? r.service_group_id == null : String(r.service_group_id) === query.svc))
    && (!q || `${r.name} ${r.target}`.toLowerCase().includes(q)));
  return <Page title={t('page.signals')}>
    <form className="filters" role="search" aria-label={t('signals.filter')} onSubmit={e => e.preventDefault()}>
      <label>{t('signals.state')} <select value={query.state || ''} onChange={e => set('state', e.target.value)}>
        <option value="">{t('common.all')}</option>{STATES.map(x => <option key={x} value={x}>{t(`state.${x}`)}</option>)}</select></label>
      <label>{t('signals.category')} <select value={query.cat || ''} onChange={e => set('cat', e.target.value)}>
        <option value="">{t('common.all')}</option>{cats.map(c => <option key={c} value={c}>{c}</option>)}</select></label>
      <label>{t('signals.service')} <select value={query.svc || ''} onChange={e => set('svc', e.target.value)} data-testid="svc-filter">
        <option value="">{t('common.all')}</option>{svcs.map(([k, n]) => <option key={k} value={k}>{n}</option>)}<option value="none">{t('signals.no_service')}</option></select></label>
      <label>{t('signals.q')} <input type="search" value={query.q || ''} onChange={e => set('q', e.target.value)} /></label>
    </form>
    {s.error && !s.data ? <p className="err" role="alert">{t('common.failed')}</p> : !s.data ? <Loading /> : <>
      <p role="status" className="muted" data-testid="signals-count">{t('signals.caption', { shown: shown.length, total: rows.length })}</p>
      {shown.length ? <SignalTable rows={shown} /> : <p>{t('signals.none')}</p>}
    </>}
  </Page>;
}

// state periods from the latest transitions (at most 200, oldest first). The time before the first one is known only when
// fewer than 200 came back (it is the first transition's from_state); otherwise it is shown as "history not available".
function periods(trs) {
  const asc = [...trs].sort((a, b) => (a.at_utc < b.at_utc ? -1 : a.at_utc > b.at_utc ? 1 : a.id - b.id));
  const out = asc.map((x, i) => ({ key: x.id, state: x.to_state, grayKind: x.gray_kind, from: x.at_utc, to: asc[i + 1] ? asc[i + 1].at_utc : null, reason: x.reason_code }));
  if (asc.length >= 200) out.unshift({ key: 'cut', cut: true, to: asc[0].at_utc });
  else if (asc.length && asc[0].from_state) out.unshift({ key: 'start', state: asc[0].from_state, from: null, to: asc[0].at_utc });
  return out.reverse();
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

export function Signal({ id, query = {} }) {
  const range = rangeOf(query);
  const win = useWindow(id, range);
  const off = win.series && win.series.meta.signal;   // a signal that is switched off is not in the list; the series still knows it
  const sig = useApi('/api/v1/signals', 10000);
  const tr = useApi(`/api/v1/signals/${id}/transitions`, 30000);
  const daily = useApi(`/api/v1/signals/${id}/daily`, 0);
  const r = sig.data && sig.data.find(x => String(x.id) === String(id));
  const nowIso = new Date().toISOString();
  return <Page title={t('page.signal', { name: r ? r.name : off ? off.name : id })}>
    <p><a href={href(['signals'])}>{t('signal.back')}</a></p>
    {sig.error && !sig.data ? <p className="err" role="alert">{t('common.failed')}</p> : sig.data && !r && off ? <section className="widget" data-testid="signal-head">
      <p><b>{off.name}</b> · {t('signal.meta', { category: off.category, target: off.target })}</p><p data-testid="signal-off">{t('signal.off')}</p></section>
      : sig.data && !r && win.missing ? <p className="err" role="alert">{t('signal.notfound', { id })}</p> : sig.data && !r && win.seriesError ? <p className="err" role="alert">{t('common.failed')}</p> : !r ? <Loading /> : <section className="widget" data-testid="signal-head">
      <p><StateBadge state={r.state} grayKind={r.gray_kind} /> <b>{r.name}</b> · {t('signal.meta', { category: r.category, target: r.target })}</p>
      <p>{t('col.value')} {r.last_value ?? t('common.none')} · {t('col.reason')} <code>{r.last_reason_code || t('common.none')}</code> · {t('col.last_sample')} {full(r.last_sample_utc)}</p>
      {r.hold_kind && <p data-testid="signal-hold">{r.hold_kind === 'maintenance' ? t('signal.held_maintenance', { name: r.maintenance_window ? r.maintenance_window.name : '' }) : t('signal.held')}
        {' · '}{t('signal.raw_state')} <StateBadge state={r.raw_state || 'gray'} grayKind={r.raw_state === 'gray' || !r.raw_state ? 'unknown' : null} /></p>}
    </section>}
    <section className="widget"><h2>{t('chart.title')}</h2>
      <RangeTabs id={id} range={range} />
      <SignalChart win={win} range={range} />
    </section>
    <section className="widget"><h2>{t('signal.periods')}</h2>
      {tr.error && !tr.data ? <p className="err" role="alert">{t('common.failed')}</p> : !tr.data ? <Loading /> : <table data-testid="periods"><caption>{t('signal.periods_caption')}</caption>
        <thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.from')}</th><th scope="col">{t('col.to')}</th><th scope="col">{t('col.duration')}</th><th scope="col">{t('col.reason')}</th></tr></thead>
        <tbody>{periods(tr.data).map(p => <tr key={p.key} data-cut={p.cut ? 'true' : undefined}>
          <td>{p.cut ? t('signal.history_cut') : <StateBadge state={p.state} grayKind={p.grayKind} />}</td>
          <td>{p.from ? full(p.from) : t('signal.history_start')}</td><td>{p.to ? full(p.to) : t('signal.now')}</td>
          <td>{p.from ? dur((Date.parse(p.to || nowIso) - Date.parse(p.from)) / 1000) : t('common.none')}</td><td><code>{p.reason || ''}</code></td></tr>)}</tbody></table>}
    </section>
    <section className="widget"><h2>{t('signal.daily')}</h2>
      {displayTz() !== 'Asia/Seoul' && <p className="muted">{t('signal.tz_note', { tz: displayTz() })}</p>}
      {daily.error && !daily.data ? <p className="err" role="alert">{t('common.failed')}</p> : !daily.data ? <Loading /> : !daily.data.length ? <p>{t('signal.daily_none')}</p> : (() => { const rows = dailyRows(daily.data); return <table data-testid="daily">
        <caption>{t('signal.daily_caption', { n: rows.length })}</caption>
        <thead><tr>{['date', 'min', 'avg', 'max', 'count', 'target_fail', 'collector_fail'].map(c => <th key={c} scope="col">{t(`col.${c}`)}</th>)}</tr></thead>
        <tbody>{rows.map(d => <tr key={d.local_date} data-missing={d.missing ? 'true' : undefined}><th scope="row">{d.local_date}</th>
          {d.missing ? <td colSpan={6}>{t('signal.no_data_day')}</td> : <>
            <td>{num(d.min_value)}</td><td>{d.avg_value == null && d.count ? t('signal.fail_only') : num(d.avg_value)}</td><td>{num(d.max_value)}</td>
            <td>{d.count}</td><td>{d.target_fail_count}</td><td>{d.collector_fail_count}</td></>}</tr>)}</tbody></table>; })()}
    </section>
  </Page>;
}

export function Alerts({ query }) {
  const a = useApi('/api/v1/alerts', 10000);
  const s = useApi('/api/v1/signals', 30000);
  const names = new Map((s.data || []).map(r => [r.id, r.name]));
  const status = query.status === 'all' ? 'all' : 'open';
  const rows = (a.data || []).filter(x => status === 'all' || x.status !== 'resolved');
  return <Page title={t('page.alerts')}>
    <nav aria-label={t('alerts.status')} className="tabs">{['open', 'all'].map(k => <a key={k} href={href(['alerts'], { status: k === 'open' ? '' : k })} aria-current={status === k ? 'page' : undefined}>{t(`alerts.${k}`)}</a>)}</nav>
    {a.error && !a.data ? <p className="err" role="alert">{t('common.failed')}</p> : !a.data ? <Loading /> : !rows.length ? <p>{t('alerts.none')}</p> : <div className="scroll"><table data-testid="alerts">
      <caption>{t('alerts.caption', { n: rows.length })}</caption>
      <thead><tr>{['status', 'signal', 'reason', 'opened', 'ack', 'resolved', 'notify'].map(c => <th key={c} scope="col">{t(`col.${c}`)}</th>)}</tr></thead>
      <tbody>{rows.map(x => <tr key={x.id}><td>{t(`alert.${x.status}`)}</td><td><a href={href(['signals', String(x.signal_id)])}>{names.get(x.signal_id) || x.signal_id}</a></td>
        <td><code>{x.reason_code}</code></td><td>{full(x.opened_utc)}</td><td>{x.ack_utc ? `${full(x.ack_utc)} ${x.ack_by || ''}` : ''}</td><td>{x.resolved_utc ? full(x.resolved_utc) : ''}</td><td>{x.notify_count}</td></tr>)}</tbody></table></div>}
  </Page>;
}

export const ADMIN_TABS = ['targets', 'sources', 'signals', 'policies', 'service_groups', 'maintenance', 'channels', 'boards', 'users', 'diagnostics'];
export function Admin({ tab }) {
  return <Page title={t('page.admin', { tab: t(`admin.tab.${tab}`) })}>
    <nav aria-label={t('admin.tabs')} className="tabs">{ADMIN_TABS.map(k => <a key={k} href={href(['admin', k])} aria-current={k === tab ? 'page' : undefined}>{t(`admin.tab.${k}`)}</a>)}</nav>
    {tab === 'diagnostics' ? <Diagnostics /> : <AdminTab key={tab} tab={tab} />}
  </Page>;
}
function AdminTab({ tab }) {
  const r = useApi(`/api/v1/admin/${tab}`, 0);
  const [text, setText] = useState('{}'); const [editKey, setEditKey] = useState(null); const [msg, setMsg] = useState(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => { if (r.error) setMsg({ err: true, text: r.error.message }); }, [r.error]);
  const rows = r.data || [];
  const keyOf = x => (tab === 'boards' ? x.uid : x.id);
  const save = async () => {
    let body;
    try { body = JSON.parse(text); } catch { setMsg({ err: true, text: t('admin.bad_json') }); return; }
    try {
      await api(editKey == null ? `/api/v1/admin/${tab}` : `/api/v1/admin/${tab}/${encodeURIComponent(editKey)}`, { method: editKey == null ? 'POST' : 'PUT', body: JSON.stringify(body) });
      if (mounted.current) { setMsg({ err: false, text: t('admin.saved') }); r.reload(); }   // left the tab while saving: nothing more to do
    } catch (e) { if (mounted.current) setMsg({ err: true, text: e.message }); }
  };
  const cols = rows[0] ? Object.keys(rows[0]).filter(k => !/json$/.test(k)).slice(0, 8) : [];
  return <div className="admin" data-testid={`admin-${tab}`}>
    <section className="widget">{!r.data ? <Loading /> : <table><thead><tr>{cols.map(c => <th key={c} scope="col">{c}</th>)}<th scope="col"><span className="sr-only">{t('admin.edit')}</span></th></tr></thead><tbody>
      {rows.map(x => <tr key={keyOf(x)}>{cols.map(c => <td key={c}>{String(x[c] ?? '')}</td>)}<td><button type="button" aria-label={t('admin.editing', { k: x.login || x.name || x.uid || x.id })} onClick={() => { setEditKey(keyOf(x)); const { id, uid, ...rest } = x; setText(JSON.stringify(tab === 'boards' ? x : rest, null, 2)); setMsg(null); }}>{t('admin.edit')}</button></td></tr>)}
    </tbody></table>}</section>
    <section className="widget">
      <h2>{editKey == null ? t('admin.new') : t('admin.editing', { k: editKey })} — {t('admin.hint')}</h2>
      <label className="block">{t('admin.json')}<textarea value={text} onChange={e => setText(e.target.value)} spellCheck={false} /></label>
      <div className="row"><button type="button" onClick={save}>{t('admin.save')}</button><button type="button" onClick={() => { setEditKey(null); setText('{}'); setMsg(null); }}>{t('admin.reset')}</button></div>
      <div role="status">{msg && !msg.err ? <p className="ok">{msg.text}</p> : null}</div>
      <div role="alert">{msg && msg.err ? <p className="err">{msg.text}</p> : null}</div>
    </section>
  </div>;
}

// --- diagnostics (D1): the full view for this screen; 「공유용 복사」 copies the share text (safe fields only) for support
const num0 = v => (v == null ? t('common.none') : String(v));
const bytes = v => (v == null ? t('common.none') : `${Math.round(v / 1048576)} MB`);
function KV({ rows }) {
  return <table className="kv"><tbody>{rows.filter(Boolean).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}</tbody></table>;
}
function Diagnostics() {
  const d = useApi('/api/v1/admin/diagnostics', 0);
  const [msg, setMsg] = useState(null); const [probes, setProbes] = useState({}); const [busy, setBusy] = useState(null);
  const copy = async () => {
    try {
      const r = await fetch('/api/v1/admin/diagnostics/share', { credentials: 'same-origin' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      try { await navigator.clipboard.writeText(text); setMsg({ err: false, text: t('diag.copied') }); } catch { setMsg({ err: false, text: t('diag.copy_manual') }); setProbes(p => ({ ...p, share: text })); }
    } catch (e) { setMsg({ err: true, text: e.message }); }
  };
  const probe = async id => {
    setBusy(id);
    const run = confirm => api(`/api/v1/admin/diagnostics/sources/${id}/probe`, { method: 'POST', body: JSON.stringify({ confirm }), timeoutMs: 130000 });   // a source may take 120 s
    try { setProbes(p => ({ ...p, [id]: null })); const r = await run(false); setProbes(p => ({ ...p, [id]: r })); }
    catch (e) {
      if (e.status === 409 && e.body && e.body.error === 'confirm_required' && window.confirm(t('diag.confirm_post', { method: e.body.method }))) {
        try { const r = await run(e.body.confirm); setProbes(p => ({ ...p, [id]: r })); } catch (e2) { setProbes(p => ({ ...p, [id]: { error: e2.message } })); }
      } else setProbes(p => ({ ...p, [id]: { error: e.message } }));
    } finally { setBusy(null); }
  };
  // D2: the PowerShell host check runs only when asked (a security product may watch it); its result stays on the server
  const hostCheck = async () => {
    setBusy('host');
    try { await api('/api/v1/admin/diagnostics/host-check', { method: 'POST', body: '{}', timeoutMs: 60000 }); d.reload(); setMsg(null); }
    catch (err) { setMsg({ err: true, text: err.message }); } finally { setBusy(null); }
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
        db.ops && [t('diag.db_ops'), JSON.stringify(db.ops)],
        e.perf && [t('diag.write_path'), JSON.stringify(e.perf)],
        x.perf_db && [t('diag.cycle_24h'), JSON.stringify(x.perf_db)],
        x.finalize && [t('diag.finalize'), JSON.stringify({ ...x.finalize, ...(x.maintenance || {}) })],
      ]} />
    </section>
    <section className="widget"><h2>{t('diag.app')}</h2><KV rows={[[t('diag.version'), `${x.app.version} · ${x.app.commit}${x.app.dirty ? ' (dirty)' : ''}`], [t('diag.built'), full(x.app.built_utc)],
      ['Node · OS', `${x.app.node} · ${x.app.os}`], [t('diag.uptime'), dur(x.app.uptime_s)], [t('diag.restarts'), num0(x.app.restart_count)],
      [t('diag.bind'), `${x.config.bind} :${x.config.port}`], [t('diag.log_dir'), x.config.log_dir_state ? `${x.config.log_dir} · ${x.config.log_dir_state.writable ? t('diag.writable') : t('diag.not_writable')} · ${bytes(x.config.log_dir_state.free_bytes)}` : null],
      [t('diag.env_missing'), Object.entries(x.config.env).filter(([, v]) => !v).map(([k]) => k).join(' ') || t('common.none')]]} /></section>
    <section className="widget"><h2>{t('diag.db')}</h2>{db.error ? <p className="err">{db.error}</p> : <KV rows={[[t('diag.db_version'), `${db.version} (${db.edition})`],
      [t('diag.db_rtt'), `${db.rtt_ms} ms`], [t('diag.clock_skew'), `${db.clock_skew_ms} ms`], [t('diag.db_size'), `${bytes(db.data_bytes)}${db.express_used_pct != null ? ` · Express ${db.express_used_pct}%` : ''}`],
      [t('diag.schema'), JSON.stringify(db.schema)], [t('diag.access'), JSON.stringify({ powers: db.powers, ...db.access })], [t('diag.rows'), JSON.stringify(db.rows)]]} />}</section>
    {x.engine && <section className="widget"><h2>{t('diag.engine')}</h2><KV rows={[[t('diag.health'), JSON.stringify(e.health)], [t('diag.heartbeat_age'), num0(e.heartbeat_age_s)],
      [t('diag.queue'), `${num0(e.in_flight)} / ${num0(e.pending)}`], [t('diag.lock'), JSON.stringify(e.lock)], [t('diag.signals'), JSON.stringify(x.signals)], [t('diag.alerts'), JSON.stringify(x.alerts)]]} /></section>}
    <section className="widget"><h2>{t('diag.sources')}</h2><div className="scroll"><table data-testid="diag-sources"><thead><tr>
      {['id', 'type', 'name', 'stats', 'probe'].map(c => <th key={c} scope="col">{t(`diag.col.${c}`)}</th>)}</tr></thead><tbody>
      {(x.sources || []).map(s => { const st = s.stats; const p = probes[s.id]; return <tr key={s.id}><td>{s.id}</td><td>{s.type}{s.enabled ? '' : ` (${t('diag.off')})`}</td><td>{s.name}<br /><span className="muted">{s.host || ''}</span></td>
        <td>{st ? t('diag.stats', { runs: st.runs, fails: st.fails, last: st.last_reason || st.last_quality || '-', ms: st.last_ms ?? '-' }) : t('common.none')}</td>
        <td><button type="button" disabled={busy != null} onClick={() => probe(s.id)}>{t('diag.probe')}</button>
          {p && <div data-testid={`probe-${s.id}`}>{p.error ? <span className="err">{p.error}</span> : p.samples.map((q, i) => <div key={i}><code>{q.metric} {q.quality}{q.reason_code ? ` ${q.reason_code}` : ''}{q.value != null ? ` = ${q.value}` : ''}</code></div>)}{p.ms != null && <span className="muted">{p.ms} ms</span>}</div>}</td></tr>; })}
    </tbody></table></div></section>
    <section className="widget"><h2>{t('diag.events')}</h2><div className="scroll"><table><tbody>{(x.events || []).slice().reverse().map((ev, i) => <tr key={i}><td>{full(ev.at)}</td><td><code>{ev.event}</code></td><td><code>{JSON.stringify(Object.fromEntries(Object.entries(ev).filter(([k]) => k !== 'at' && k !== 'event')))}</code></td></tr>)}</tbody></table></div></section>
  </div>;
}
