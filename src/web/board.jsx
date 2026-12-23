// Boards: the summary shared by widgets, the "data stopped" band (decided in the browser, FR-SELF-3), widgets, the wall.
import { Component, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { reg, useApi, useInterval, setDisplayTz, hhmm, full, dur, href, until, go, displayTz } from './lib';
import { StateBadge, Shape, stateCls, stateLabel, Loading, Reason, Value } from './ui';

const SummaryCtx = createContext({ data: null, error: null, receivedMs: null });
const fmtSec = d => new Intl.DateTimeFormat('ko-KR', { timeZone: displayTz(), hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(d));
export const useSummary = () => useContext(SummaryCtx);   // (a screen that reads it is drawn again when the display zone or a site rule arrives)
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
class Boundary extends Component {
  constructor(p) { super(p); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() {
    clearTimeout(this.retry); reg.timers.delete(this.retry);
    this.retry = setTimeout(() => { reg.timers.delete(this.retry); this.setState({ failed: false }); }, 15000);
    reg.timers.add(this.retry);
  }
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
// Rows that fit the box they are in (a wall does not scroll): all of them first, then as many as fit once laid out;
// what is left is counted by state. Elsewhere every row is shown.
function useFit(n, enabled, answer) {
  const ref = useRef(null); const [{ fit, lo, hi }, setFit] = useState({ fit: n, lo: 0, hi: n + 1 }); const [room, setRoom] = useState(0);
  // the rows start again from all of them when the number changes or the room does (a resize of the wall's body —
  // observed there, not on the box being cut, which would undo every cut)
  useEffect(() => { setFit({ fit: n, lo: 0, hi: n + 1 }); }, [n, room]);
  // a notice above the rows can go without either changing: with every new answer one row more is tried (and then more)
  useEffect(() => { setFit(s => (s.fit < n ? { fit: s.fit + 1, lo: s.fit, hi: n + 1 } : s)); }, [answer]);
  const drawn = n > 0;   // (while loading, and with nothing to list, there is no box yet)
  useEffect(() => {
    if (!enabled || !ref.current) return undefined;
    const body = ref.current.closest('.wall-body'); if (!body) return undefined;
    let last = `${body.clientWidth}x${body.clientHeight}`;
    const ro = new ResizeObserver(() => { const now = `${body.clientWidth}x${body.clientHeight}`; if (now !== last) { last = now; setRoom(x => x + 1); } });
    ro.observe(body);
    return () => ro.disconnect();
  }, [enabled, drawn]);
  // then halved between what fits (lo) and what does not (hi) — one row at a time would reach React's limit of updates in
  // one layout with some fifty rows to drop. Too many: while the box overflows itself or reaches below the wall's body
  useLayoutEffect(() => {
    if (!enabled || !ref.current) return;
    const box = ref.current.closest('.widget') || ref.current; const body = ref.current.closest('.wall-body');
    const over = box.scrollHeight > box.clientHeight + 1 || (body && box.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom + 1);
    if (over && fit > 0) { const l = fit > lo ? lo : 0; setFit({ fit: Math.floor((l + fit) / 2), lo: l, hi: fit }); }
    else if (!over && fit < hi - 1) setFit({ fit: Math.floor((fit + hi) / 2), lo: fit, hi });
  });
  return [ref, enabled ? Math.min(fit, n) : n];
}
const left = rest => [['red', 'problems.left_red'], ['unknown', 'problems.left_unknown'], ['amber', 'problems.left_amber']]
  .filter(([k]) => rest[k]).map(([k, w]) => t(w, { n: rest[k] })).join(' · ');
function RedList() {
  const d = needSummary(); const wall = useContext(WallCtx);
  const rows = (d && d.red) || [];
  const [ref, n] = useFit(rows.length, wall, d);
  if (!d || !d.red) return null;
  if (!rows.length) return <p>{t('red.none')}</p>;
  return <div ref={ref} className="scroll"><table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value_reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.since')}</th><th scope="col">{t('col.duration')}</th></tr></thead><tbody>
    {rows.slice(0, n).map(r => <tr key={r.id}><td className="sig"><StateBadge state="red" /> {wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Value v={r.value} unit={r.unit} /> <Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td><td className="nw">{dur(r.duration_s)}</td></tr>)}
  </tbody></table>{n < rows.length ? <p className="more" data-testid="list-left">{left({ red: rows.length - n })}</p> : null}</div>;
}
// Red, then unknown, then Amber; in each the unacknowledged first, then the oldest first. max rows, then what is left.
const ORDER = ['red', 'unknown', 'amber'];
function ProblemList({ max = 10 }) {
  const d = needSummary(); const wall = useContext(WallCtx);
  const all = d && d.red ? [...ORDER.flatMap(k => ((k === 'unknown' ? d.unknown_gray : d[k]) || []).map(r => ({ ...r, k })))] : [];
  all.sort((a, b) => ORDER.indexOf(a.k) - ORDER.indexOf(b.k) || (a.alert && a.alert.acked ? 1 : 0) - (b.alert && b.alert.acked ? 1 : 0) || new Date(a.since_utc || 0) - new Date(b.since_utc || 0));
  const cap = Math.min(all.length, Number.isInteger(max) && max > 0 ? max : 10);
  const [ref, n] = useFit(cap, wall, d);
  if (!d || !d.red) return null;
  if (!all.length) return <p data-testid="problems-none">{t('problems.none')}</p>;
  const shown = all.slice(0, n);
  const rest = {}; for (const r of all.slice(n)) rest[r.k] = (rest[r.k] || 0) + 1;
  return <div ref={ref} className="scroll" data-testid="problems"><table><thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value_reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.since')}</th><th scope="col">{t('col.duration')}</th></tr></thead><tbody>
    {shown.map(r => <tr key={`${r.k}${r.id}`} data-k={r.k} className={r.alert && r.alert.acked ? 'acked' : undefined}><td><StateBadge state={r.k === 'unknown' ? 'gray' : r.k} grayKind={r.k === 'unknown' ? 'unknown' : null} /></td>
      <td className="sig">{wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Value v={r.value} unit={r.unit} /> <Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td><td className="nw">{dur(r.duration_s)}</td></tr>)}
  </tbody></table>{n < all.length ? <p className="more" data-testid="list-left">{t('problems.left', { list: left(rest) })}</p> : null}</div>;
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
  const [ref, n] = useFit(rows.length, wall, d);
  if (!d || !d.unknown_gray) return null;
  return <div ref={ref} className="scroll">
    {!rows.length ? <p>{t('gray.none')}</p> : <table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.from')}</th></tr></thead><tbody>
      {rows.slice(0, n).map(r => <tr key={r.id}><td className="sig"><StateBadge state="gray" /> {wall ? r.name : signalLink(r)}{ackMark(r)}</td><td><Reason code={r.reason_code} /></td><td>{r.target}</td><td className="nw">{since(r.since_utc)}</td></tr>)}
    </tbody></table>}
    {n < rows.length ? <p className="more" data-testid="list-left">{left({ unknown: rows.length - n })}</p> : null}
    {d.hold_gray_count > 0 && <p className="muted">{t('gray.hold_folded', { n: d.hold_gray_count })}</p>}
  </div>;
}
function PlatformStatus() {
  const d = needSummary();
  if (!d || !('open_alerts' in d)) return null;
  const p = d.platform;
  return <p>{t('platform.label')} <StateBadge state={p.state} />{p.reason_code ? <> <Reason code={p.reason_code} /></> : null}{' · '}
    {t('platform.line', { at: full(p.last_heartbeat_utc), ms: p.cycle_ms ?? t('common.none'), tr: d.transitions_today, al: d.open_alerts, rc: p.restart_count ?? t('common.none') })}</p>;
}
// (in every list the value and the reason stand right after the signal: on a narrow screen what comes later is scrolled to)
export function SignalTable({ rows }) {
  const s = useApi(rows ? null : '/api/v1/signals', 10000);
  const wall = useContext(WallCtx);
  // on a wall the worst first, so what is cut is never a Red under a screenful of Green
  const RANK = { red: 0, gray: 1, amber: 2, green: 4 };
  const given = rows || s.data;
  const data = given && wall ? [...given].sort((a, b) => (RANK[a.state] ?? 3) + (a.gray_kind === 'hold' ? 2 : 0) - ((RANK[b.state] ?? 3) + (b.gray_kind === 'hold' ? 2 : 0))) : given;
  const [ref, n] = useFit(data ? data.length : 0, wall, given);
  if (s.error && (!data || s.error.status === 403 || s.error.status === 404)) throw s.error;   // (refused: the old rows go)
  if (!data) return null;
  const stale = !rows && !!s.error;   // (a refresh failed: what is shown is from before — said, not hidden)
  const rest = {}; for (const r of data.slice(n)) { const k = r.state === 'gray' ? (r.gray_kind === 'hold' ? null : 'unknown') : r.state; if (k && k !== 'green') rest[k] = (rest[k] || 0) + 1; }
  return <div ref={ref} className="scroll">{stale ? <p className="warn" role="status" data-testid="table-stale">{t('board.stale')}</p> : null}<table><thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.value')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.category')}</th><th scope="col">{t('col.last_sample')}</th></tr></thead><tbody>
    {data.slice(0, n).map(r => <tr key={r.id}><td><StateBadge state={r.state} grayKind={r.gray_kind} />{r.hold_kind && r.raw_state ? <span className="raw-state" data-raw={r.raw_state}> · {t('mw.real')} <Shape state={r.raw_state} grayKind={null} /> {stateLabel(r.raw_state, null)}</span> : null}</td><td className="sig">{wall ? r.name : signalLink(r)}</td><td>{r.value_current ? <Value v={r.last_value} unit={r.unit} /> : null}</td><td><Reason code={r.last_reason_code} /></td><td>{r.target}</td><td>{r.category_name || r.category}</td><td className="nw">{hhmm(r.last_sample_utc)}</td></tr>)}
  </tbody></table>{n < data.length ? <p className="more" data-testid="list-left">{t('problems.left_all', { n: data.length - n, list: left(rest) })}</p> : null}</div>;
}
const WIDGETS = { category_tiles: CategoryTiles, red_list: RedList, unknown_gray_list: GrayList, problem_list: ProblemList, platform_status: PlatformStatus, signal_table: () => <SignalTable /> };

// the start page's board carries an English title from its preset; a title somebody gave it is shown as given
const boardTitle = (uid, title) => (uid === 't1-summary' && title === 'Summary' ? t('page.summary') : title);
export function Board({ uid, onTitle }) {
  const [failing, setFailing] = useState(false);
  const b = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, failing ? 15000 : 60000);
  useEffect(() => { setFailing(!!b.error); }, [b.error]);
  const title = b.data && boardTitle(uid, b.data.title);
  useEffect(() => { if (title && onTitle) onTitle(title); }, [title, onTitle]);
  // refused or gone (switched off, not this account's): what was read before is not shown any more
  if (b.error && (!b.data || b.error.status === 403 || b.error.status === 404)) return <p className="err" role="alert">{t('board.cannot', { uid })}</p>;
  if (!b.data) return <Loading />;
  return <>{b.error ? <p className="warn board-stale" role="status" data-testid="board-def-stale">{t('wall.def_stale')}</p> : null}<div className="grid" data-testid={`board-${uid}`}>
    {(b.data.definition.widgets || []).map((w, i) => {
      const key = `${i}:${w.id ?? ''}`;   // (an id may be missing or there twice)
      const C = WIDGETS[w.kind];
      const title = w.title || t(`w.${w.kind}`);
      const style = { gridColumn: `span ${w.w || 12}` };
      if (!C) return <section key={key} className="widget failed" style={style}>{t('board.unknown_widget', { kind: w.kind })}</section>;
      return <Boundary key={key} title={title} style={style}><section className="widget" style={style} data-widget={w.kind}><h2>{title}</h2><C {...(w.options || {})} /></section></Boundary>;
    })}
  </div></>;
}

// the wall: a rotation shows its boards in turn, a plain board stays; while the definition cannot be read it tries again
// (every 15 s); a definition changed under 관리 reaches the wall within a minute. One screen, never scrolled: the band
// and the problem strip take their place in it; a clock to the second is the wall's own sign of life (a frozen browser
// stops it), 「받음」 is when the last summary came, the place in the rotation says which board of how many.
function WallFrame({ uid, exit }) {
  const [failing, setFailing] = useState(false);
  const r = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, failing ? 15000 : 60000);
  useEffect(() => { setFailing(!!r.error); }, [r.error]);
  const [i, setI] = useState(0);
  const def = r.data && r.data.definition;
  const list = r.data ? (r.data.kind === 'rotation' ? (def.boards || []) : [r.data.uid]) : [];
  const everyMs = list.length > 1 ? Math.max(5, def.interval_s || 30) * 1000 : 0;
  useInterval(() => setI(x => x + 1), everyMs, [list.join(',')]);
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
  const cur = list.length ? list[i % list.length] : '';
  return <div className="wall" data-testid="wall" data-board={cur}>
    <StaleBand />
    <div className="wall-top" data-testid="wall-top">
      {strip ? <div className="wall-strip" data-testid="wall-strip"><Verdict v={v} /></div> : <span className="grow" />}
      <span className="wall-clock" data-testid="wall-clock">{fmtSec(now)}</span>
      <span className="muted" data-testid="wall-received">{t('wall.received', { at: receivedMs ? fmtSec(receivedMs) : t('band.never') })}</span>
      {list.length > 1 ? <span className="muted" data-testid="wall-place">{t('wall.place', { i: (i % list.length) + 1, n: list.length })}</span> : null}
    </div>
    {r.error && r.data ? <p className="warn" role="status" data-testid="wall-def-stale">{t('wall.def_stale')}</p> : null}
    <div className="wall-body">
      {r.error && !r.data ? <p className="err" role="alert">{t('wall.cannot', { uid })} — {t('common.retrying')}</p>
        : !list.length ? <Loading /> : <Boundary title={t('page.wall')}><WallCtx.Provider value={true}><Board key={cur} uid={cur} /></WallCtx.Provider></Boundary>}
    </div>
    {exit && <a className="wall-exit" href={href(['summary'])}>{t('wall.exit')}</a>}
  </div>;
}
// (a failure in what it shows is retried like a widget's; the band, the clock and the way out stay)
export const Wall = WallFrame;
