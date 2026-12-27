// MMP web: login, routes (all state in the hash URL), navigation, focus. Times are stored in UTC and shown in display_tz.
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from './strings';
import { api, go, href, useRoute, useInterval, confirmDiscard } from './lib';
import { Page } from './ui';
import { SummaryProvider, SummaryVerdict, Board, Wall } from './board';
import { Overview, Service, System } from './services';
import { Signals, Signal, Admin, ADMIN_TABS } from './pages';
import { Alerts, clearDrafts } from './alerts';
import { MaintProvider, MaintBanner, MaintPage } from './maint';
import { MonthlyReport } from './report';

// why a sign-in was refused, in the words of the screen (which accounts exist is not told: one sentence for every wrong pair)
const loginError = x => {
  const code = x.body && x.body.error;
  if (['directory_password_expired', 'directory_paused', 'directory_unavailable'].includes(code)) return t(`login.${code}`);
  if (x.status === 401 || x.status === 400) return t('login.wrong');
  if (x.status === 429 && code !== 'busy') return t('login.wait');
  return x.status === 429 || x.status === 503 ? t('login.busy') : t('login.failed');
};

function Login({ onDone, expired }) {
  const [login, setLogin] = useState(''); const [password, setPassword] = useState(''); const [err, setErr] = useState('');
  const head = useRef(null);
  useEffect(() => { document.title = t('login.title'); if (expired && head.current) head.current.focus(); }, [expired]);
  // one sign-in at a time: a second press while the directory is slow would spend another of the account's tries there
  const [busy, setBusy] = useState(false); const sending = useRef(false);
  const submit = async e => {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true; setBusy(true); setErr('');
    try { onDone(await api('/api/v1/login', { method: 'POST', body: JSON.stringify({ login, password }), timeoutMs: 15000 })); } catch (x) { setErr(loginError(x)); } finally { sending.current = false; setBusy(false); }
  };
  return <main id="main"><form className="login" onSubmit={submit}><h1 ref={head} tabIndex={-1}>{t('login.title')}</h1>
    {expired && <p className="band-info" role="alert">{t('login.expired')}</p>}
    <label className="block">{t('login.login')}<input value={login} onChange={e => setLogin(e.target.value)} autoComplete="username" /></label>
    <label className="block">{t('login.password')}<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></label>
    <button type="submit" disabled={busy}>{busy ? t('login.checking') : t('login.submit')}</button><div role="alert">{err && <p className="err">{err}</p>}</div></form></main>;
}

// the signed-in person's own password
function Account({ me }) {
  return me.auth === 'ldap' ? <Page title={t('account.title')}><p>{t('account.directory')}</p></Page> : <OwnPassword />;
}
function OwnPassword() {
  const [v, setV] = useState({ cur: '', nw: '', again: '' }); const [err, setErr] = useState({}); const [done, setDone] = useState(false); const [busy, setBusy] = useState(false);
  const set = k => e => { const x = e.target.value; setV(o => ({ ...o, [k]: x })); };
  const submit = async e => {
    e.preventDefault(); setDone(false);
    const f = {};
    if (!v.cur) f.cur = t('account.need_current');
    if (v.nw.length < 12 || v.nw.length > 1024) f.nw = t('account.length'); else if (v.nw === v.cur) f.nw = t('account.same');
    if (v.again !== v.nw) f.again = t('account.mismatch');
    setErr(f);
    if (Object.keys(f).length) return;
    setBusy(true);
    try {
      await api('/api/v1/me/password', { method: 'POST', body: JSON.stringify({ current_password: v.cur, new_password: v.nw }) });
      setV({ cur: '', nw: '', again: '' }); setDone(true);
    } catch (x) {
      setErr(x.body && x.body.error === 'wrong_password' ? { cur: t('account.wrong') } : { form: x.status === 429 ? t('account.wait') : x.status === 409 ? t('account.changed') : x.message });
    } finally { setBusy(false); }
  };
  const field = (k, label, auto) => <label className="block">{label}
    <input type="password" value={v[k]} onChange={set(k)} autoComplete={auto} aria-invalid={err[k] ? 'true' : undefined} aria-describedby={err[k] ? `acc-${k}-err` : undefined} />
    {err[k] && <span className="err" id={`acc-${k}-err`}>{err[k]}</span>}</label>;
  return <Page title={t('account.title')}><form className="account" onSubmit={submit} noValidate>
    <p className="muted">{t('account.hint')}</p>
    {field('cur', t('account.current'), 'current-password')}{field('nw', t('account.new'), 'new-password')}{field('again', t('account.again'), 'new-password')}
    <button type="submit" disabled={busy}>{t('account.submit')}</button>
    <div role="alert">{err.form && <p className="err">{err.form}</p>}</div><div role="status">{done && <p className="ok">{t('account.done')}</p>}</div>
  </form></Page>;
}

function BoardPage({ uid }) {
  const [title, setTitle] = useState(null);
  return <Page title={title || t('page.board', { uid })}>{uid === 't1-summary' ? <SummaryVerdict /> : null}<Board uid={uid} onTitle={setTitle} /></Page>;
}
const NotFound = ({ text }) => <Page title={t('page.notfound')}><p>{text || t('notfound.text')}</p><p><a href={href(['summary'])}>{t('notfound.back')}</a></p></Page>;

const isId = b => /^[1-9]\d{0,9}$/.test(b || '') && Number(b) <= 2147483647;
// route -> { page, key } or { redirect }. Aliases and role redirects replace the history entry (no back-button trap).
function resolve({ parts, query }, me) {
  const [a, b, ...rest] = parts;
  if (me.role === 'wall') { const home = me.wall_board_uid || 'wall-rotate'; return a === 'wall' && b === home && !rest.length ? { wall: b } : { redirect: href(['wall', home]) }; }
  if (!a) return { redirect: href(['summary']) };
  if (a === 'wall' && b && !rest.length) return { wall: b };
  if (a === 'summary' && !b) return { key: 'summary', page: <Overview me={me} /> };
  if ((a === 'services' || a === 'systems') && !b) return { redirect: href(['summary']) };   // (the overview is the list of them)
  if (a === 'services' && isId(b) && !rest.length) return { key: `service/${b}`, page: <Service key={b} id={b} /> };
  if (a === 'systems' && isId(b) && !rest.length) return { key: `system/${b}`, page: <System key={b} id={b} /> };
  if (a === 'board' && b && !rest.length) return { key: `board/${b}`, page: <BoardPage key={b} uid={b} /> };
  if (a === 'signals' && !b) return { key: 'signals', page: <Signals query={query} /> };
  if (a === 'signals' && isId(b) && !rest.length) return { key: `signal/${b}`, page: <Signal key={`${b}:${me.role}`} id={b} query={query} me={me} /> };   // (another role: what was read as the role before is not kept on the screen)
  if (a === 'alerts' && !b) return { key: 'alerts', page: <Alerts key={`${me.login}:${me.role}`} query={query} me={me} /> };
  if (a === 'reports' && b === 'monthly' && !rest.length) return { key: 'report', page: <MonthlyReport query={query} /> };
  if (a === 'maintenance' && !b) return { key: 'maintenance', page: <MaintPage key={`${me.login}:${me.role}`} me={me} /> };
  if (a === 'account' && !b) return { key: 'account', page: <Account key={`${me.login}:${me.auth}`} me={me} /> };
  if (a === 'admin') {
    if (me.role !== 'admin') return { key: 'forbidden', page: <NotFound text={t('common.forbidden')} /> };
    if (!b) return { redirect: href(['admin', 'signals']) };
    if (ADMIN_TABS.includes(b) && !rest.length) return { key: `admin/${b}`, page: <Admin tab={b} query={query} /> };
  }
  return { key: 'notfound', page: <NotFound /> };
}

function App() {
  const [me, setMeRaw] = useState(undefined); const [expired, setExpired] = useState(false); const [waiting, setWaiting] = useState(null); const [outErr, setOutErr] = useState(false);
  const route = useRoute();
  // who is signed in: every change gets a number, and a /me answer that started before a later change is dropped
  const meSeq = useRef(0);
  const setMe = useCallback(v => { meSeq.current++; setMeRaw(v); }, []);
  // one question at a time: the timer does not start another while one is on its way (a slow answer is not thrown away
  // for a newer question); an explicit recheck does
  const asking = useRef(0);
  const recheck = useCallback(soft => {
    if (soft === true && asking.current > 0) return;
    const n = ++meSeq.current; asking.current++;
    // only "not signed in" (401) shows the login. A server that cannot answer just now (network, storage away, restart)
    // keeps the session, and a screen that was opened meanwhile waits and asks again — a wall comes back by itself. Whether
    // MMP itself answers (its database is away) is said: another person has to be called
    api('/api/v1/me').then(v => { if (n === meSeq.current) { setWaiting(null); setMeRaw(v); } }, e => { if (n === meSeq.current) { if (e.status === 401) { setWaiting(null); setMeRaw(null); } else setWaiting(e.body && e.body.error === 'storage_unavailable' ? 'login.waiting_db' : 'login.waiting'); } }).finally(() => { asking.current--; });
  }, []);
  useInterval(() => recheck(true), me ? 60000 : me === undefined ? 5000 : 0, [recheck]);   // a role changed under 관리 (viewer -> wall) applies within a minute
  useEffect(() => {
    recheck();
    // a 401 on some request: asked again with the cookie the browser has now (a request sent before a password change
    // carries the old one) — the login shows only when that says so too
    const out = () => { const n = ++meSeq.current; asking.current++; api('/api/v1/me').then(v => { if (n === meSeq.current) setMeRaw(v); }, e => { if (n === meSeq.current && e.status === 401) { setExpired(true); setMeRaw(null); } }).finally(() => { asking.current--; }); };
    const again = () => recheck();
    window.addEventListener('mmp-logout', out); window.addEventListener('mmp-recheck', again);
    return () => { window.removeEventListener('mmp-logout', out); window.removeEventListener('mmp-recheck', again); };
  }, [recheck, setMe]);
  useEffect(() => { if (me === null) clearDrafts(); }, [me]);   // signed out: nothing typed for an alert is kept for whoever signs in next
  const r = me ? resolve(route, me) : null;
  useEffect(() => { if (r && r.redirect) go(r.redirect, { replace: true }); });
  // the page changed (not a filter, not the first load): focus its heading so a screen reader starts there
  const pageKey = r && (r.key || (r.wall && `wall/${r.wall}`));
  const prevKey = useRef(null);
  useEffect(() => {
    if (pageKey && prevKey.current && prevKey.current !== pageKey) { const h = document.querySelector('main h1'); if (h) h.focus(); }
    if (pageKey) prevKey.current = pageKey;
    else if (me === null) prevKey.current = 'login';   // back from the login: the page heading gets the focus again
  }, [pageKey, me]);
  if (me === undefined) return waiting ? <main id="main"><p className="band-info" role="status">{t(waiting)}</p></main> : null;
  if (!me) return <Login expired={expired} onDone={u => { setExpired(false); setMe(u); }} />;
  if (!r || r.redirect) return null;
  // signed out only when the server has ended the session (or says there is none)
  const out = () => { setOutErr(false); setExpired(false); setMe(null); };
  const logout = () => confirmDiscard() && api('/api/v1/logout', { method: 'POST' }).then(out, e => (e.status === 401 ? out() : setOutErr(true)));
  if (r.wall) return <SummaryProvider band><main id="main" className="wall-main" tabIndex={-1}><Page title={t('page.wall')}><Wall key={r.wall} uid={r.wall} exit={me.role !== 'wall'} /></Page></main></SummaryProvider>;
  const cur = ['services', 'systems'].includes(route.parts[0]) ? 'summary' : route.parts[0] || 'summary';   // (a service is reached from the overview)
  // the current admin tab stays when 관리 is clicked again (an alias would remount the form and lose an edit)
  const link = (to, label) => <a href={to === 'admin' && cur === 'admin' ? href(route.parts, route.query) : href([to])} aria-current={cur === to ? 'page' : undefined}>{label}</a>;
  return <SummaryProvider>
    <a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main').focus(); }}>{t('nav.skip')}</a>
    <nav aria-label={t('nav.main')}><b>{t('app.name')}</b>
      {link('summary', t('nav.summary'))}{link('signals', t('nav.signals'))}{link('alerts', t('nav.alerts'))}{link('maintenance', t('nav.maintenance'))}<a href={href(['reports', 'monthly'])} aria-current={cur === 'reports' ? 'page' : undefined}>{t('nav.reports')}</a>
      <a href={href(['wall', 'wall-rotate'])}>{t('nav.wall')}</a>{me.role === 'admin' && link('admin', t('nav.admin'))}
      <span className="grow" /><span role="alert">{outErr && <span className="err">{t('nav.logout_failed')}</span>}</span><a className="who" href={href(['account'])} aria-current={cur === 'account' ? 'page' : undefined} title={t('account.title')}>{t('nav.user', { login: me.login, role: t(`role.${me.role}`) })}</a><button type="button" onClick={logout}>{t('nav.logout')}</button></nav>
    <MaintProvider key={`${me.login}:${me.role}`}><MaintBanner /><main id="main" tabIndex={-1}>{r.page}</main></MaintProvider>
  </SummaryProvider>;
}

createRoot(document.getElementById('root')).render(<App />);
