// The rows of a board (its widgets) and of a rotation (its boards) as form controls (U9). The stored list is the
// state; a row's key is a number of its own, so a row that moves takes its input — also a half-typed number — with it.
import { useEffect, useRef, useState } from 'react';
import { t, hasKey } from './strings';
import { NumberInput } from './number';
import { WIDGET_KINDS, WIDTHS, MAX, listOf, isRow, patchRow, patchMax, maxOf, move, newWidget, spanOf, candidates, nextBoard, word } from './boards.mjs';

const kindName = k => (hasKey(`w.${word(k)}`) ? t(`w.${word(k)}`) : word(k));
const widthName = n => (hasKey(`board.w.${word(n)}`) ? t(`board.w.${word(n)}`) : t('board.w.other', { n: word(n) }));
// what an input says about itself when an error names it (wrong: the paths the errors are about); a row says it for
// what it has no input for
const marks = (wrong, errId) => p => ({ 'data-path': p, ...(wrong.includes(p) ? { 'aria-invalid': true, 'aria-describedby': errId } : {}) });
const rowMarks = (wrong, errId, own) => p => ({ 'data-path': p, 'aria-describedby': wrong.some(x => x === p || (x.startsWith(`${p}.`) && !own.includes(x.slice(p.length + 1)))) ? errId : undefined });
const OWN = ['kind', 'title', 'w', 'options.max'];

// keys, moving, removing and where the focus goes afterwards — the same for both lists
function useRows(list, write, moved) {
  const seq = useRef(0); const box = useRef(null); const want = useRef(null);
  const [keys, setKeys] = useState(() => list.map(() => ++seq.current));
  const at = i => keys[i] ?? `x${i}`;
  const put = (next, ks, focus) => { want.current = focus || null; setKeys(ks); write(next); moved(); };   // (moved: an error that counts rows is about the rows as they were)
  useEffect(() => {
    const w = want.current; if (!w || !box.current) return;
    want.current = null;
    const row = w.key != null ? box.current.querySelector(`[data-row="${w.key}"]`) : null;
    // (a row that reached the end has that button switched off: the other one)
    const el = row ? (w.act && [...row.querySelectorAll('[data-act=up], [data-act=down]')].sort((a, b) => (b.dataset.act === w.act) - (a.dataset.act === w.act)).find(b => !b.disabled)) || row.querySelector('select, button:not(:disabled)') : box.current.querySelector('[data-act=add]');
    if (el) el.focus();
  });
  return {
    box, at,
    shift: (i, by) => put(move(list, i, by), move(keys, i, by), { key: at(i), act: by < 0 ? 'up' : 'down' }),
    drop: i => { const ks = keys.filter((x, j) => j !== i); put(list.filter((x, j) => j !== i), ks, { key: ks[Math.min(i, ks.length - 1)] }); },
    add: x => { const k = ++seq.current; put([...list, x], [...keys, k], { key: k }); },
  };
}
function RowButtons({ i, n, name, rows }) {
  const v = { name, n: i + 1 };
  return <span className="acts">
    <button type="button" data-act="up" disabled={i === 0} aria-label={t('board.up', v)} title={t('board.up', v)} onClick={() => rows.shift(i, -1)}>↑</button>
    <button type="button" data-act="down" disabled={i === n - 1} aria-label={t('board.down', v)} title={t('board.down', v)} onClick={() => rows.shift(i, 1)}>↓</button>
    <button type="button" data-act="drop" aria-label={t('board.drop', v)} title={t('board.drop', v)} onClick={() => rows.drop(i)}>×</button>
  </span>;
}

export function Widgets({ value, write, bad, moved, wrong, errId, id, path, describedBy, labelledBy }) {
  const list = listOf(value); const rows = useRows(list, write, moved); const mark = marks(wrong, errId); const rowMark = rowMarks(wrong, errId, OWN);
  // a number half typed is not a value: which rows have one (by key — the row may move)
  const [half, setHalf] = useState({});
  const first = list.findIndex((w, i) => half[rows.at(i)] && isRow(w) && w.kind === 'problem_list');
  useEffect(() => { bad(first < 0 ? null : t('board.bad_max', { n: first + 1 })); }, [first]);   // eslint-disable-line react-hooks/exhaustive-deps
  const setBad = (i, wrong) => setHalf(h => ({ ...h, [rows.at(i)]: wrong }));
  return <div className="rows board-rows" id={id} ref={rows.box} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy}>
    {list.map((w, i) => {
      const p = `${path}.${i}`; const k = rows.at(i);
      if (!isRow(w)) return <div className="row" key={k} data-row={k} {...rowMark(p)} role="group" aria-label={t('board.row', { n: i + 1, name: t('board.unreadable') })}><span className="err">{t('board.unreadable')}</span><RowButtons i={i} n={list.length} name={t('board.unreadable')} rows={rows} /></div>;
      const name = (typeof w.title === 'string' && w.title) || kindName(w.kind); const width = w.w ?? 12;
      const kinds = WIDGET_KINDS.includes(w.kind) ? WIDGET_KINDS : [w.kind, ...WIDGET_KINDS];
      return <div className="row" key={k} data-row={k} {...rowMark(p)} role="group" aria-label={t('board.row', { n: i + 1, name })}>
        <label className="k"><span>{t('board.kind')}</span><select {...mark(`${p}.kind`)} value={word(w.kind)} onChange={e => { setHalf(h => ({ ...h, [k]: false })); write(patchRow(list, i, { kind: e.target.value })); }}>
          {kinds.map(x => <option key={word(x)} value={word(x)}>{kindName(x)}</option>)}</select></label>
        <label className="n"><span>{t('board.title')}</span><input {...mark(`${p}.title`)} type="text" maxLength={128} placeholder={kindName(w.kind)} value={typeof w.title === 'string' ? w.title : ''} onChange={e => write(patchRow(list, i, { title: e.target.value === '' ? undefined : e.target.value }))} /></label>
        <label className="w"><span>{t('board.width')}</span><select {...mark(`${p}.w`)} value={word(width)} onChange={e => write(patchRow(list, i, { w: Number(e.target.value) }))}>
          {WIDTHS.includes(width) ? null : <option value={word(width)}>{widthName(width)}</option>}{WIDTHS.map(n => <option key={n} value={n}>{widthName(n)}</option>)}</select></label>
        {w.kind === 'problem_list' ? <label className="m"><span>{t('board.max')}</span><NumberInput {...mark(`${p}.options.max`)} inputMode="numeric" step={1} min={MAX.min} max={MAX.max} placeholder={String(MAX.usual)} {...(half[k] ? { 'aria-invalid': true, 'aria-describedby': errId } : {})} value={maxOf(w)} onHalf={() => setBad(i, true)} onNumber={n => { setBad(i, false); write(patchMax(list, i, n)); }} /></label> : null}
        <RowButtons i={i} n={list.length} name={name} rows={rows} />
      </div>;
    })}
    <button type="button" data-act="add" aria-describedby={list.length ? undefined : errId} onClick={() => rows.add(newWidget(list))}>{t('board.add_widget')}</button>
    {list.length ? <div className="board-sketch" aria-hidden="true" data-testid="board-sketch">{list.map((w, i) => <span key={rows.at(i)} style={{ gridColumn: `span ${spanOf(w)}` }}>{isRow(w) ? (typeof w.title === 'string' && w.title) || kindName(w.kind) : '?'}</span>)}</div> : null}
  </div>;
}

export function RotationBoards({ value, write, moved, wrong, errId, boards, self, id, path, describedBy, labelledBy }) {
  const list = listOf(value); const rows = useRows(list, write, moved); const mark = marks(wrong, errId);
  const cands = candidates(boards, self);
  const label = b => `${b.title} (${b.uid})${b.enabled === false ? ` — ${t('v.off')}` : ''}`;
  return <div className="rows board-rows" id={id} ref={rows.box} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy}>
    {list.map((u, i) => { const k = rows.at(i); const v = word(u); const b = cands.find(x => x.uid === v); const name = b ? b.title : v || t('o.choose');
      return <div className="row" key={k} data-row={k} role="group" aria-label={t('board.row', { n: i + 1, name })}>
        <label className="k"><span>{t('board.board')}</span><select {...mark(`${path}.${i}`)} value={v} onChange={e => write(list.map((x, j) => (j === i ? e.target.value : x)))}>
          {b ? null : <option value={v}>{v || t('o.choose')}</option>}{cands.map(x => <option key={x.uid} value={x.uid}>{label(x)}</option>)}</select></label>
        <RowButtons i={i} n={list.length} name={name} rows={rows} />
      </div>; })}
    <button type="button" data-act="add" aria-describedby={list.length ? undefined : errId} onClick={() => rows.add(nextBoard(list, cands))}>{t('board.add_board')}</button>
  </div>;
}
