// EMS web: login, widget boards, wall rotation, minimal admin. Times shown in Asia/Seoul; storage is UTC.
import { createRoot } from 'react-dom/client';
import { Component, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

const TZ = 'Asia/Seoul';
const fmt = (d, opts) => (d ? new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, hour12: false, ...opts }).format(new Date(d)) : '—');
const hhmm = d => fmt(d, { hour: '2-digit', minute: '2-digit' });
const full = d => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dur = s => (s < 60 ? `${s}초` : s < 3600 ? `${Math.floor(s / 60)}분` : `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`);
const LABEL = { green: '정상', amber: '주의', red: '위험', gray: '모름', hold: '홀드' };
const cls = (state, grayKind) => (state === 'gray' ? (grayKind === 'hold' ? 's-hold' : 's-gray') : `s-${state}`);
const label = (state, grayKind) => (state === 'gray' ? (grayKind === 'hold' ? LABEL.hold : LABEL.gray) : LABEL[state] || state);

// Timer/subscription registry: every interval and in-flight request is counted so leaks are visible (T-TIMER).
const reg = (window.__ems = window.__ems || { timers: new Set(), fetches: new Set() });
function useInterval(fn, ms, deps = []) {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    if (!ms) return undefined;
    const id = setInterval(() => saved.current(), ms);
    reg.timers.add(id);
    return () => { clearInterval(id); reg.timers.delete(id); };
  }, [ms, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}
function useTimeout(fn, ms, deps = []) {
  useEffect(() => {
    const id = setTimeout(() => { reg.timers.delete(id); fn(); }, ms);
    reg.timers.add(id);
    return () => { clearTimeout(id); reg.timers.delete(id); };
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
}
async function api(path, opts = {}) {
  const ctl = new AbortController();
  reg.fetches.add(ctl);
  const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(path, { credentials: 'same-origin', headers: opts.body ? { 'content-type': 'application/json' } : {}, ...opts, signal: opts.signal || ctl.signal });
    const body = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    if (r.status === 401) { window.dispatchEvent(new Event('ems-logout')); throw Object.assign(new Error('login required'), { status: 401 }); }
    if (!r.ok) throw Object.assign(new Error((body && (body.errors || [body.error]).join('\n')) || `HTTP ${r.status}`), { status: r.status, body });
    return body;
  } finally { clearTimeout(t); reg.fetches.delete(ctl); }
}
// fetch tied to a component's life: aborted on unmount
function useApi(path, refreshMs) {
  const [st, setSt] = useState({ data: null, error: null, at: null });
  const load = useCallback(() => {
    const ctl = new AbortController();
    api(path, { signal: ctl.signal }).then(data => setSt({ data, error: null, at: Date.now() }), e => { if (e.name !== 'AbortError') setSt(s => ({ ...s, error: e })); });
    return ctl;
  }, [path]);
  const ctlRef = useRef(null);
  useEffect(() => { ctlRef.current = load(); return () => ctlRef.current && ctlRef.current.abort(); }, [load]);
  useInterval(() => { if (ctlRef.current) ctlRef.current.abort(); ctlRef.current = load(); }, refreshMs, [load]);
  return st;
}

// --- summary shared by widgets + "data stopped" band decided in the browser (FR-SELF-3)
const SummaryCtx = createContext({ data: null, error: null });
function SummaryProvider({ children }) {
  const s = useApi('/api/v1/summary', 5000);
  const last = useRef(null);
  if (s.data) last.current = s.data;
  const [, tick] = useState(0);
  useInterval(() => tick(x => x + 1), 1000);
  const d = last.current;
  const hb = d && d.platform.last_heartbeat_utc ? new Date(d.platform.last_heartbeat_utc).getTime() : null;
  const staleMs = ((d && d.platform.self_stale_s) || 30) * 1000;
  const stopped = !d ? !!s.error : hb == null || Date.now() - hb > staleMs;
  return (
    <SummaryCtx.Provider value={{ data: d, error: s.error }}>
      {stopped && <div className="band" role="alert" data-testid="stale-band">데이터가 멈춤 — 마지막 갱신 {hb ? hhmm(hb) : '없음'}</div>}
      {children}
    </SummaryCtx.Provider>
  );
}

// --- widgets (registry). Each one is isolated: its error shows only in its own box (FR-BRD-5).
class Boundary extends Component {
  constructor(p) { super(p); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { /* contained */ }
  render() { return this.state.failed ? <div className="widget failed" style={this.props.style}><h3>{this.props.title}</h3>불러오기 실패</div> : this.props.children; }
}
function needSummary() {
  const { data, error } = useContext(SummaryCtx);
  if (!data && error) throw error;
  return data;
}
function CategoryTiles() {
  const d = needSummary();
  if (!d) return <div className="muted">불러오는 중…</div>;
  return (
    <div className="tiles">
      {d.tiles.map(t => (
        <div key={t.code} className={`tile ${cls(t.state, t.gray_kind)}`} data-testid={`tile-${t.code}`} data-state={t.state}>
          <div className="name">{t.name}</div>
          <div className="label">{t.empty ? '신호 없음' : label(t.state, t.gray_kind)}</div>
          <div className="counts">정상 {t.counts.green} · 주의 {t.counts.amber} · 위험 {t.counts.red}<br />모름 {t.counts.gray_unknown} · 홀드 {t.counts.gray_hold}</div>
        </div>
      ))}
    </div>
  );
}
function RedList() {
  const d = needSummary();
  if (!d) return null;
  if (!d.red.length) return <div>위험 없음</div>;
  return <table><thead><tr><th>신호</th><th>대상</th><th>시작</th><th>지속</th><th>값·사유</th></tr></thead><tbody>
    {d.red.map(r => <tr key={r.id}><td><span className="pill s-red">위험</span> {r.name}</td><td>{r.target}</td><td>{hhmm(r.since_utc)}</td><td>{dur(r.duration_s)}</td><td>{r.value ?? ''} {r.reason_code || ''}</td></tr>)}
  </tbody></table>;
}
function GrayList() {
  const d = needSummary();
  if (!d) return null;
  return <>
    {!d.unknown_gray.length ? <div>모름 없음</div> : <table><thead><tr><th>신호</th><th>대상</th><th>사유</th><th>부터</th></tr></thead><tbody>
      {d.unknown_gray.map(r => <tr key={r.id}><td><span className="pill s-gray">모름</span> {r.name}</td><td>{r.target}</td><td><code>{r.reason_code}</code></td><td>{hhmm(r.since_utc)}</td></tr>)}
    </tbody></table>}
    {d.hold_gray_count > 0 && <div className="muted">홀드 {d.hold_gray_count}건(접힘)</div>}
  </>;
}
function PlatformStatus() {
  const d = needSummary();
  if (!d) return null;
  const p = d.platform;
  return <div>
    플랫폼 <span className={`pill ${cls(p.state)}`}>{label(p.state)}</span>{p.reason_code ? <span className="muted"> {p.reason_code}</span> : null}
    {' · '}마지막 수집 사이클 {full(p.last_heartbeat_utc)} ({p.cycle_ms ?? '—'}ms) · 오늘 전이 {d.transitions_today} · 열린 알림 {d.open_alerts} · 재기동 {p.restart_count ?? '—'}
  </div>;
}
function SignalTable() {
  const s = useApi('/api/v1/signals', 10000);
  if (s.error && !s.data) throw s.error;
  if (!s.data) return null;
  return <table><thead><tr><th>상태</th><th>신호</th><th>분류</th><th>대상</th><th>값</th><th>사유</th><th>마지막 표본</th></tr></thead><tbody>
    {s.data.map(r => <tr key={r.id}><td><span className={`pill ${cls(r.state, r.gray_kind)}`}>{label(r.state, r.gray_kind)}</span></td><td>{r.name}</td><td>{r.category}</td><td>{r.target}</td><td>{r.last_value ?? ''}</td><td>{r.last_reason_code || ''}</td><td>{hhmm(r.last_sample_utc)}</td></tr>)}
  </tbody></table>;
}
const WIDGETS = {
  category_tiles: { title: '신호 분류', C: CategoryTiles }, red_list: { title: '위험 목록', C: RedList }, unknown_gray_list: { title: '모름 목록', C: GrayList },
  platform_status: { title: '플랫폼 자기 상태', C: PlatformStatus }, signal_table: { title: '신호 전체', C: SignalTable },
};

function Board({ uid }) {
  const b = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, 60000);
  if (b.error && !b.data) return <div className="err">보드를 열 수 없습니다: {uid}</div>;
  if (!b.data) return <div className="muted">불러오는 중…</div>;
  return (
    <div className="grid" data-testid={`board-${uid}`}>
      {(b.data.definition.widgets || []).map(w => {
        const spec = WIDGETS[w.kind];
        const style = { gridColumn: `span ${w.w || 12}` };
        if (!spec) return <div key={w.id} className="widget failed" style={style}>알 수 없는 위젯: {w.kind}</div>;
        return <Boundary key={w.id} title={w.title || spec.title} style={style}><div className="widget" style={style} data-widget={w.kind}><h3>{w.title || spec.title}</h3><spec.C {...(w.options || {})} /></div></Boundary>;
      })}
    </div>
  );
}

function Wall({ uid }) {
  const r = useApi(`/api/v1/boards/${encodeURIComponent(uid)}`, 0);
  const [i, setI] = useState(0);
  const def = r.data && r.data.definition;
  useInterval(() => setI(x => x + 1), def && def.boards.length > 1 ? def.interval_s * 1000 : 0, [def]);
  if (r.error) return <div className="err">전시 정의를 열 수 없습니다: {uid}</div>;
  if (!def) return null;
  const cur = def.boards[i % def.boards.length];
  return <div className="wall" data-testid="wall"><Board key={cur} uid={cur} /></div>;
}

const ADMIN_TABS = ['targets', 'sources', 'signals', 'policies', 'channels', 'boards', 'users'];
function Admin() {
  const [tab, setTab] = useState('signals');
  const [rows, setRows] = useState([]);
  const [text, setText] = useState('{}');
  const [editKey, setEditKey] = useState(null);
  const [msg, setMsg] = useState('');
  const keyOf = r => (tab === 'boards' ? r.uid : r.id);
  const load = useCallback(() => api(`/api/v1/admin/${tab}`).then(setRows, e => setMsg(e.message)), [tab]);
  useEffect(() => { load(); setEditKey(null); setText('{}'); setMsg(''); }, [load]);
  const save = async () => {
    let body;
    try { body = JSON.parse(text); } catch { setMsg('JSON 형식이 아닙니다'); return; }
    try {
      await api(editKey == null ? `/api/v1/admin/${tab}` : `/api/v1/admin/${tab}/${encodeURIComponent(editKey)}`, { method: editKey == null ? 'POST' : 'PUT', body: JSON.stringify(body) });
      setMsg('저장했습니다 — 다음 수집 사이클부터 반영'); load();
    } catch (e) { setMsg(e.message); }
  };
  const cols = rows[0] ? Object.keys(rows[0]).filter(k => !/json$/.test(k)).slice(0, 8) : [];
  return <div>
    <div className="tabs">{ADMIN_TABS.map(t => <button key={t} className={t === tab ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>
    <div className="admin">
      <div className="widget"><table><thead><tr>{cols.map(c => <th key={c}>{c}</th>)}<th /></tr></thead><tbody>
        {rows.map(r => <tr key={keyOf(r)}>{cols.map(c => <td key={c}>{String(r[c] ?? '')}</td>)}<td><button onClick={() => { setEditKey(keyOf(r)); const { id, uid, ...rest } = r; setText(JSON.stringify(tab === 'boards' ? r : rest, null, 2)); }}>고치기</button></td></tr>)}
      </tbody></table></div>
      <div className="widget">
        <h3>{editKey == null ? '새로 만들기' : `고치기: ${editKey}`} — 지우기 대신 enabled: false</h3>
        <textarea value={text} onChange={e => setText(e.target.value)} spellCheck={false} />
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}><button onClick={save}>저장</button><button onClick={() => { setEditKey(null); setText('{}'); }}>새로</button></div>
        {msg && <div className="err">{msg}</div>}
      </div>
    </div>
  </div>;
}

function Login({ onDone }) {
  const [login, setLogin] = useState(''); const [password, setPassword] = useState(''); const [err, setErr] = useState('');
  const submit = async e => {
    e.preventDefault();
    try { onDone(await api('/api/v1/login', { method: 'POST', body: JSON.stringify({ login, password }) })); } catch (x) { setErr(x.message); }
  };
  return <form className="login" onSubmit={submit}><h2>EMS</h2>
    <input placeholder="계정" value={login} onChange={e => setLogin(e.target.value)} autoComplete="username" />
    <input placeholder="비밀번호" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" />
    <button type="submit">로그인</button>{err && <div className="err">{err}</div>}</form>;
}

function useHash() {
  const [h, setH] = useState(location.hash);
  useEffect(() => { const f = () => setH(location.hash); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return h;
}

function App() {
  const [me, setMe] = useState(undefined);
  const hash = useHash();
  useEffect(() => { api('/api/v1/me').then(setMe, () => setMe(null)); const f = () => setMe(null); window.addEventListener('ems-logout', f); return () => window.removeEventListener('ems-logout', f); }, []);
  if (me === undefined) return null;
  if (!me) return <Login onDone={setMe} />;
  const [, route = '', arg] = hash.split('/');
  const wall = route === 'wall' || me.role === 'wall';
  const logout = () => api('/api/v1/logout', { method: 'POST' }).finally(() => setMe(null));
  let body;
  if (wall) body = <Wall uid={route === 'wall' && arg ? arg : 'wall-rotate'} />;
  else if (route === 'admin' && me.role === 'admin') body = <Admin />;
  else body = <Board key={arg || 't1-summary'} uid={arg || 't1-summary'} />;
  return <SummaryProvider>
    {!wall && <nav><b>EMS</b><a href="#/board/t1-summary">요약</a><a href="#/wall/wall-rotate">전시</a>{me.role === 'admin' && <a href="#/admin">관리</a>}<span className="grow" /><span className="muted">{me.login} ({me.role})</span><button onClick={logout}>로그아웃</button></nav>}
    <main>{body}</main>
  </SummaryProvider>;
}

createRoot(document.getElementById('root')).render(<App />);
