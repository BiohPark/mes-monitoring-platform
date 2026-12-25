// Boards: the summary shared by widgets, the "data stopped" band (decided in the browser, FR-SELF-3), widgets, the wall.
import { Component, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { reg, useApi, useInterval, setDisplayTz, hhmm, full, dur, href, until, go, displayTz, wallOf } from './lib';
import { fitRows } from './fit.mjs';
import { turn } from './turn.mjs';
import { StateBadge, Shape, stateCls, stateLabel, Loading, Reason, Value } from './ui';

const SummaryCtx = createContext({ data: null, error: null, receivedMs: null });
const fmtSec = d => new Intl.DateTimeFormat('ko-KR', { timeZone: displayTz(), hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(d));
export const useSummary = () => useContext(SummaryCtx);   // (a screen that reads it is drawn again when the display zone or a site rule arrives)
// What is typed into a filter with a stretch of time (`from`, `to` of the address, as wall time) beside its other fields.
// The display zone is known with the first summary, which may come after the form: the form takes it over then — but
// not under a time that is being typed, which means what the label beside it said when it was typed.
export function useFilterDraft(f, key, rest) {
  useSummary(); const live = displayTz();
  const [zone, setZone] = useState(live);
  const span = z => ({ from: wallOf(f.from, z), to: wallOf(f.to, z) });
  const [draft, setDraft] = useState(() => ({ ...rest, ...span(zone) }));
  const was = { ...rest, ...span(zone) };   // the form as the address has it
  const typed = draft.from !== was.from || draft.to !== was.to;
  useEffect(() => { setDraft(was); }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (zone !== live && !typed) { setZone(live); setDraft(d => ({ ...d, ...span(live) })); } }, [zone, live, typed]);   // eslint-disable-line react-hooks/exhaustive-deps
  return { zone, draft, setDraft, was };
}
export function SummaryProvider({ children, band = false }) {   // band: the caller places the band itself (the wall)
  const s = useApi('/api/v1/summary', 5000);
  const last = useRef(null); const got = useRef(null); const gotMono = useRef(null);
  if (s.data && s.data !== last.current) { last.current = s.data; got.current = Date.now(); gotMono.current = performance.now(); setDisplayTz(s.data.platform.display_tz); }
  const d = last.current;
  // receivedMs: when this browser last got a summary (shown); receivedMono: the same on a clock that a time
  // correction does not move (judged)
  const value = useMemo(() => ({ data: d, error: s.error, receivedMs: got.current, receivedMono: gotMono.current }), [d, s.error]);
  return <SummaryCtx.Provider value={value}>{band ? null : <StaleBand />}{children}</SummaryCtx.Provider>;
}
// its own 1-second clock, so only the band re-renders every second
// Two different troubles, two different things to do: this browser gets no answer (the network, the server), or the
// server answers but its collection has stopped (an old heartbeat).
export function StaleBand() {
  const { data: d, error, receivedMs, receivedMono } = useContext(SummaryCtx);
  const [, tick] = useState(0);
  useInterval(() => tick(x => x + 1), 1000);
  const hb = d && d.platform.last_heartbeat_utc ? new Date(d.platform.last_heartbeat_utc).getTime() : null;
  const staleMs = ((d && d.platform.self_stale_s) || 30) * 1000;
  // no answer for 15 s (one is asked for every 5 s: three missed — a request that hangs counts as missed), or none
  // ever came and asking failed; judged before the heartbeat, which an old answer cannot speak for
  const unreachable = (!d && !!error) || (receivedMono != null && performance.now() - receivedMono > 15000);
  if (unreachable) return <div className="band" role="alert" data-testid="stale-band" data-kind="unreachable">{t('band.unreachable', { at: receivedMs ? fmtSec(receivedMs) : t('band.never') })}</div>;
  // the heartbeat's age on the server's clock (the summary's own time) plus how long ago it came — not this PC's clock
  const age = d && hb != null ? (new Date(d.generated_utc).getTime() - hb) + (receivedMono != null ? performance.now() - receivedMono : 0) : null;
  const stopped = !!d && (hb == null || age > staleMs);
  return stopped ? <div className="band" role="alert" data-testid="stale-band" data-kind="stopped">{t('band.stopped', { at: hb ? fmtSec(hb) : t('band.never') })}</div> : null;
}

// --- widgets (registry). Each one is isolated: its error shows only in its own box (FR-BRD-5), and it tries again after
// 15 s, so a wall that started while the server was down recovers by itself.
const FitCtx = createContext(null);   // on a wall: how many rows each list may show (below)
class Boundary extends Component {
  static contextType = FitCtx;
  constructor(p) { super(p); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() {
    clearTimeout(this.retry); reg.timers.delete(this.retry);
    this.retry = setTimeout(() => { reg.timers.delete(this.retry); this.setState({ failed: false }); }, 15000);
    reg.timers.add(this.retry);
  }
  componentDidUpdate(p, was) { if (was.failed !== this.state.failed && this.context) this.context.again(); }   // (another height than before)
  componentWillUnmount() { clearTimeout(this.retry); reg.timers.delete(this.retry); }
  render() { return this.state.failed ? <section className="widget failed" style={this.props.style}><h2>{this.props.title}</h2>{t('common.failed')}</section> : this.props.children; }
}
function needSummary() {
  const { data, error } = useContext(SummaryCtx);
  if (!data && error) throw error;
  return data;
}
const WallCtx = createContext(false);   // inside a wall: no links (a wall account has nowhere to go), lists cut to what fits
const signalLink = r => <a href={href(['signals', String(r.id)])}>{r.name}</a>;
const COUNTS = [['green', 'green'], ['amber', 'amber'], ['red', 'red'], ['gray_unknown', 'gray'], ['gray_hold', 'hold']];
function CategoryTiles() {
  const d = needSummary();
  const wall = useContext(WallCtx);
  if (!d || !d.tiles) return <Loading />;   // (a wall account's summary has only what its boards show: a widget added just now waits for the next one)
  // the name and each count are links of their own (never one inside another) to the signal list, filtered
  const to = (x, state) => href(['signals'], { cat: x.code, state });
  return <div className="tiles">
    {d.tiles.map(x => (
      <div key={x.code} className={`tile ${stateCls(x.state, x.gray_kind)}`} data-testid={`tile-${x.code}`} data-state={x.state}>
        <div className="name">{wall ? x.name : <a href={to(x)} data-testid="tile-link">{x.name}</a>}</div>
        <div className="label"><Shape state={x.state} grayKind={x.gray_kind} /> {x.empty ? t('tile.empty') : stateLabel(x.state, x.gray_kind)}</div>
        <div className="counts">{COUNTS.map(([k, st], i) => {
          const n = x.counts[k]; const bad = n > 0 && k !== 'green' && k !== 'gray_hold';
          const word = <>{t(`tile.count.${k}`)} <span className={bad ? 'n bad' : 'n'}>{n}</span></>;
          return <span key={k}>{i ? ' · ' : ''}{wall || !n ? word : <a href={to(x, st)} data-count={k}>{word}</a>}</span>;
        })}</div>
      </div>
    ))}
  </div>;
}
// a time that may be days ago: its date when it is not today
const since = d => until(d);
// acknowledged: who (people), or only that it is (a wall)
const ackMark = r => (r.alert && r.alert.acked ? <span className="acked"> · {r.alert.ack_by ? t('problems.acked_by', { by: r.alert.ack_by }) : t('problems.acked')}</span> : null);
// A wall does not scroll: its board decides, for all its lists together, how many rows each may show (fit.mjs); what is
// left is counted by state. Elsewhere every row is shown. A list says when what it could show has changed (its number of
// rows, a new answer): the board then draws all of them once, measures, and draws what fits — before the screen is painted.
function useFit(n, answer, { more = false, note = false } = {}) {   // more: its last line is there also when every row is; note: a line of its own that comes and goes
  const F = useContext(FitCtx); const id = useId();
  const again = F && F.again;
  useLayoutEffect(() => { if (again) again(); }, [again, n, answer, more, note]);
  return [F ? { 'data-fit': id, 'data-more': more ? 'always' : undefined } : {}, F && F.rows && id in F.rows ? Math.min(F.rows[id], n) : n, !!F && !F.rows];   // (…, being measured: with the line that says how many are left)
}
// the measuring: heights as they are with every row, each widget at its own height (not stretched to its neighbours')
function measure(grid, body) {
  const css = getComputedStyle(body); const g = grid.style.alignItems; const h = grid.style.height;
  grid.style.alignItems = 'start'; grid.style.height = 'auto';
  try {
    const top = grid.getBoundingClientRect().top; const tops = [];
    const widgets = [...grid.children].map(w => {
      const box = w.getBoundingClientRect(); const y = Math.round(box.top); if (!tops.includes(y)) tops.push(y);
      const list = w.querySelector('[data-fit]'); if (!list) return { line: tops.indexOf(y), base: box.height, list: null };
      const rows = [...list.querySelectorAll('tbody > tr')].map(tr => tr.getBoundingClientRect().height);
      const more = list.querySelector('.more'); const m = more ? more.getBoundingClientRect().bottom - list.querySelector('table').getBoundingClientRect().bottom : 0;
      const always = list.dataset.more === 'always';   // (then the line is part of what the widget needs anyway)
      return { line: tops.indexOf(y), base: box.height - (always ? 0 : m) - rows.reduce((x, y2) => x + y2, 0), list: { key: list.dataset.fit, rows, more: always ? 0 : m } };
    });
    return { room: body.getBoundingClientRect().bottom - parseFloat(css.paddingBottom) - top, gap: parseFloat(getComputedStyle(grid).rowGap) || 0, widgets };
  } finally { grid.style.alignItems = g; grid.style.height = h; }
}
function useBoardFit(wall, what) {   // what: anything whose change can change a height
  const ref = useRef(null); const [fit, setFit] = useState({ rows: null, over: false });
  const again = useCallback(() => setFit(f => (f.rows ? { rows: null, over: f.over } : f)), []);
  useLayoutEffect(() => { if (wall) again(); }, [wall, again, ...what]);
  useLayoutEffect(() => {
    const grid = ref.current; const body = wall && !fit.rows && grid && grid.closest('.wall-body');
    if (body) setFit(fitRows(measure(grid, body)));
  });
  const drawn = what.length > 0 && !!what[0];
  useEffect(() => {
    const body = wall && ref.current && ref.current.closest('.wall-body'); if (!body) return undefined;
    let last = `${body.clientWidth}x${body.clientHeight}`; let live = true;
    const ro = new ResizeObserver(() => { const now = `${body.clientWidth}x${body.clientHeight}`; if (now !== last) { last = now; again(); } });
    ro.observe(body);
    if (document.fonts) document.fonts.ready.then(() => { if (live) again(); });
    return () => { live = false; ro.disconnect(); };
  }, [wall, again, drawn]);
  const value = useMemo(() => (wall ? { again, rows: fit.rows } : null), [wall, again, fit.rows]);
  return [ref, value, wall && fit.over];
}
const left = rest => [['red', 'problems.left_red'], ['unknown', 'problems.left_unknown'], ['amber', 'problems.left_amber']]
  .filter(([k]) => rest[k]).map(([k, w]) => t(w, { n: rest[k] })).join(' · ');
function RedList() {
  const d = needSummary(); const wall = useContext(WallCtx);
  const rows = (d && d.red) || [];
  const [box, n, whole] = useFit(rows.length, d);
  if (!d || !d.red) return null;
  if (!rows.length) return <p>{t('red.none')}</p>;
  return <div {...box} className="scroll"><table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value_reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.since')}</th><th scope="col">{t('col.duration')}</th></tr></thead><tbody>
    {rows.slice(0, n).map(r => <tr key={r.id}><td className="sig"><StateBadge state="red" /> {wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Value v={r.value} unit={r.unit} /> <Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td><td className="nw">{dur(r.duration_s)}</td></tr>)}
  </tbody></table>{n < rows.length || whole ? <p className="more" data-testid="list-left">{t('problems.left', { list: left({ red: whole ? rows.length : rows.length - n }) })}</p> : null}</div>;
}
// Red, then unknown, then Amber; in each the unacknowledged first, then the oldest first. max rows, then what is left.
const ORDER = ['red', 'unknown', 'amber'];
function ProblemList({ max = 10 }) {
  const d = needSummary(); const wall = useContext(WallCtx);
  const all = d && d.red ? [...ORDER.flatMap(k => ((k === 'unknown' ? d.unknown_gray : d[k]) || []).map(r => ({ ...r, k })))] : [];
  all.sort((a, b) => ORDER.indexOf(a.k) - ORDER.indexOf(b.k) || (a.alert && a.alert.acked ? 1 : 0) - (b.alert && b.alert.acked ? 1 : 0) || new Date(a.since_utc || 0) - new Date(b.since_utc || 0));
  const cap = Math.min(all.length, Number.isInteger(max) && max > 0 ? max : 10);
  const [box, n, whole] = useFit(cap, d, { more: cap < all.length });
  if (!d || !d.red) return null;
  if (!all.length) return <p data-testid="problems-none">{t('problems.none')}</p>;
  const shown = all.slice(0, n);
  const rest = {}; for (const r of whole ? all : all.slice(n)) rest[r.k] = (rest[r.k] || 0) + 1;
  return <div {...box} className="scroll" data-testid="problems"><table><thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value_reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.since')}</th><th scope="col">{t('col.duration')}</th></tr></thead><tbody>
    {shown.map(r => <tr key={`${r.k}${r.id}`} data-k={r.k} className={r.alert && r.alert.acked ? 'acked' : undefined}><td><StateBadge state={r.k === 'unknown' ? 'gray' : r.k} grayKind={r.k === 'unknown' ? 'unknown' : null} /></td>
      <td className="sig">{wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Value v={r.value} unit={r.unit} /> <Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td><td className="nw">{dur(r.duration_s)}</td></tr>)}
  </tbody></table>{n < all.length || whole ? <p className="more" data-testid="list-left">{t('problems.left', { list: left(rest) })}</p> : null}</div>;
}
// the summary in one line: is anything wrong, and how long the oldest Red has been so
export function Verdict({ v: given, at }) {
  if (!given) return null;
  const v = { red: 0, unknown: 0, amber: 0, ...given };   // (a wall gets only the counts its boards show)
  const word = v.total === 0 ? t('verdict.none') : v.red + v.unknown + v.amber === 0 ? (v.hold === v.total ? t('verdict.all_held', { n: v.total }) : t('verdict.ok', { n: v.total }))
    : [v.red ? t('verdict.red', { n: v.red }) : null, v.unknown ? t('verdict.unknown', { n: v.unknown }) : null, v.amber ? t('verdict.amber', { n: v.amber }) : null].filter(Boolean).join(' · ')
      + (v.oldest_red_since_utc ? ` — ${t('verdict.oldest', { d: dur((Date.now() - new Date(v.oldest_red_since_utc)) / 1000) })}` : '');
  // coloured by the worst there is, as the tiles are: a line of unknowns or warnings in the colour of Red would be read as Red
  const worst = v.red ? ' v-red' : v.unknown ? ' v-gray' : v.amber ? ' v-amber' : '';
  return <p className={`sum-verdict${worst}`} data-testid="verdict">{word}{at ? <span className="muted"> · {t('verdict.at', { at: fmtSec(at) })}</span> : null}</p>;
}
export function SummaryVerdict() {
  const { data } = useContext(SummaryCtx);
  return data ? <Verdict v={data.verdict} at={data.generated_utc} /> : null;
}
function GrayList() {
  const d = needSummary(); const wall = useContext(WallCtx);
  const rows = (d && d.unknown_gray) || [];
  const [box, n, whole] = useFit(rows.length, d);
  if (!d || !d.unknown_gray) return null;
  return <div {...box} className="scroll">
    {!rows.length ? <p>{t('gray.none')}</p> : <table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.from')}</th></tr></thead><tbody>
      {rows.slice(0, n).map(r => <tr key={r.id}><td className="sig"><StateBadge state="gray" /> {wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td></tr>)}
    </tbody></table>}
    {rows.length && (n < rows.length || whole) ? <p className="more" data-testid="list-left">{t('problems.left', { list: left({ unknown: whole ? rows.length : rows.length - n }) })}</p> : null}
    {d.hold_gray_count > 0 && <p className="muted">{t('gray.hold_folded', { n: d.hold_gray_count })}</p>}
  </div>;
}
function PlatformStatus() {
  const d = needSummary();
  if (!d || !('open_alerts' in d)) return null;
  const p = d.platform; const c = p.capacity;   // (space used is said when it is not all right; not measured where there is no limit)
  return <p>{t('platform.label')} <StateBadge state={p.state} />{p.reason_code ? <> <Reason code={p.reason_code} /></> : null}{' · '}
    {t('platform.line', { at: full(p.last_heartbeat_utc), ms: p.cycle_ms ?? t('common.none'), tr: d.transitions_today, al: d.open_alerts, rc: p.restart_count ?? t('common.none') })}
    {c && c.state !== 'green' && c.reason_code !== 'not_express' ? <span data-testid="capacity"> · {t('platform.capacity')} <StateBadge state={c.state} />{c.pct != null ? ` ${t('platform.capacity_pct', { pct: c.pct })}` : ''}{c.reason_code ? <> <Reason code={c.reason_code} /></> : null}</span> : null}</p>;
}
// (in every list the value and the reason stand right after the signal: on a narrow screen what comes later is scrolled to)
export function SignalTable({ rows }) {
  const s = useApi(rows ? null : '/api/v1/signals', 10000, { gone: true });
  const wall = useContext(WallCtx);
  // on a wall the worst first, so what is cut is never a Red under a screenful of Green
  const RANK = { red: 0, gray: 1, amber: 2, green: 4 };
  const given = rows || s.data;
  const data = given && wall ? [...given].sort((a, b) => (RANK[a.state] ?? 3) + (a.gray_kind === 'hold' ? 2 : 0) - ((RANK[b.state] ?? 3) + (b.gray_kind === 'hold' ? 2 : 0))) : given;
  const stale = !rows && !!s.error;   // (a refresh failed: what is shown is from before — said, not hidden)
  const [box, n, whole] = useFit(data ? data.length : 0, given, { note: stale });
  if (s.error && !data) throw s.error;
  if (!data) return null;
  const rest = {}; for (const r of whole ? data : data.slice(n)) { const k = r.state === 'gray' ? (r.gray_kind === 'hold' ? null : 'unknown') : r.state; if (k && k !== 'green') rest[k] = (rest[k] || 0) + 1; }
  return <div {...box} className="scroll">{stale ? <p className="warn" role="status" data-testid="table-stale">{t('board.stale')}</p> : null}<table><thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.category')}</th><th scope="col">{t('col.last_sample')}</th></tr></thead><tbody>
    {data.slice(0, n).map(r => <tr key={r.id}><td><StateBadge state={r.state} grayKind={r.gray_kind} />{r.hold_kind && r.raw_state ? <span className="raw-state" data-raw={r.raw_state}> · {t('mw.real')} <Shape state={r.raw_state} grayKind={null} /> {stateLabel(r.raw_state, null)}</span> : null}</td><td className="sig">{wall ? r.name : signalLink(r)}</td><td>{r.value_current ? <Value v={r.last_value} unit={r.unit} /> : null}</td><td><Reason code={r.last_reason_code} /></td><td>{r.target}</td><td>{r.category_name || r.category}</td><td className="nw">{hhmm(r.last_sample_utc)}</td></tr>)}
  </tbody></table>{n < data.length || whole ? <p className="more" data-testid="list-left">{t('problems.left_all', { n: whole ? data.length : data.length - n, list: left(rest) })}</p> : null}</div>;
}
const WIDGETS = { category_tiles: CategoryTiles, red_list: RedList, unknown_gray_list: GrayList, problem_list: ProblemList, platform_status: PlatformStatus, signal_table: () => <SignalTable /> };

// the start page's board carries an English title from its preset; a title somebody gave it is shown as given
const boardTitle = (uid, title) => (uid === 't1-summary' && title === 'Summary' ? t('page.summary') : title);
export function Board({ uid, onTitle, onReady }) {
  const wall = useContext(WallCtx); const { data: answer } = useContext(SummaryCtx);
  const [failing, setFailing] = useState(false);
  const b = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, failing ? 15000 : 60000, { gone: true });
  useEffect(() => { setFailing(!!b.error); }, [b.error]);
  const title = b.data && boardTitle(uid, b.data.title);
  useEffect(() => { if (title && onTitle) onTitle(title); }, [title, onTitle]);
  const there = !!b.data || !!b.error;   // (read, or known that it cannot be)
  useEffect(() => { if (!there || !onReady) return undefined; onReady(true); return () => onReady(false); }, [there]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [grid, fit, over] = useBoardFit(wall, [b.data, !!b.error, answer]);
  if (b.error && !b.data) return <p className="err" role="alert">{t('board.cannot', { uid })}</p>;
  if (!b.data) return <Loading />;
  return <>{b.error ? <p className="warn board-stale" role="status" data-testid="board-def-stale">{t('wall.def_stale')}</p> : null}<FitCtx.Provider value={fit}><div ref={grid} className="grid" data-testid={`board-${uid}`}>
    {(b.data.definition.widgets || []).map((w, i) => {
      const key = `${i}:${w.id ?? ''}`;   // (an id may be missing or there twice)
      const C = WIDGETS[w.kind];
      const title = w.title || t(`w.${w.kind}`);
      const style = { gridColumn: `span ${w.w || 12}` };
      if (!C) return <section key={key} className="widget failed" style={style}>{t('board.unknown_widget', { kind: w.kind })}</section>;
      return <Boundary key={key} title={title} style={style}><section className="widget" style={style} data-widget={w.kind}><h2>{title}</h2><C {...(w.options || {})} /></section></Boundary>;
    })}
  </div></FitCtx.Provider>{over ? <p className="wall-over" role="status" data-testid="wall-over">{t('wall.over')}</p> : null}</>;
}

// the wall: a rotation shows its boards in turn, a plain board stays; while the definition cannot be read it tries again
// (every 15 s); a definition changed under 관리 reaches the wall within a minute. One screen, never scrolled: the band
// and the problem strip take their place in it; a clock to the second is the wall's own sign of life (a frozen browser
// stops it), 「받음」 is when the last summary came, the place in the rotation says which board of how many.
function WallFrame({ uid, exit }) {
  const [soon, setSoon] = useState(false);
  const r = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, soon ? 15000 : 60000, { gone: true });
  // a rotation passes over a board that is switched off or gone, and takes it up again when it is back: its definition
  // comes with the boards that can be shown, and is read every 15 s
  const rotation = !!r.data && r.data.kind === 'rotation';
  useEffect(() => { setSoon(!!r.error || rotation); }, [r.error, rotation]);
  const all = !r.data ? [] : rotation ? r.data.definition.boards || [] : [r.data.uid];
  const [pos, setPos] = useState(0);
  const { places, at, next } = turn(all, rotation && r.data.showing ? new Set(r.data.showing.map(u => u.toLowerCase())) : null, pos);
  useEffect(() => { if (at != null && at !== pos) setPos(at); }, [at, pos]);   // (what was passed over does not take the turn back when it is on again)
  // a turn lasts interval_s from when the board is there: one that is read slowly is still seen (and one that never says so is left)
  const cur = at == null ? '' : all[at]; const key = `${at}:${cur}`; const [ready, setReady] = useState('');
  useInterval(() => setPos(next), places.length > 1 ? Math.max(5, r.data.definition.interval_s || 30) * 1000 + (ready === key ? 0 : 15000) : 0, [key, places.map(i => all[i]).join(' ')]);
  const [now, setNow] = useState(Date.now());
  useInterval(() => setNow(Date.now()), 1000);
  const { data, receivedMs } = useContext(SummaryCtx);
  useEffect(() => {
    if (!exit) return undefined;
    const onKey = e => { if (e.key === 'Escape') go(href(['summary'])); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [exit]);
  const v = data && data.verdict;
  const strip = !!v && (v.red || 0) + (v.unknown || 0) > 0;
  return <div className="wall" data-testid="wall" data-board={cur}>
    <StaleBand />
    <div className="wall-top" data-testid="wall-top">
      {strip ? <div className="wall-strip" data-testid="wall-strip"><Verdict v={v} /></div> : <span className="grow" />}
      <span className="wall-clock" data-testid="wall-clock">{fmtSec(now)}</span>
      <span className="muted" data-testid="wall-received">{t('wall.received', { at: receivedMs ? fmtSec(receivedMs) : t('band.never') })}</span>
      {places.length > 1 ? <span className="muted" data-testid="wall-place">{t('wall.place', { i: places.indexOf(at) + 1, n: places.length })}</span> : null}
    </div>
    {r.error && r.data ? <p className="warn" role="status" data-testid="wall-def-stale">{t('wall.def_stale')}</p> : null}
    <div className="wall-body">
      {r.error && !r.data ? <p className="err" role="alert" data-testid="wall-cannot">{t('wall.cannot', { uid })} — {t('common.retrying')}</p>
        : at == null ? (r.data ? <p className="err" role="alert" data-testid="wall-none">{t('wall.none')} — {t('common.retrying')}</p> : <Loading />) : <Boundary title={t('page.wall')}><WallCtx.Provider value={true}><Board key={key} uid={cur} onReady={yes => setReady(was => (yes ? key : was === key ? '' : was))} /></WallCtx.Provider></Boundary>}
    </div>
    {exit && <a className="wall-exit" href={href(['summary'])}>{t('wall.exit')}</a>}
  </div>;
}
// (a failure in what it shows is retried like a widget's; the band, the clock and the way out stay)
export const Wall = WallFrame;
