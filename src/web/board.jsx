// Boards: the summary shared by widgets, the "data stopped" band (decided in the browser, FR-SELF-3), widgets, the wall.
import { Component, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { t } from './strings';
import { reg, useApi, useInterval, setDisplayTz, hhmm, full, dur, href } from './lib';
import { StateBadge, Shape, stateCls, stateLabel, Loading } from './ui';

const SummaryCtx = createContext({ data: null, error: null });
export const useSummary = () => useContext(SummaryCtx);   // (a screen that reads it is drawn again when the display zone or a site rule arrives)
export function SummaryProvider({ children }) {
  const s = useApi('/api/v1/summary', 5000);
  const last = useRef(null);
  if (s.data) { last.current = s.data; setDisplayTz(s.data.platform.display_tz); }
  const d = last.current;
  const value = useMemo(() => ({ data: d, error: s.error }), [d, s.error]);
  return <SummaryCtx.Provider value={value}><StaleBand />{children}</SummaryCtx.Provider>;
}
// its own 1-second clock, so only the band re-renders every second
function StaleBand() {
  const { data: d, error } = useContext(SummaryCtx);
  const [, tick] = useState(0);
  useInterval(() => tick(x => x + 1), 1000);
  const hb = d && d.platform.last_heartbeat_utc ? new Date(d.platform.last_heartbeat_utc).getTime() : null;
  const staleMs = ((d && d.platform.self_stale_s) || 30) * 1000;
  const stopped = !d ? !!error : hb == null || Date.now() - hb > staleMs;
  return stopped ? <div className="band" role="alert" data-testid="stale-band">{t('band.stopped', { at: hb ? hhmm(hb) : t('band.never') })}</div> : null;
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
const signalLink = r => <a href={href(['signals', String(r.id)])}>{r.name}</a>;
function CategoryTiles() {
  const d = needSummary();
  if (!d || !d.tiles) return <Loading />;   // (a wall account's summary has only what its boards show: a widget added just now waits for the next one)
  return <div className="tiles">
    {d.tiles.map(x => (
      <div key={x.code} className={`tile ${stateCls(x.state, x.gray_kind)}`} data-testid={`tile-${x.code}`} data-state={x.state}>
        <div className="name">{x.name}</div>
        <div className="label"><Shape state={x.state} grayKind={x.gray_kind} /> {x.empty ? t('tile.empty') : stateLabel(x.state, x.gray_kind)}</div>
        <div className="counts">{t('tile.counts', { g: x.counts.green, a: x.counts.amber, r: x.counts.red, u: x.counts.gray_unknown, h: x.counts.gray_hold })}</div>
      </div>
    ))}
  </div>;
}
function RedList() {
  const d = needSummary();
  if (!d || !d.red) return null;
  if (!d.red.length) return <p>{t('red.none')}</p>;
  return <table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.since')}</th><th scope="col">{t('col.duration')}</th><th scope="col">{t('col.value_reason')}</th></tr></thead><tbody>
    {d.red.map(r => <tr key={r.id}><td><StateBadge state="red" /> {signalLink(r)}</td><td>{r.target}</td><td>{hhmm(r.since_utc)}</td><td>{dur(r.duration_s)}</td><td>{r.value ?? ''} <code>{r.reason_code || ''}</code></td></tr>)}
  </tbody></table>;
}
function GrayList() {
  const d = needSummary();
  if (!d || !d.unknown_gray) return null;
  return <>
    {!d.unknown_gray.length ? <p>{t('gray.none')}</p> : <table><thead><tr><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.from')}</th></tr></thead><tbody>
      {d.unknown_gray.map(r => <tr key={r.id}><td><StateBadge state="gray" /> {signalLink(r)}</td><td>{r.target}</td><td><code>{r.reason_code}</code></td><td>{hhmm(r.since_utc)}</td></tr>)}
    </tbody></table>}
    {d.hold_gray_count > 0 && <p className="muted">{t('gray.hold_folded', { n: d.hold_gray_count })}</p>}
  </>;
}
function PlatformStatus() {
  const d = needSummary();
  if (!d || !('open_alerts' in d)) return null;
  const p = d.platform;
  return <p>{t('platform.label')} <StateBadge state={p.state} />{p.reason_code ? <code> {p.reason_code}</code> : null}{' · '}
    {t('platform.line', { at: full(p.last_heartbeat_utc), ms: p.cycle_ms ?? t('common.none'), tr: d.transitions_today, al: d.open_alerts, rc: p.restart_count ?? t('common.none') })}</p>;
}
export function SignalTable({ rows }) {
  const s = useApi(rows ? null : '/api/v1/signals', 10000);
  const data = rows || s.data;
  if (s.error && !data) throw s.error;
  if (!data) return null;
  return <div className="scroll"><table><thead><tr><th scope="col">{t('col.state')}</th><th scope="col">{t('col.signal')}</th><th scope="col">{t('col.category')}</th><th scope="col">{t('col.target')}</th><th scope="col">{t('col.value')}</th><th scope="col">{t('col.reason')}</th><th scope="col">{t('col.last_sample')}</th></tr></thead><tbody>
    {data.map(r => <tr key={r.id}><td><StateBadge state={r.state} grayKind={r.gray_kind} />{r.hold_kind && r.raw_state ? <span className="raw-state" data-raw={r.raw_state}> · {t('mw.real')} <Shape state={r.raw_state} grayKind={null} /> {stateLabel(r.raw_state, null)}</span> : null}</td><td>{signalLink(r)}</td><td>{r.category}</td><td>{r.target}</td><td>{r.last_value ?? ''}</td><td><code>{r.last_reason_code || ''}</code></td><td>{hhmm(r.last_sample_utc)}</td></tr>)}
  </tbody></table></div>;
}
const WIDGETS = { category_tiles: CategoryTiles, red_list: RedList, unknown_gray_list: GrayList, platform_status: PlatformStatus, signal_table: () => <SignalTable /> };

export function Board({ uid, onTitle }) {
  const b = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, 60000);
  const title = b.data && b.data.title;
  useEffect(() => { if (title && onTitle) onTitle(title); }, [title, onTitle]);
  if (b.error && !b.data) return <p className="err" role="alert">{t('board.cannot', { uid })}</p>;
  if (!b.data) return <Loading />;
  return <div className="grid" data-testid={`board-${uid}`}>
    {(b.data.definition.widgets || []).map(w => {
      const C = WIDGETS[w.kind];
      const title = w.title || t(`w.${w.kind}`);
      const style = { gridColumn: `span ${w.w || 12}` };
      if (!C) return <section key={w.id} className="widget failed" style={style}>{t('board.unknown_widget', { kind: w.kind })}</section>;
      return <Boundary key={w.id} title={title} style={style}><section className="widget" style={style} data-widget={w.kind}><h2>{title}</h2><C {...(w.options || {})} /></section></Boundary>;
    })}
  </div>;
}

// the wall: a rotation shows its boards in turn, a plain board stays; while the definition cannot be read it tries again
// (every 15 s); a definition changed under 관리 reaches the wall within a minute
export function Wall({ uid, exit }) {
  const [failing, setFailing] = useState(false);
  const r = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, failing ? 15000 : 60000);
  useEffect(() => { setFailing(!!r.error && !r.data); }, [r.error, r.data]);
  const [i, setI] = useState(0);
  const def = r.data && r.data.definition;
  const list = r.data ? (r.data.kind === 'rotation' ? (def.boards || []) : [r.data.uid]) : [];
  const everyMs = list.length > 1 ? Math.max(5, def.interval_s || 30) * 1000 : 0;
  useInterval(() => setI(x => x + 1), everyMs, [list.join(',')]);
  return <div className="wall" data-testid="wall" data-board={list.length ? list[i % list.length] : ''}>
    {exit && <a className="wall-exit" href={href(['summary'])}>{t('wall.exit')}</a>}
    {r.error && !r.data ? <p className="err" role="alert">{t('wall.cannot', { uid })} — {t('common.retrying')}</p>
      : !list.length ? <Loading /> : <Board key={list[i % list.length]} uid={list[i % list.length]} />}
  </div>;
}
