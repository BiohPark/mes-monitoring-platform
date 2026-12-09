// Shared plumbing: timer/fetch registry (T-TIMER), API calls, the hash router, time formatting.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { t } from './strings';

// --- every interval and in-flight request is counted so leaks are visible (T-TIMER)
export const reg = (window.__ems = window.__ems || { timers: new Set(), fetches: new Set() });
export function useInterval(fn, ms, deps = []) {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    if (!ms) return undefined;
    const id = setInterval(() => saved.current(), ms);
    reg.timers.add(id);
    return () => { clearInterval(id); reg.timers.delete(id); };
  }, [ms, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

// 401 -> back to the login (the address is kept, so the same screen opens after it); 403 -> the role may have changed
export async function api(path, opts = {}) {
  const ctl = new AbortController();
  reg.fetches.add(ctl);
  const tm = setTimeout(() => ctl.abort(), opts.timeoutMs || 10000);   // the time limit holds even when the caller passes its own signal
  try {
    if (opts.signal) { if (opts.signal.aborted) ctl.abort(); else opts.signal.addEventListener('abort', () => ctl.abort(), { once: true }); }   // AbortSignal.any is not everywhere yet
    const signal = ctl.signal;
    const r = await fetch(path, { credentials: 'same-origin', headers: opts.body ? { 'content-type': 'application/json' } : {}, ...opts, signal });
    const body = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    if (r.status === 401 && path !== '/api/v1/me' && path !== '/api/v1/login') window.dispatchEvent(new Event('ems-logout'));
    if (r.status === 403) window.dispatchEvent(new Event('ems-recheck'));
    if (!r.ok) throw Object.assign(new Error((body && (body.errors || [body.error]).join('\n')) || `HTTP ${r.status}`), { status: r.status, body });
    return body;
  } finally { clearTimeout(tm); reg.fetches.delete(ctl); }
}

// data tied to a component's life and to its path: a new path (or unmount) cancels the request in flight, and an answer
// that arrives for an earlier path is dropped, so a slow reply can never overwrite the screen that replaced it. A refresh
// while the previous request is still running waits for it (it ends by itself within the 10 s limit, as data or as an error).
export function useApi(path, refreshMs) {
  const [st, setSt] = useState({ data: null, error: null, path: null });
  const ctlRef = useRef(null); const seq = useRef(0); const busy = useRef(false);
  const load = useCallback((refresh = false) => {
    if (refresh === true && busy.current) return;
    if (ctlRef.current) ctlRef.current.abort();
    if (!path) return;
    const ctl = (ctlRef.current = new AbortController()); const n = ++seq.current;
    busy.current = true;
    api(path, { signal: ctl.signal }).then(
      data => { if (n === seq.current) { busy.current = false; setSt({ data, error: null, path }); } },
      e => { if (n === seq.current) { busy.current = false; if (!ctl.signal.aborted) setSt(s => ({ data: s.path === path ? s.data : null, error: e, path })); } });
  }, [path]);
  useEffect(() => { load(); return () => { seq.current++; busy.current = false; if (ctlRef.current) ctlRef.current.abort(); }; }, [load]);
  useInterval(() => load(true), refreshMs, [load]);
  return st.path === path ? { ...st, reload: load } : { data: null, error: null, reload: load };
}

// --- hash router: #/a/b?x=1. pushState/replaceState do not fire hashchange, so go() tells the subscribers itself.
const subs = new Set();
const notify = () => { for (const f of subs) f(); };
window.addEventListener('hashchange', notify);
window.addEventListener('popstate', notify);
export function parseHash(h) {
  const [p, q = ''] = h.replace(/^#/, '').split('?');
  let parts;
  try { parts = p.split('/').filter(Boolean).map(decodeURIComponent); } catch { parts = ['\u0000bad']; }
  return { parts, query: Object.fromEntries(new URLSearchParams(q)) };
}
export function href(parts, query = {}) {
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString();
  return `#/${parts.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
}
// push: a new screen or a deliberate choice (back returns to it); replace: aliases, role redirects, filters as you type
export function go(h, { replace = false } = {}) {
  if (h === location.hash) return;
  history[replace ? 'replaceState' : 'pushState'](null, '', h);
  notify();
}
const subscribe = f => { subs.add(f); return () => subs.delete(f); };
export function useRoute() {
  const h = useSyncExternalStore(subscribe, () => location.hash);
  return useMemo(() => parseHash(h), [h]);
}

// --- time: stored in UTC, shown in the display time zone from the server's settings (validated; Asia/Seoul otherwise)
const DEFAULT_TZ = 'Asia/Seoul';
let tz = DEFAULT_TZ;
const fmts = new Map();
export const validTz = z => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return DEFAULT_TZ; } };
export function setDisplayTz(z) { tz = z ? validTz(z) : DEFAULT_TZ; }
export const displayTz = () => tz;
function fmt(d, opts) {
  if (!d) return t('common.none');
  const k = tz + JSON.stringify(opts);
  if (!fmts.has(k)) fmts.set(k, new Intl.DateTimeFormat('ko-KR', { timeZone: tz, hour12: false, ...opts }));
  return fmts.get(k).format(new Date(d));
}
export const hhmm = d => fmt(d, { hour: '2-digit', minute: '2-digit' });
export const full = d => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const dur = s => (s == null ? t('common.none') : s < 60 ? t('dur.s', { n: Math.round(s) }) : s < 3600 ? t('dur.m', { n: Math.floor(s / 60) })
  : s < 86400 ? t('dur.h', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) }) : t('dur.d', { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600) }));
