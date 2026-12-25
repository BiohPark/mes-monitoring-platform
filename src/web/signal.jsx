// Signal detail chart (U1b): values over a sliding range, today's thresholds, the recorded state band and the time
// without samples. The arithmetic is in chart.mjs; this file is the data window and the drawing.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { api, useApi, useInterval, href, full, displayTz } from './lib';
import { FORMS } from './forms';
import { TABS, text, clip } from './changes.mjs';
import * as C from './chart.mjs';

export const RANGE_KEYS = Object.keys(C.RANGES);
export const rangeOf = q => (RANGE_KEYS.includes(q.range) ? q.range : '24h');
const iso = ms => new Date(ms).toISOString();
const num = v => (v == null ? t('common.none') : String(Math.round(v * 1000) / 1000));
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 4 });
const axisNum = v => (Math.abs(v) >= 100000 ? compact.format(v) : String(Math.round(v * 100) / 100));   // fits the left margin

// One timer computes the window and starts both requests (series, states) for it; both answers are applied together,
// each with the window it was asked for, so a picture is always drawn on its own axis. A refresh that fails keeps the
// picture and says so; a new range (or signal: the page is keyed by id) starts empty; a refusal (401, 403) empties it.
// fixed ({ from, to } in ms, from the address): that window, asked for once — no timer.
export function useWindow(id, range, fixed = null) {
  const ff = fixed ? fixed.from : null; const ft = fixed ? fixed.to : null;
  const key = fixed ? `${id}/${ff}-${ft}` : `${id}/${range}`;
  const [st, setSt] = useState({ key: null });
  const run = useRef({ ctl: null, seq: 0, busy: false });
  const load = useCallback(() => {
    const r = run.current;
    if (r.busy) return;   // the previous refresh ends by itself within the request time limit
    const w = ff != null ? { from: ff, to: ft } : C.windowOf(range, Date.now());
    const ctl = (r.ctl = new AbortController()); const n = ++r.seq; r.busy = true;
    const qs = `from=${encodeURIComponent(iso(w.from))}&to=${encodeURIComponent(iso(w.to))}`;
    const one = p => api(`/api/v1/signals/${id}/${p}?${qs}`, { signal: ctl.signal }).then(data => ({ data }), error => ({ error }));
    Promise.all([one('series'), one('states')]).then(([s, b]) => {
      if (n !== r.seq) return;
      r.busy = false;
      if (ctl.signal.aborted) return;
      const refused = [s, b].some(x => x.error && (x.error.status === 401 || x.error.status === 403));
      setSt(prev => {
        const err = { seriesError: s.error || null, bandError: b.error || null, missing: !!(s.error && s.error.status === 404) };
        if (refused) return { key, ...err };
        // the pair is replaced only as a pair (one window); after a partial failure the earlier pair stays as it was.
        // Without an earlier pair the values are shown alone, without a band
        if (s.data && b.data) return { key, series: s.data, band: b.data, at: Date.now(), ...err, seriesError: null, bandError: null };
        if (prev.key === key && prev.series) return { ...prev, ...err };
        return { key, series: s.data || null, band: null, at: s.data ? Date.now() : null, ...err };
      });
    });
  }, [id, range, key, ff, ft]);
  // leaving a range forgets its picture: coming back starts empty, not with what was drawn before
  useEffect(() => { const r = run.current; load(); return () => { r.seq++; r.busy = false; if (r.ctl) r.ctl.abort(); setSt({ key: null }); }; }, [load]);
  useInterval(load, ff != null ? 0 : C.REFRESH_MS[range], [load]);
  return st.key === key ? st : { key };
}

// What was changed in the signal and its rule inside the range (U3b): asked when the signal or the range changes and
// again every five minutes (the start of the request moves in steps of five minutes) — not with every refresh of the
// values.
export function useChanges(id, range, fixed = null) {
  const [tick, setTick] = useState(0);
  const ff = fixed ? fixed.from : null; const ft = fixed ? fixed.to : null;
  useInterval(() => setTick(n => n + 1), ff != null ? 0 : 300e3, []);
  const from = useMemo(() => (ff != null ? ff : Math.floor((Date.now() - C.RANGES[range]) / 300e3) * 300e3 - (C.RANGES[range] >= C.DAY ? C.HOUR : 0)), [range, tick, ff]);   // eslint-disable-line react-hooks/exhaustive-deps
  return useApi(`/api/v1/signals/${id}/changes?from=${encodeURIComponent(iso(from))}${ft != null ? `&to=${encodeURIComponent(iso(ft))}` : ''}`, 0);
}
const chgLabel = (entity, field) => { const f = (FORMS[TABS[entity]].fields || []).find(x => x.key === field); return f ? t(f.label) : field; };
const chgValue = v => (v == null || v === '' ? t('common.none') : typeof v === 'boolean' ? t(v ? 'v.on' : 'v.off') : clip(text(v), 40));
// the list is what is read (the marks on the chart only show where); an administrator gets the values and the way to the trail
// (which target or source: a number says nothing here — the trail has the names)
const chgField = (c, f) => ('after' in f && !/_id$/.test(f.field) ? `${chgLabel(c.entity, f.field)} ${chgValue(f.before)} → ${chgValue(f.after)}` : chgLabel(c.entity, f.field));
function ChangeList({ list, truncated, failed }) {
  if (failed) return <p className="warn" data-testid="chart-changes-failed">{t('chg.failed')}</p>;
  if (!list.length) return null;
  return <div data-testid="chart-changes"><h3>{t('chg.title', { n: list.length })}</h3>
    <ul className="chg-list">{list.slice(0, 5).map(c => <li key={c.id}>{full(c.at_utc)} · {t(`chg.entity.${c.entity}`)} · {c.action === 'create' ? t('chg.created')
      : c.changes.map(f => chgField(c, f)).join(', ')}
      {c.action !== 'create' && c.changes.every(f => !('after' in f) || /_id$/.test(f.field)) ? ` ${t('chg.changed')}` : ''}{c.actor ? <> · {c.actor} · <a href={href(['admin', 'audit'], { at: c.id })}>{t('chg.open')}</a></> : null}</li>)}</ul>
    {list.length > 5 ? <p className="muted">{t('chg.more', { n: list.length - 5 })}</p> : null}
    {truncated ? <p className="muted">{t('chg.truncated')}</p> : null}
    <p className="muted">{t('chg.note')}</p></div>;
}

export function RangeTabs({ id, range }) {
  return <nav className="tabs" aria-label={t('chart.range')} data-testid="range">
    {RANGE_KEYS.map(k => <a key={k} href={href(['signals', id], { range: k === '24h' ? null : k })} aria-current={k === range ? 'true' : undefined}>{t(`chart.range.${k}`)}</a>)}
  </nav>;
}

// band patterns: every state differs by pattern as well as colour (paper, forced colours)
const PATS = {
  green: null,
  amber: <circle cx="3" cy="3" r="1.3" />,
  red: <path d="M-1 5 L5 -1 M2 8 L8 2" strokeWidth="1.6" fill="none" />,
  unknown: <path d="M0 3 H6" strokeWidth="1.4" fill="none" />,
  hold: <path d="M3 0 V6" strokeWidth="1.4" fill="none" />,
  disabled: <path d="M1 1 L5 5 M5 1 L1 5" strokeWidth="1" fill="none" />,
  none: <circle cx="3" cy="3" r="0.8" />,
  cut: <path d="M0 6 L6 0" strokeWidth="1" fill="none" />,
  gap: <path d="M0 0 L6 6 M6 0 L0 6" strokeWidth="1.2" fill="none" />,
};
const STATE_KEYS = Object.keys(PATS);
const stateWord = k => t(`chart.key.${k}`);
function Defs() {
  return <defs>{STATE_KEYS.map(k => <pattern key={k} id={`pt-${k}`} width="6" height="6" patternUnits="userSpaceOnUse">
    <rect width="6" height="6" className={`ptb-${k}`} />{PATS[k] && <g className={`ptf-${k}`}>{PATS[k]}</g>}</pattern>)}</defs>;
}
const Swatch = ({ k }) => <svg className="swatch" viewBox="0 0 18 12" width="18" height="12" aria-hidden="true" focusable="false"><rect width="18" height="12" fill={`url(#pt-${k})`} className="edge" /></svg>;

function keyAt(band, tms) {
  if (!band || tms < Date.parse(band.meta.from) || tms >= Math.min(Date.parse(band.meta.to), Date.parse(band.meta.as_of_utc))) return null;
  let k = band.start ? band.start.key : band.meta.truncated ? 'cut' : 'none';
  for (const ch of band.changes) { if (Date.parse(ch.at_utc) > tms) break; k = ch.key; }
  return k;
}
function useWidth() {
  const ref = useRef(null); const [w, setW] = useState(720);
  useEffect(() => {
    const el = ref.current; if (!el) return undefined;
    const fit = () => setW(Math.max(240, Math.min(1600, Math.floor(el.clientWidth))));
    fit();
    const ro = new ResizeObserver(fit); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const ML = 52; const MR = 10; const BAND = 14; const GAP = 6; const TOP = BAND + GAP + 8; const PH = 190; const AX = 22;

export function SignalChart({ win, range, changes = null, changesFailed = false }) {
  const [ref, W] = useWidth();
  const [pick, setPick] = useState(null);   // what is being read (its time in ms, and which of that time): the same one after a refresh, whatever its place in the list is then
  const s = win.series; const band = win.band;
  useEffect(() => setPick(null), [win.key]);   // (a refresh keeps it: the same moment is still being read)
  if (!s) {
    return <div ref={ref} className="chart" data-testid="chart">{win.seriesError ? <p className="err" role="alert">{t('common.failed')}</p> : <p className="muted" role="status">{t('common.loading')}</p>}</div>;
  }
  const { meta, points } = s;
  const from = Date.parse(meta.from); const to = Date.parse(meta.to); const w = W - ML - MR;
  const tz = meta.display_tz || displayTz(); const gapS = meta.signal ? meta.signal.gap_after_s : 0; const unit = (meta.signal && meta.signal.unit) || '';
  const hourly = meta.step === 'hour'; const drawable = meta.step === 'raw' || hourly;
  const asOf = band ? Date.parse(band.meta.as_of_utc) : Math.min(to, win.at || to);
  const end = Math.min(to, asOf);
  const cols = hourly ? C.hourCols(points, from, to, w) : [];
  const runs = hourly ? C.hourRuns(cols, gapS) : meta.step === 'raw' ? C.rawRuns(points, gapS) : [];
  const dom = drawable ? C.yDomain(hourly ? cols.flatMap(c => [c.min, c.max]) : points.map(p => (p.q === 'ok' ? p.v : null)), meta.policy) : null;
  // a truncated answer left the earlier changes out: that part is "left out", not "no record"
  const rects = band ? C.stateCols(band.start || (band.meta.truncated ? { key: 'cut' } : null), band.changes, from, to, asOf, w) : [];
  const gaps = drawable ? C.gapCols(C.noSampleSpans(points, meta.step, gapS, from, end), rects, from, to, w) : [];
  const marks = drawable ? C.failMarks(points, meta.step, from, to, w) : [];
  const tk = C.ticks(from, to, tz, Math.max(3, Math.min(8, Math.floor(w / 90))));
  const closed = meta.closed_before_utc ? Date.parse(meta.closed_before_utc) : null;
  // nothing closed yet (a new database): every hour is provisional
  const provX = hourly && end > from && (closed == null ? points.some(p => p.provisional) : closed < end) ? (closed == null ? 0 : Math.max(0, C.xOf(closed, from, to, w))) : null;
  const items = hourly ? cols : points;
  const tOf = hourly ? (c => (c.t0 + c.t1) / 2) : (p => Date.parse(p.t));
  const at = tms => (hourly ? C.containing(cols, tms) : C.nearest(items, tms, tOf));
  const sel = pick != null && pick.t >= from && pick.t <= to ? (hourly ? at(pick.t) : C.picked(items, pick, tOf)) : null;
  const selX = sel ? C.xOf(tOf(sel), from, to, w) : null;
  const onMove = e => {
    const box = e.currentTarget.getBoundingClientRect();
    const tms = from + ((e.clientX - box.left) / box.width) * (to - from);
    const hit = at(tms);
    setPick(hit ? C.pickOf(items, hit, tOf) : null);
  };
  const onKey = e => {
    if (!items.length || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End')) return;
    e.preventDefault();
    const i = sel ? items.indexOf(sel) : items.length - 1;
    setPick(C.pickOf(items, items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)))], tOf));
  };
  const vals = hourly ? cols.filter(c => c.min != null) : points.filter(p => p.q === 'ok' && typeof p.v === 'number');
  const vmin = vals.length ? Math.min(...vals.map(x => (hourly ? x.min : x.v))) : null; const vmax = vals.length ? Math.max(...vals.map(x => (hourly ? x.max : x.v))) : null;
  // changes inside the window that is drawn (the values' own window, not the one the changes were asked for)
  const chg = ((changes && changes.changes) || []).filter(c => Date.parse(c.at_utc) >= from && Date.parse(c.at_utc) < to);
  const chgX = [...new Set(chg.map(c => Math.round(C.xOf(Date.parse(c.at_utc), from, to, w))))];
  const label = `${t('chart.aria', { range: range ? t(`chart.range.${range}`) : t('chart.range.fixed'), n: points.length, min: num(vmin), max: num(vmax) })}${chg.length ? ` ${t('chart.aria_changes', { n: chg.length })}` : ''}`;
  const used = [...new Set(rects.map(r => r.key))].sort((a, b) => C.STATE_ORDER.indexOf(a) - C.STATE_ORDER.indexOf(b));
  const pol = meta.policy;
  const fails = points.some(p => (hourly ? p.tf + p.cf > 0 : p.q !== 'ok'));
  const colT = c => from + (c / w) * (to - from);
  const gapText = gaps.slice(-4).map(g => `${full(colT(g.x0))} ~ ${full(Math.min(colT(g.x1), end))}`).join(', ');
  const rule = k => (pol && typeof pol[`${k}_on`] === 'number' ? t(`chart.rule.${pol.direction === 'low' ? 'low' : 'high'}${pol.inclusive ? '' : '_x'}`, { v: num(pol[`${k}_on`]), unit, state: t(`state.${k}`) }) : null);
  const tri = marks.filter(m => m.tf).map(m => `M${m.col + 0.5 - 4} ${PH}L${m.col + 0.5 + 4} ${PH}L${m.col + 0.5} ${PH - 8}Z`).join('');
  const cross = marks.filter(m => m.cf).map(m => `M${m.col - 3} ${PH - 17}l7 7m0 -7l-7 7`).join('');
  const dots = dom ? C.lonePoints(runs, from, to, w, dom, PH).map(p => `M${p.x - 2} ${p.y}a2 2 0 1 0 4 0a2 2 0 1 0 -4 0`).join('') : '';
  return <div ref={ref} className="chart" data-testid="chart" data-step={meta.step} data-points={points.length}>
    <p className="muted" data-testid="chart-step">{t(`chart.step.${meta.step}`)}{hourly && to - from < C.DAY ? ` ${t('chart.step.hour_short')}` : ''}
      {win.seriesError || win.bandError ? <span className="warn" role="status" data-testid="chart-stale"> · {t('chart.refresh_failed', { at: full(win.at) })}</span> : null}</p>
    {!drawable ? <p>{t('chart.table_only')}</p> : <svg width={W} height={TOP + PH + AX} viewBox={`0 0 ${W} ${TOP + PH + AX}`} role="img" aria-label={label} tabIndex={0} onKeyDown={onKey} className="plot">
      <title>{label}</title>
      <Defs />
      <g transform={`translate(${ML} 0)`} data-testid="chart-band">
        {rects.map(r => <rect key={r.x0} x={r.x0} y={0} width={r.x1 - r.x0} height={BAND} fill={`url(#pt-${r.key})`} data-key={r.key} />)}
        {gaps.map(r => <rect key={`g${r.x0}`} x={r.x0} y={BAND + 1} width={r.x1 - r.x0} height={GAP} fill="url(#pt-gap)" data-key="gap" />)}
      </g>
      <g transform={`translate(${ML} ${TOP})`}>
        <rect x={0} y={0} width={w} height={PH} className="frame" />
        {provX != null && <rect x={provX} y={0} width={Math.max(0, C.xOf(end, from, to, w) - provX)} height={PH} className="prov" data-testid="chart-prov" />}
        {tk.map(x => <g key={x.t} transform={`translate(${C.xOf(x.t, from, to, w)} 0)`}><line y1={0} y2={PH} className="grid-line" /><text y={PH + 15} textAnchor="middle">{x.label}</text></g>)}
        {dom && [dom.hi, (dom.hi + dom.lo) / 2, dom.lo].map((v, i) => <text key={i} x={-6} y={i === 0 ? 10 : i === 1 ? PH / 2 + 4 : PH - 2} textAnchor="end">{axisNum(v)}</text>)}
        {dom && hourly && <path d={C.bandPath(cols, dom, PH)} className="hb" data-testid="chart-minmax" />}
        {dom && <path d={C.linePath(runs, from, to, w, dom, PH)} className="ln" data-testid="chart-line" />}
        {dots && <path d={dots} className="dot" data-testid="chart-dots" />}
        {dom && dom.lines.map(l => <g key={l.kind} data-testid={`chart-th-${l.kind}`}><line x1={0} x2={w} y1={C.yOf(l.value, dom, PH)} y2={C.yOf(l.value, dom, PH)} className={`th th-${l.kind}`} />
          <text x={w - 4} y={C.yOf(l.value, dom, PH) < 14 ? C.yOf(l.value, dom, PH) + 13 : C.yOf(l.value, dom, PH) - 4} textAnchor="end" className="th-text">{t(`chart.th.${l.kind}`, { v: num(l.value) })}</text></g>)}
        {chgX.length > 0 && <path d={chgX.map(x => `M${x + 0.5} 0V${PH}`).join('')} className="chg" data-testid="chart-change" data-n={chgX.length} />}
        {tri && <path d={tri} className="mark-tf" data-testid="chart-tf" />}
        {cross && <path d={cross} className="mark-cf" data-testid="chart-cf" />}
        {selX != null && <line x1={selX} x2={selX} y1={-TOP} y2={PH} className="cursor" />}
        <rect className="hit" x={0} y={-TOP} width={w} height={TOP + PH} fill="transparent" onPointerDown={onMove} onPointerMove={onMove} onPointerLeave={e => { if (e.pointerType === 'mouse') setPick(null); }} />
      </g>
    </svg>}
    <p className="readout" aria-live="polite" data-testid="chart-readout">{sel ? (hourly
      ? t('chart.read.hour', { from: full(sel.t0), to: full(sel.t1), min: num(sel.min), avg: num(sel.avg), max: num(sel.max), unit, ok: sel.ok, fail: sel.tf + sel.cf })
      : t(`chart.read.${sel.q}`, { at: full(sel.t), v: num(sel.v), unit })) : t('chart.read.hint')}
      {sel && keyAt(band, tOf(sel)) ? ` · ${stateWord(keyAt(band, tOf(sel)))}` : ''}</p>
    {drawable && !dom && !fails && <p data-testid="chart-empty">{t('chart.empty')}</p>}
    {drawable && !dom && fails && <p data-testid="chart-novalue">{t('chart.no_value')}</p>}
    {gaps.length > 0 && <p data-testid="chart-gaps">{t('chart.gaps', { n: gaps.length, list: gapText })}</p>}
    {win.bandError && !band && <p className="warn">{t('chart.band_failed')}</p>}
    {band && band.meta.truncated && <p className="warn" data-testid="chart-truncated">{t('chart.truncated', { n: band.changes.length })}</p>}
    {meta.earlier_version_in_range && <p className="warn" data-testid="chart-earlier">{t('chart.earlier')}</p>}
    {drawable && <ul className="legend" data-testid="chart-legend">
      {used.map(k => <li key={k}><Swatch k={k} /> {stateWord(k)}</li>)}
      {gaps.length > 0 && <li><Swatch k="gap" /> {stateWord('gap')}</li>}
      {tri && <li><svg className="swatch" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2 11L10 11L6 3Z" className="mark-tf" /></svg> {t('col.target_fail')}</li>}
      {cross && <li><svg className="swatch" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2 2l8 8m0 -8l-8 8" className="mark-cf" /></svg> {t('col.collector_fail')}</li>}
      {chgX.length > 0 && <li><svg className="swatch" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><line x1="6" x2="6" y1="0" y2="12" className="chg" /></svg> {t('chg.legend')}</li>}
      {provX != null && <li><svg className="swatch" viewBox="0 0 18 12" width="18" height="12" aria-hidden="true"><rect width="18" height="12" className="prov edge" /></svg> {t('chart.prov')}</li>}
    </ul>}
    <p className="muted">{t('chart.band_note')}</p>
    {pol && (rule('amber') || rule('red')) && <p className="muted" data-testid="chart-rule">{t('chart.rule_now')} {[rule('amber'), rule('red')].filter(Boolean).join(' · ')}
      {dom && dom.off.map(o => ` · ${t(`chart.off.${o.side}`, { name: t(`state.${o.kind}`), v: num(o.value) })}`)}</p>}
    <ChangeList list={chg} truncated={!!(changes && changes.truncated)} failed={changesFailed && !changes} />
    {points.length > 0 && <details data-testid="chart-samples"><summary>{t('chart.samples', { n: Math.min(100, points.length), total: points.length })}</summary>
      <div className="scroll"><table><thead><tr>{(hourly || meta.step === 'day' ? ['time', 'min', 'avg', 'max', 'count', 'target_fail', 'collector_fail'] : ['time', 'value', 'status_q']).map(c => <th key={c} scope="col">{t(`col.${c}`)}</th>)}</tr></thead>
        <tbody>{points.slice(-100).reverse().map((p, i) => <tr key={i}>{meta.step === 'raw'
          ? <><td className="nw">{full(p.t)}</td><td>{num(p.v)}</td><td>{t(`chart.q.${p.q}`)}</td></>
          : <><td className="nw">{meta.step === 'day' ? p.t : full(p.t)}{p.provisional ? ` (${t('chart.prov_short')})` : ''}</td><td>{num(p.min)}</td><td>{num(p.avg)}</td><td>{num(p.max)}</td><td>{p.ok}</td><td>{p.tf}</td><td>{p.cf}</td></>}</tr>)}</tbody></table></div></details>}
  </div>;
}
