// EMS web: login, routes (all state in the hash URL), navigation, focus. Times are stored in UTC and shown in display_tz.
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from './strings';
import { api, go, href, useRoute } from './lib';
import { Page } from './ui';
import { SummaryProvider, Board, Wall } from './board';
import { Signals, Signal, Alerts, Admin, ADMIN_TABS } from './pages';

function Login({ onDone, expired }) {
  const [login, setLogin] = useState(''); const [password, setPassword] = useState(''); const [err, setErr] = useState('');
  useEffect(() => { document.title = t('login.title'); }, []);
  const submit = async e => {
    e.preventDefault();
    try { onDone(await api('/api/v1/login', { method: 'POST', body: JSON.stringify({ login, password }) })); } catch (x) { setErr(x.message); }
  };
  return <main id="main"><form className="login" onSubmit={submit}><h1>{t('login.title')}</h1>
    {expired && <p className="band-info" role="alert">{t('login.expired')}</p>}
    <label className="block">{t('login.login')}<input value={login} onChange={e => setLogin(e.target.value)} autoComplete="username" /></label>
    <label className="block">{t('login.password')}<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></label>
    <button type="submit">{t('login.submit')}</button><div role="alert">{err && <p className="err">{err}</p>}</div></form></main>;
}

function SummaryPage() {
  const [title, setTitle] = useState(null);
  return <Page title={title || t('page.summary')}><Board uid="t1-summary" onTitle={setTitle} /></Page>;
}
function BoardPage({ uid }) {
  const [title, setTitle] = useState(null);
  return <Page title={title || t('page.board', { uid })}><Board uid={uid} onTitle={setTitle} /></Page>;
}
const NotFound = ({ text }) => <Page title={t('page.notfound')}><p>{text || t('notfound.text')}</p><p><a href={href(['summary'])}>{t('notfound.back')}</a></p></Page>;

// route -> { page, key } or { redirect }. Aliases and role redirects replace the history entry (no back-button trap).
function resolve({ parts, query }, me) {
  const [a, b, ...rest] = parts;
  if (me.role === 'wall') return a === 'wall' && b && !rest.length ? { wall: b } : { redirect: href(['wall', 'wall-rotate']) };
  if (!a) return { redirect: href(['summary']) };
  if (a === 'wall' && b && !rest.length) return { wall: b };
  if (a === 'summary' && !b) return { key: 'summary', page: <SummaryPage /> };
  if (a === 'board' && b === 't1-summary' && !rest.length) return { redirect: href(['summary']) };
  if (a === 'board' && b && !rest.length) return { key: `board/${b}`, page: <BoardPage uid={b} /> };
  if (a === 'signals' && !b) return { key: 'signals', page: <Signals query={query} /> };
  if (a === 'signals' && /^[1-9]\d{0,9}$/.test(b || '') && !rest.length) return { key: `signal/${b}`, page: <Signal id={b} /> };
  if (a === 'alerts' && !b) return { key: 'alerts', page: <Alerts query={query} /> };
  if (a === 'admin') {
    if (me.role !== 'admin') return { key: 'forbidden', page: <NotFound text={t('common.forbidden')} /> };
    if (!b) return { redirect: href(['admin', 'signals']) };
    if (ADMIN_TABS.includes(b) && !rest.length) return { key: `admin/${b}`, page: <Admin tab={b} /> };
  }
  return { key: 'notfound', page: <NotFound /> };
}

function App() {
  const [me, setMe] = useState(undefined); const [expired, setExpired] = useState(false);
  const route = useRoute();
  const recheck = useCallback(() => api('/api/v1/me').then(setMe, () => setMe(null)), []);
  useEffect(() => {
    recheck();
    const out = () => { setExpired(true); setMe(null); };
    window.addEventListener('ems-logout', out); window.addEventListener('ems-recheck', recheck);
    return () => { window.removeEventListener('ems-logout', out); window.removeEventListener('ems-recheck', recheck); };
  }, [recheck]);
  const r = me ? resolve(route, me) : null;
  useEffect(() => { if (r && r.redirect) go(r.redirect, { replace: true }); });
  // the page changed (not a filter, not the first load): focus its heading so a screen reader starts there
  const pageKey = r && (r.key || (r.wall && `wall/${r.wall}`));
  const prevKey = useRef(null);
  useEffect(() => {
    if (pageKey && prevKey.current && prevKey.current !== pageKey) { const h = document.querySelector('main h1'); if (h) h.focus(); }
    if (pageKey) prevKey.current = pageKey;
  }, [pageKey]);
  if (me === undefined) return null;
  if (!me) return <Login expired={expired} onDone={u => { setExpired(false); setMe(u); }} />;
  if (!r || r.redirect) return null;
  const logout = () => api('/api/v1/logout', { method: 'POST' }).finally(() => { setExpired(false); setMe(null); });
  if (r.wall) return <SummaryProvider><main id="main" className="wall-main" tabIndex={-1}><Page title={t('page.wall')}><Wall key={r.wall} uid={r.wall} exit={me.role !== 'wall'} /></Page></main></SummaryProvider>;
  const cur = route.parts[0] || 'summary';
  const link = (to, label) => <a href={href([to])} aria-current={cur === to ? 'page' : undefined}>{label}</a>;
  return <SummaryProvider>
    <a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main').focus(); }}>{t('nav.skip')}</a>
    <nav aria-label={t('nav.main')}><b>{t('app.name')}</b>
      {link('summary', t('nav.summary'))}{link('signals', t('nav.signals'))}{link('alerts', t('nav.alerts'))}
      <a href={href(['wall', 'wall-rotate'])}>{t('nav.wall')}</a>{me.role === 'admin' && link('admin', t('nav.admin'))}
      <span className="grow" /><span className="muted">{t('nav.user', { login: me.login, role: me.role })}</span><button type="button" onClick={logout}>{t('nav.logout')}</button></nav>
    <main id="main" tabIndex={-1}>{r.page}</main>
  </SummaryProvider>;
}

createRoot(document.getElementById('root')).render(<App />);
