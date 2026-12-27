// The monthly report (U4): one page to print and file. Every number says what it is made of: availability over the
// observed time only (Green + Amber over Green + Amber + Red), observed and watched time beside it, maintenance and
// switched-off time apart, alerts as the ones opened in the month with their outcome as of the time it was made.
// A month that is not closed yet is 「잠정」; a month older than the hourly retention may have lost hours.
import { useEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { api, href, full as fullTz, dur, go, displayTz, setDisplayTz } from './lib';
import { Loading } from './ui';
import { useSummary } from './board';
import { pct as pctOf, span, availRange, monthOf } from './report.mjs';

const pct = v => pctOf(v) ?? t('report.na');
const hours = s => { const x = span(s); return !x ? t('report.na') : x.zero ? '0' : x.lt ? t('report.lt_min') : x.h ? t('report.hm', x) : t('report.m', x); };

export function MonthlyReport({ query }) {
  useSummary();   // (drawn again when the display zone arrives)
  const month = query.month || '';   // (as given: a month the server cannot read is said so, not replaced by another)
  const [st, setSt] = useState({ busy: true, data: null, error: null, month: null });
  const [signoff, setSignoff] = useState(true);
  const seq = useRef(0);
  useEffect(() => {
    const n = ++seq.current; const ctl = new AbortController();
    setSt(s => ({ ...s, busy: true, error: null }));
    api(`/api/v1/reports/monthly${month ? `?month=${encodeURIComponent(month)}` : ''}`, { signal: ctl.signal, timeoutMs: 60000 })
      .then(data => { if (n === seq.current) setSt({ busy: false, data, error: null, month }); }, error => { if (n === seq.current && !ctl.signal.aborted) setSt({ busy: false, data: null, error, month }); });
    return () => { seq.current++; ctl.abort(); };
  }, [month]);
  useEffect(() => { document.title = `${t('report.title_short')} — ${t('app.name')}`; }, []);
  const d = st.month === month ? st.data : null;
  const bySvc = useMemo(() => {
    if (!d) return [];
    const m = new Map();
    // a signal of a system several services use is a line under each of them
    for (const r of d.signals) for (const g of r.services.length ? r.services : [{ id: 0, name: '' }]) { if (!m.has(g.id)) m.set(g.id, { name: g.name, rows: [] }); m.get(g.id).rows.push(r); }
    return [...m.entries()].sort(([i, a], [j, b]) => (i === 0 ? 1 : j === 0 ? -1 : a.name.localeCompare(b.name))).map(([k, { name, rows }]) => [k, name, rows.sort((a, b) => a.target.localeCompare(b.target) || a.name.localeCompare(b.name))]);
  }, [d]);
  if (st.error && !d) return <div className="report"><h1 className="page-title" tabIndex={-1}>{t("report.title_short")}</h1><p className="err" role="alert" data-testid="report-err">{st.error.status === 400 ? t("report.bad_month") : t("common.failed")}</p></div>;
  if (!d) return <div className="report"><h1 className="page-title" tabIndex={-1}>{t('report.title_short')}</h1><Loading /></div>;
  // every time on the page in the report's own zone (the one its month was cut in)
  const full = x => { const was = displayTz(); setDisplayTz(d.display_tz); try { return fullTz(x); } finally { setDisplayTz(was); } };
  const [y, mo] = d.month.split('-');
  const tot = d.total; const range = availRange(d.signals);
  const top = d.signals.filter(r => r.seconds.red > 0).sort((a, b) => b.seconds.red - a.seconds.red).slice(0, 5);
  const none = !d.signals.length;
  const now = monthOf(d.as_of_utc, d.display_tz);   // (a new installation has nothing in last month, where the report opens)
  return <div className="report" data-testid="report">
    <div className="report-tools no-print">
      {d.prev ? <a href={href(['reports', 'monthly'], { month: d.prev })} data-testid="report-prev">{t('report.prev')}</a> : null}
      {d.next ? <a href={href(['reports', 'monthly'], { month: d.next })} data-testid="report-next">{t('report.next')}</a> : null}
      <button type="button" onClick={() => window.print()}>{t('report.print')}</button>
      <label className="check"><input type="checkbox" checked={signoff} onChange={e => setSignoff(e.target.checked)} data-testid="report-signoff-toggle" /> {t('report.signoff_on')}</label>
      {st.busy ? <span className="muted">{t('common.loading')}</span> : null}
    </div>
    <header className="report-head">
      <div>
        <h1 className="page-title" tabIndex={-1} data-testid="report-title">{t('report.title', { y, m: Number(mo) })}</h1>
        <p className="muted" data-testid="report-meta">{t('report.meta', { from: full(d.from_utc), to: full(d.to_utc), tz: d.display_tz, at: full(d.as_of_utc) })}</p>
        {d.provisional ? <p className="warn" data-testid="report-provisional"><b>{d.closed_before_utc ? t('report.provisional', { at: full(d.closed_before_utc) }) : t('report.provisional_none')}</b></p> : null}
        {d.history !== 'complete' ? <p className="warn" data-testid="report-history">{t(`report.history.${d.history}`, { from: full(d.kept_from_utc) })}</p> : null}
      </div>
      {signoff ? <table className="signoff" data-testid="report-signoff"><thead><tr>{['write', 'review', 'approve'].map(k => <th key={k} scope="col">{t(`report.sign.${k}`)}</th>)}</tr></thead><tbody><tr><td /><td /><td /></tr></tbody></table> : null}
    </header>
    {none ? <p data-testid="report-none">{t('report.none')}{d.month !== now ? <> <a href={reportHref(now)} className="no-print" data-testid="report-this-month">{t('report.this_month')}</a></> : null}</p> : <>
      <section className="report-sum" data-testid="report-sum">
        <h2>{t('report.sum')}</h2>
        <ul>
          <li>{t('report.sum.signals', { n: d.signals.length, with: range.n, red: d.signals.filter(r => r.seconds.red > 0).length })}</li>
          <li>{t('report.sum.avail', { total: pct(tot.availability), lo: pct(range.lo), hi: pct(range.hi) })}</li>
          <li>{t('report.sum.time', { obs: hours(tot.observed_s), watched: hours(tot.watched_s), cov: pct(tot.coverage), red: hours(tot.seconds.red), hold: hours(tot.seconds.hold), off: hours(tot.seconds.disabled) })}</li>
          <li data-testid="report-alerts">{t('report.sum.alerts', { n: tot.new_alerts, rec: tot.recovered_alerts, other: tot.ended_other, open: tot.still_open, carried: tot.carried_open, mttr: tot.mttr_s == null ? t('report.na') : dur(tot.mttr_s), at: full(d.as_of_utc) })}</li>
        </ul>
        {top.length ? <><h3>{t('report.top')}</h3><ol data-testid="report-top">{top.map(r => <li key={r.signal_id}>{r.target} / {r.name} · {t('report.top.line', { red: hours(r.seconds.red), obs: hours(r.observed_s), a: pct(r.availability) })}</li>)}</ol></> : <p>{t('report.top.none')}</p>}
      </section>
      <div className="scroll"><table className="report-table" data-testid="report-table">
        <thead><tr>{['signal', 'avail', 'red', 'amber', 'unknown', 'hold', 'off', 'obs', 'cov', 'alerts', 'mttr'].map(c => <th key={c} scope="col">{t(`report.col.${c}`)}</th>)}</tr></thead>
        {bySvc.map(([k, svc, rows]) => <tbody key={k}>
          <tr className="svc"><th scope="rowgroup" colSpan={11}>{svc || t('report.no_service')}</th></tr>
          {rows.map(r => <tr key={r.signal_id} data-id={r.signal_id}><th scope="row">{r.target} / {r.name}</th><td>{pct(r.availability)}</td><td>{hours(r.seconds.red)}</td><td>{hours(r.seconds.amber)}</td>
            <td>{hours(r.seconds.unknown)}</td><td>{hours(r.seconds.hold)}</td><td>{hours(r.seconds.disabled)}</td><td>{hours(r.observed_s)}</td><td>{pct(r.coverage)}</td>
            <td>{r.new_alerts}{r.carried_open ? ` (+${r.carried_open})` : ''}</td><td>{r.mttr_s == null ? t('report.na') : dur(r.mttr_s)}</td></tr>)}
        </tbody>)}
      </table></div>
      <p className="muted report-notes" data-testid="report-notes">{t('report.notes')}{d.signals.some(r => r.services.length > 1) ? ` ${t('report.notes_shared')}` : ''}{d.provisional ? ` ${t('report.notes_provisional')}` : ''}</p>
    </>}
  </div>;
}
export const reportHref = month => href(['reports', 'monthly'], month ? { month } : {});
export const toMonth = m => go(reportHref(m));
