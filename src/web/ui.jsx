// Shared pieces: the state badge (colour + word + shape, so state never rests on colour alone) and the page frame.
import { useEffect } from 'react';
import { t, hasKey } from './strings';
import { fmtVal } from './format.mjs';

export const stateKey = (state, grayKind) => (state === 'gray' && grayKind === 'hold' ? 'hold' : state);
export const stateCls = (state, grayKind) => `s-${stateKey(state, grayKind)}`;
export const stateLabel = (state, grayKind) => { const k = stateKey(state, grayKind); return ['green', 'amber', 'red', 'gray', 'hold'].includes(k) ? t(`state.${k}`) : state; };

// one shape per state: circle, triangle, square, diamond, two bars — drawn, not a font glyph, so it prints and survives forced colours
const SHAPES = {
  green: <circle cx="6" cy="6" r="5" />,
  amber: <path d="M6 1 L11 11 L1 11 Z" />,
  red: <rect x="1" y="1" width="10" height="10" />,
  gray: <path d="M6 0.5 L11.5 6 L6 11.5 L0.5 6 Z" />,
  hold: <path d="M2 1 h3 v10 h-3 Z M7 1 h3 v10 h-3 Z" />,
};
export function Shape({ state, grayKind }) {
  const s = SHAPES[stateKey(state, grayKind)];
  return s ? <svg className="shape" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false" data-shape={stateKey(state, grayKind)}>{s}</svg> : null;
}
export function StateBadge({ state, grayKind }) {
  return <span className={`pill ${stateCls(state, grayKind)}`} data-state={stateKey(state, grayKind)}><Shape state={state} grayKind={grayKind} /> {stateLabel(state, grayKind)}</span>;
}

// a reason code in words; the code itself (what the log, the API and a share text carry) stays in the title, and beside
// the words where somebody looks into one thing (full). A code without a text is shown as it is.
export function Reason({ code, full }) {
  if (!code) return null;
  if (!hasKey(`reason.${code}`)) return <code data-reason={code}>{code}</code>;
  return <span data-reason={code} title={code}>{t(`reason.${code}`)}{full ? <> <code>{code}</code></> : null}</span>;
}
// a measured value with its unit; the number as it was stored in the title
export const Value = ({ v, unit }) => (v == null ? null : <span className="val" title={String(v)}>{fmtVal(v, unit)}</span>);

// every page starts with its h1 (the app moves focus there when the page changes) and sets the window title
export function Page({ title, children }) {
  useEffect(() => { document.title = `${title} — ${t('app.name')}`; }, [title]);
  return <><h1 className="page-title" tabIndex={-1}>{title}</h1>{children}</>;
}

export const Loading = () => <p className="muted" role="status">{t('common.loading')}</p>;
