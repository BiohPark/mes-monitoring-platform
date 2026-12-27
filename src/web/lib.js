// Shared plumbing: timer/fetch registry (T-TIMER), API calls, the hash router, time formatting.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { t } from './strings';

// --- every interval and in-flight request is counted so leaks are visible (T-TIMER)
export const reg = (window.__mmp = window.__mmp || { timers: new Set(), fetches: new Set() });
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
  const stop = () => ctl.abort();
  try {
    if (opts.signal) { if (opts.signal.aborted) stop(); else opts.signal.addEventListener('abort', stop); }   // AbortSignal.any is not everywhere yet
    const signal = ctl.signal;
    // every request that changes something is JSON, body or not: the server takes nothing else (a page of another origin cannot send it)
    const changing = opts.method && opts.method !== 'GET';
    const { raw, timeoutMs, ...init } = opts;   // eslint-disable-line no-unused-vars
    const r = await fetch(path, { credentials: 'same-origin', headers: changing ? { 'content-type': 'application/json' } : {}, ...(changing && opts.body == null ? { body: '{}' } : {}), ...init, signal });
    // raw ('json' | 'blob'): the answer with its headers — { headers, data } — for a request that went well (a refusal is
    // read as always). The body is read here, inside the time limit and the registry.
    const body = opts.raw && r.ok ? { headers: r.headers, data: opts.raw === 'blob' ? await r.blob() : await r.json() } : r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    if (r.status === 401 && path !== '/api/v1/me' && path !== '/api/v1/login') window.dispatchEvent(new Event('mmp-logout'));
    if (r.status === 403) window.dispatchEvent(new Event('mmp-recheck'));
    if (!r.ok) throw Object.assign(new Error((body && (body.errors || [body.error]).join('\n')) || `HTTP ${r.status}`), { status: r.status, body });
    return body;
  } finally { clearTimeout(tm); reg.fetches.delete(ctl); if (opts.signal) opts.signal.removeEventListener('abort', stop); }   // (a screen's signal outlives its requests)
}

// data tied to a component's life and to its path: a new path (or unmount) cancels the request in flight, and an answer
// that arrives for an earlier path is dropped, so a slow reply can never overwrite the screen that replaced it. A refresh
// while the previous request is still running waits for it (it ends by itself within the 10 s limit, as data or as an error).
// A refresh that fails keeps what was read before, beside the error. gone: not when it is refused or finds nothing (403,
// 404) — it is not this reader's any more, and a failure after that does not bring it back (what a board shows).
export function useApi(path, refreshMs, { gone = false } = {}) {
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
      e => { if (n === seq.current) { busy.current = false; if (!ctl.signal.aborted) setSt(s => ({ data: s.path === path && !(gone && (e.status === 403 || e.status === 404)) ? s.data : null, error: e, path })); } });
  }, [path, gone]);
  useEffect(() => { load(); return () => { seq.current++; busy.current = false; if (ctlRef.current) ctlRef.current.abort(); }; }, [load]);
  useInterval(() => load(true), path ? refreshMs : 0, [load]);   // (nothing to ask: no timer)
  return st.path === path ? { ...st, reload: load } : { data: null, error: null, reload: load };
}

// --- hash router: #/a/b?x=1. pushState/replaceState do not fire hashchange, so go() tells the subscribers itself.
const subs = new Set();
const notify = () => { for (const f of subs) f(); };
window.addEventListener('hashchange', notify);
window.addEventListener('popstate', notify);
export function parseHash(h) {
  const s = h.replace(/^#/, ''); const i = s.indexOf('?');   // (the first ?: a value may hold one)
  const p = i < 0 ? s : s.slice(0, i); const q = i < 0 ? '' : s.slice(i + 1);
  let parts;
  try { parts = p.split('/').filter(Boolean).map(decodeURIComponent); } catch { parts = ['\u0000bad']; }
  return { parts, query: Object.fromEntries(new URLSearchParams(q)) };
}
export function href(parts, query = {}) {
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString();
  return `#/${parts.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
}
// --- unsaved work (U3a): a screen with an edit in progress registers a guard; leaving it asks first. One question for
// every way out the app controls: a link to another screen, go(), logout, replacing the draft. (The browser's own back
// button is not intercepted; closing the tab is asked by the browser itself.)
let guard = null;   // () => true while there is something to lose
export function setGuard(fn) { guard = fn; }
export function confirmDiscard() { return !guard || !guard() || window.confirm(t('form.leave')); }
function onLinkClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest && e.target.closest('a[href^="#/"]');
  if (!a || a.getAttribute('href') === location.hash || a.target === '_blank') return;
  if (!confirmDiscard()) e.preventDefault();
}
const onUnload = e => { if (guard && guard()) { e.preventDefault(); e.returnValue = ''; } };
// installed only while a guard exists (and removed with it): no listener is left behind by a screen that is gone
export function useLeaveGuard(dirty) {
  const ref = useRef(dirty); ref.current = dirty;
  useEffect(() => {
    setGuard(() => ref.current);
    document.addEventListener('click', onLinkClick, true); window.addEventListener('beforeunload', onUnload);
    return () => { setGuard(null); document.removeEventListener('click', onLinkClick, true); window.removeEventListener('beforeunload', onUnload); };
  }, []);
}

// push: a new screen or a deliberate choice (back returns to it); replace: aliases, role redirects, filters as you type
export function go(h, { replace = false } = {}) {
  if (h === location.hash) return;
  if (!replace && !confirmDiscard()) return;   // (a redirect is never asked about)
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
  if (!d || Number.isNaN(new Date(d).getTime())) return t('common.none');   // (no time, or a text that is not one)
  const k = tz + JSON.stringify(opts);
  if (!fmts.has(k)) fmts.set(k, new Intl.DateTimeFormat('ko-KR', { timeZone: tz, hour12: false, ...opts }));
  return fmts.get(k).format(new Date(d));
}
// wall time in a zone <-> UTC, for typed times (U3a). wallOf: 'YYYY-MM-DD HH:MM'. zonedToUtc: a Date, or null when the
// text is not a time or names a wall time that does not exist in the zone (skipped by a clock change); a wall time that
// happens twice is the first of the two.
const wallParts = (ms, zone) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map(p => [p.type, p.value]));
export function wallOf(d, zone = tz) { if (d == null || Number.isNaN(new Date(d).getTime())) return ''; const p = wallParts(new Date(d).getTime(), zone); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; }
// a stretch of time typed as wall time: { from, to } as instants (those given), or { bad }: the string that says why not. was:
// the instants the texts were made of — one that was not retyped stays the same instant, to the second
export function typedRange(typed, was, zone = tz) {
  const out = {};
  for (const k of ['from', 'to']) {
    const v = String(typed[k] || '').trim(); if (!v) continue;
    if (was[k] && v === wallOf(was[k], zone)) { out[k] = was[k]; continue; }
    const d = zonedToUtc(v, zone); if (!d) return { bad: 'form.bad_time' };
    out[k] = d.toISOString();
  }
  return out.from && out.to && Date.parse(out.to) <= Date.parse(out.from) ? { bad: 'audit.bad_range' } : out;
}
export function zonedToUtc(text, zone = tz) {
  const m = /^\s*(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)\s*$/.exec(String(text ?? ''));
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const off = ms => { const p = wallParts(ms, zone); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000; };
  const want = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  // every offset the zone has around that day (a clock change is at most a day away from one of the probes), each tried
  // and read back: the earliest that shows the wanted wall time
  const c = [...new Set([-86400e3, -3600e3, 0, 3600e3, 86400e3].map(d => guess - off(guess + d)))].filter(x => wallOf(x, zone) === want).sort((a, b) => a - b);
  return c.length ? new Date(c[0]) : null;
}
export const hhmm = d => fmt(d, { hour: '2-digit', minute: '2-digit' });
const day = d => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit' }); const otherDay = d => !!d && day(d) !== day(Date.now());
// a time people act on (an acknowledgement's end): the hour today, with its date on any other day; `moment`: to the second
export const until = d => (otherDay(d) ? fmt(d, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : hhmm(d));
export const second = d => fmt(d, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const moment = d => (otherDay(d) ? fmt(d, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : second(d));
export const minute = d => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
export const full = d => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const dur = s => (s == null ? t('common.none') : s < 60 ? t('dur.s', { n: Math.round(s) }) : s < 3600 ? t('dur.m', { n: Math.floor(s / 60) })
  : s < 86400 ? t('dur.h', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) }) : t('dur.d', { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600) }));
