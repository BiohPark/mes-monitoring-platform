// Administration forms (U3a): a table and a form per entity, described in forms.js. The draft is the row as it was
// read; a control writes only its own path. Errors are shown under their field (the server says which), unsaved work is
// asked about before it is left, a source draft can be collected once without saving, and a policy draft is shown
// against the signal's last 24 hours.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t, hasKey } from './strings';
import { api, useApi, href, wallOf, zonedToUtc, displayTz, useLeaveGuard, confirmDiscard } from './lib';
import { ENTITY_OF } from './changes.mjs';
import { Loading, StateBadge, Reason } from './ui';
import { useMaint, weekly, span } from './maint';
import { Widgets, RotationBoards } from './boardform';
import { NumberInput } from './number';
import { word } from './boards.mjs';
import { applies } from '../server/maintenance';   // the engine's own rules: what a window holds, whose signal it is
import { byTarget, servicesOf } from '../server/services';
import { FORMS, NEEDS, REF, SCOPE_LIST, WEEKDAY_BITS, OPS, getAt, setAt, emptyOf, stripManaged, activeSignal, systemSignal, reservedRow } from './forms';

const NONE = [];   // no paths: what an error of before was about says nothing about a number half typed now
const LISTS = ['targets', 'sources', 'signals', 'policies', 'service_groups', 'service_targets', 'categories', 'boards'];
const fid = key => `fld-${key.replace(/\./g, '-')}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const blankOf = v => v == null || v === '' || (Array.isArray(v) && !v.length);

// the lists a tab needs besides its own rows (a fixed number of hooks: a list that is not needed is not asked for)
function useLists(tab, rows) {
  const need = NEEDS[tab] || [];
  const got = LISTS.map(n => useApi(need.includes(n) && n !== tab ? `/api/v1/admin/${n}` : null, 0));   // eslint-disable-line react-hooks/rules-of-hooks
  const data = got.map(g => g.data);
  return useMemo(() => { const o = Object.fromEntries(LISTS.map((n, i) => [n, data[i] || []])); o[tab] = rows; o.ready = LISTS.every((n, i) => !need.includes(n) || n === tab || data[i]); return o; }, [tab, rows, ...data]);   // eslint-disable-line react-hooks/exhaustive-deps
}

// f: the choices of a form's field (without it: what a table's cell says). kept: the field's value when the form opened
function refRows(name, lists, spec, f, editing, kept) {
  const m = REF[name] || { value: 'id', label: 'name' };
  let rows = lists[name] || [];
  if (name === 'signals') rows = rows.filter(s => !systemSignal(s, lists));
  if (f && f.free && !editing) { const taken = new Set((lists[f.free] || []).map(p => p.signal_id)); rows = rows.filter(s => !taken.has(s.id)); }
  // the platform's own target and category are not offered to a signal, nor is the target to a maintenance window that
  // would hold nothing there; a row that has one already keeps it among its choices, said so
  const reserved = x => !!f && reservedRow(name, x);
  if (f) rows = rows.filter(x => !reserved(x) || kept.some(v => String(v) === String(x[m.value])) || (f.key === 'scope_id' && (lists.signals || []).some(s => s.target_id === x.id && !systemSignal(s, lists))));
  const label = x => (name === 'signals' ? `${((lists.targets || []).find(g => g.id === x.target_id) || {}).name || x.target_id} / ${x.name}` : name === 'boards' ? `${x.title} (${x.uid})` : x[m.label]);
  return rows.map(x => ({ v: x[m.value], label: reserved(x) ? t('form.reserved', { name: label(x) }) : label(x) }));
}

// --- one line per collected sample: the value, or what failed; and what the value alone would be under each signal's
// thresholds (the engine also wants it N times in a row — said by the heading). Shared with diagnostics.
export function ProbeResult({ r }) {
  if (!r) return null;
  if (r.error) return <p className="err">{r.error}</p>;
  return <div className="probe-result">
    {r.samples.map((q, i) => <div key={i}>
      <code>{q.metric}{q.instance ? `[${q.instance}]` : ''}</code>{q.instance === null ? <span className="warn"> {t('probe.no_instance')}</span> : null} {q.quality === 'ok' ? <b>{q.value != null ? String(q.value) : t('probe.ok')}</b> : <><span className="err">{t(`probe.${q.quality}`)}</span> <Reason code={q.reason_code} full /></>}
      {(q.would || []).length > 0 && <ul className="would" aria-label={t('probe.would')}>{q.would.map(w => <li key={w.signal_id}>{t('probe.would')} <StateBadge state={w.state} /> {w.name}
        {w.default ? <span className="muted"> {t('probe.default')}</span> : null}{w.held ? <span className="muted"> {t('probe.held')}</span> : null}</li>)}</ul>}
    </div>)}
    {r.more ? <p className="muted">{t('probe.more', { n: r.more })}</p> : null}
    {(r.missing || []).length > 0 && <div data-testid="probe-missing"><p className="warn">{t('probe.missing')}</p>
      <ul className="would">{r.missing.map(m => <li key={m.signal_id}>{m.name} <code>{m.metric}{m.instance ? `[${m.instance}]` : ''}</code> <Reason code={m.reason_code} full /></li>)}</ul>
      {r.missing_more ? <p className="muted">{t('probe.missing_more', { n: r.missing_more })}</p> : null}</div>}
    <span className="muted">{t('probe.ms', { ms: r.ms })}{r.timed_out ? ` · ${t('probe.timed_out')}` : ''}</span>
  </div>;
}

// --- controls that keep rows of their own while they are edited (a key being typed is not yet a key)
function Pairs({ f, value, write, bad, id, describedBy, labelledBy }) {
  const [rows, setRows] = useState(() => Object.entries(value && typeof value === 'object' ? value : {}).map(([k, v]) => ({ k, v: word(v) })));
  // a row without its name, or the same name twice, is not something to save quietly (one of the two would vanish)
  const check = next => { const ks = next.filter(r => r.k || r.v).map(r => r.k); bad(ks.some(k => !k) || new Set(ks).size !== ks.length ? t('form.pairs_bad') : null); };
  const put = next => { setRows(next); check(next); const o = {}; for (const r of next) if (r.k) o[r.k] = r.v; write(Object.keys(o).length ? o : emptyOf(f)); };
  return <div className="rows" id={id} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy}>
    {rows.map((r, i) => <div className="row" key={i}>
      {f.keys ? <select aria-label={t(f.k)} aria-describedby={describedBy} value={r.k} onChange={e => put(rows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))}><option value="">{t('o.choose')}</option>{r.k && !f.keys.includes(r.k) ? <option value={r.k}>{r.k}</option> : null}{f.keys.map(k => <option key={k} value={k}>{k}</option>)}</select>
        : <input aria-label={t(f.k)} aria-describedby={describedBy} placeholder={t(f.k)} value={r.k} onChange={e => put(rows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} />}
      <input aria-label={t(f.v)} placeholder={t(f.v)} value={r.v} onChange={e => put(rows.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} />
      <button type="button" aria-label={t('form.remove_row')} onClick={() => put(rows.filter((x, j) => j !== i))}>×</button>
    </div>)}
    <button type="button" onClick={() => setRows([...rows, { k: '', v: '' }])}>{t('form.add_row')}</button>
  </div>;
}
const typeOfValue = v => (typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : 'text');
const typed = r => (r.type === 'number' && r.value.trim() !== '' && Number.isFinite(Number(r.value)) ? Number(r.value) : r.type === 'bool' ? r.value === 'true' : r.value);
function Conditions({ f, value, write, bad, id, describedBy, labelledBy }) {
  const [rows, setRows] = useState(() => (Array.isArray(value) ? value : []).map(c => { const o = c || {}; return { orig: c, field: word(o.field), op: word(o.op ?? '=='), value: word(o.value), type: typeOfValue(o.value) }; }));
  // a stored operand is written back as it is (null, a missing value, its type) until that row's value or type is edited
  const put = next => { setRows(next); bad(next.some(r => (r.touched || !r.orig) && r.type === 'number' && !(r.value.trim() !== '' && Number.isFinite(Number(r.value)))) ? t('form.bad_number') : null); write(next.length ? next.map(r => ({ ...(r.orig && typeof r.orig === 'object' ? r.orig : {}), field: r.field, op: r.op, ...(r.touched || !r.orig ? { value: typed(r) } : {}) })) : emptyOf(f)); };
  const up = (i, patch) => put(rows.map((x, j) => (j === i ? { ...x, ...patch, touched: x.touched || 'value' in patch || 'type' in patch } : x)));
  return <div className="rows" id={id} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy}>
    {rows.map((r, i) => <div className="row" key={i}>
      <input aria-label={t('f.cond.field')} aria-describedby={describedBy} placeholder="body.status" value={r.field} onChange={e => up(i, { field: e.target.value })} />
      <select aria-label={t('f.cond.op')} value={r.op} onChange={e => up(i, { op: e.target.value })}>{OPS.map(o => <option key={o} value={o}>{o}</option>)}</select>
      <input aria-label={t('f.cond.value')} value={r.value} onChange={e => up(i, { value: e.target.value })} />
      <select aria-label={t('f.cond.type')} value={r.type} onChange={e => up(i, { type: e.target.value })}>{['number', 'text', 'bool'].map(k => <option key={k} value={k}>{t(`o.type_${k}`)}</option>)}</select>
      <button type="button" aria-label={t('form.remove_row')} onClick={() => put(rows.filter((x, j) => j !== i))}>×</button>
    </div>)}
    <button type="button" onClick={() => put([...rows, { orig: null, field: 'status', op: '==', value: '200', type: 'number' }])}>{t('form.add_row')}</button>
  </div>;
}
// a time typed as wall time of the display zone; written as UTC only when it is one (the form refuses to save otherwise)
// One zone for what is shown, what is typed and the label: the display zone as it was when the input appeared (it
// does not change under a text already on the screen).
function ZonedTime({ value, write, bad, ...rest }) {
  const [zone] = useState(() => displayTz());
  const [text, setText] = useState(() => wallOf(value, zone));
  return <><span className="muted hint" data-zone={zone}>{zone}</span><input {...rest} value={text} placeholder="2026-01-31 22:00" onChange={e => {
    const s = e.target.value; setText(s);
    if (s.trim() === '') { bad(null); write(null); return; }
    const d = zonedToUtc(s, zone);
    if (d) { bad(null); write(d.toISOString()); } else bad(t('form.bad_time'));
  }} /></>;
}

function Field({ f, draft, set, errors, wrong, lists, spec, editing, creating, secret, setSecret, setLocal, bump, swap, forget }) {
  useEffect(() => () => setLocal(f.key, null), []);   // eslint-disable-line react-hooks/exhaustive-deps -- gone from the form: its complaint goes with it
  const v = getAt(draft, f.key); const id = fid(f.key);
  const list = f.kind === 'ref' ? (typeof f.ref === 'function' ? f.ref(draft) : f.ref) : null; const first = useRef({ list, v });   // (what it had when the form opened, and of which list: the number means nothing in another)
  const errId = `${id}-err`; const hintId = `${id}-hint`;
  const bad = errors && errors.length > 0;
  const described = [f.hint ? hintId : null, bad ? errId : null].filter(Boolean).join(' ') || undefined;
  const a11y = { id, 'aria-describedby': described, 'aria-invalid': bad || undefined, 'aria-required': f.required || undefined };
  const write = x => set(f.key, x);
  const text = e => write(e.target.value === '' ? emptyOf(f) : e.target.value);
  const locked = !!f.onlyNew && (editing || creating);   // (creating: the row being made has what was sent)
  let control;
  if (f.kind === 'bool') control = <input type="checkbox" {...a11y} checked={!!v} onChange={e => write(e.target.checked)} />;
  else if (f.kind === 'int' || f.kind === 'float') control = <NumberInput inputMode={f.kind === 'int' ? 'numeric' : 'decimal'} step={f.kind === 'int' ? 1 : 'any'} min={f.min} max={f.max} {...a11y} value={v}
    onHalf={() => setLocal(f.key, t('form.bad_number'))} onNumber={n => { setLocal(f.key, null); write(n === undefined ? emptyOf(f) : n); }} />;   // (half a number is not a wish to clear the field)
  else if (f.kind === 'textarea') control = <textarea {...a11y} className="short" spellCheck={false} value={word(v)} onChange={text} />;
  else if (f.kind === 'select') control = <select {...a11y} disabled={locked} value={word(v)} onChange={e => { if (f.swaps) { swap(f, e.target.value); return; } let d = e.target.value === '' ? emptyOf(f) : e.target.value; write(d); for (const k of f.clears || []) set(k, null); if (f.resets) { const to = f.resets(d, draft); for (const [k, x] of Object.entries(to)) set(k, x); bump(Object.keys(to)); } }}>
    {f.none ? <option value="">{t(f.none)}</option> : null}{(v == null || v === '' ? !f.none : !f.options.some(o => o.v === v)) ? <option value={word(v)}>{word(v) || t('o.choose')}</option> : null}{f.options.map(o => <option key={o.v} value={o.v}>{t(o.label)}</option>)}</select>;
  else if (f.kind === 'ref') {
    const name = list; const m = REF[name] || { value: 'id' };
    const rows = refRows(name, lists, spec, f, editing, [v, first.current.list === name ? first.current.v : null]);
    const known = rows.some(o => String(o.v) === word(v));
    control = <select {...a11y} disabled={locked} value={word(v)} onChange={e => write(e.target.value === '' ? emptyOf(f) : m.value === 'id' ? Number(e.target.value) : e.target.value)}>
      <option value="">{t(f.none || 'o.choose')}</option>{v != null && !known ? <option value={word(v)}>{word(v)}</option> : null}{rows.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}</select>;
  } else if (f.kind === 'auth') control = <select {...a11y} value={word(v && v.type)} onChange={e => write(e.target.value === '' ? undefined : { type: e.target.value })}>
    <option value="">{t('o.auth_none')}</option><option value="basic">{t('o.auth_basic')}</option><option value="bearer">{t('o.auth_bearer')}</option></select>;
  else if (f.kind === 'datetime') control = <ZonedTime {...a11y} value={v} write={write} bad={m => setLocal(f.key, m)} />;
  else if (f.kind === 'weekdays') control = <span className="days" id={id} role="group" aria-labelledby={`${id}-lbl`} aria-describedby={described}>{WEEKDAY_BITS.map((b, i) => <label key={b}><input type="checkbox" checked={!!((v || 0) & b)}
    onChange={e => { const n = e.target.checked ? (v || 0) | b : (v || 0) & ~b; write(n || null); }} /> {t(`day.${i}`)}</label>)}</span>;
  else if (f.kind === 'pairs') control = <Pairs f={f} value={v} write={write} bad={m => setLocal(f.key, m)} id={id} describedBy={described} labelledBy={`${id}-lbl`} />;
  else if (f.kind === 'conditions') control = <Conditions f={f} value={v} write={write} bad={m => setLocal(f.key, m)} id={id} describedBy={described} labelledBy={`${id}-lbl`} />;
  else if (f.kind === 'widgets') control = <Widgets value={v} write={write} moved={() => forget(f.key)} wrong={wrong} errId={bad ? errId : undefined} bad={m => setLocal(f.key, m)} id={id} path={f.key} describedBy={described} labelledBy={`${id}-lbl`} />;
  else if (f.kind === 'rotation') control = <RotationBoards value={v} write={write} moved={() => forget(f.key)} wrong={wrong} errId={bad ? errId : undefined} boards={lists.boards} self={draft.uid} id={id} path={f.key} describedBy={described} labelledBy={`${id}-lbl`} />;
  else if (f.kind === 'password') control = <input type="password" autoComplete="new-password" {...a11y} value={secret} onChange={e => { bump(); setSecret(e.target.value); }} />;
  else control = <input type="text" {...a11y} maxLength={f.max} readOnly={locked} value={word(v)} onChange={text} />;
  const grouped = ['weekdays', 'pairs', 'conditions', 'widgets', 'rotation'].includes(f.kind);
  return <div className={`field${f.kind === 'bool' ? ' check' : ''}`} data-field={f.key}>
    {grouped ? <span className="lbl" id={`${id}-lbl`}>{t(f.label)}{f.required ? ' *' : ''}</span> : <label htmlFor={id}>{t(f.label)}{f.required ? ' *' : ''}</label>}
    {control}
    {f.hint ? <span className="muted hint" id={hintId}>{t(f.hint)}</span> : null}
    {bad ? <span className="err" id={errId}>{errors.join('\n')}</span> : null}
  </div>;
}

// what switching off will do at the next cycle — counted with the engine's own rule
function OffNote({ tab, base, draft, lists }) {
  if (!base || !base.enabled || draft.enabled !== false || !['targets', 'sources', 'signals'].includes(tab)) return null;
  const sigs = lists.signals || [];
  const hit = tab === 'targets' ? sigs.filter(s => s.target_id === base.id && activeSignal(s, lists)) : tab === 'sources' ? sigs.filter(s => s.source_id === base.id && activeSignal(s, lists))
    : activeSignal(base, lists) ? [base] : [];
  if (!hit.length) return <p className="muted" data-testid="off-note">{t('off.none')}</p>;
  const lone = tab === 'signals' && base.source_id != null && !sigs.some(s => s.id !== base.id && s.source_id === base.source_id && activeSignal(s, lists));
  return <p className="warn" data-testid="off-note">{t('off.signals', { n: hit.length })}{lone ? ` ${t('off.source_too')}` : ''}</p>;
}

// the collected values of the last 24 hours with the draft's lines over them; the counts are asked for, not kept current
function PolicyPreview({ signalId, draft }) {
  const [st, setSt] = useState({ data: null, error: null, busy: false, sent: null });
  const ctl = useRef(null);
  const body = useMemo(() => ({ signal_id: signalId, direction: draft.direction, amber_on: draft.amber_on ?? null, red_on: draft.red_on ?? null, inclusive: !!draft.inclusive, enter_n: draft.enter_n, exit_n: draft.exit_n, target_fail_state: draft.target_fail_state }),
    [signalId, draft.direction, draft.amber_on, draft.red_on, draft.inclusive, draft.enter_n, draft.exit_n, draft.target_fail_state]);
  const bodyRef = useRef(body); bodyRef.current = body;
  const load = useCallback(() => {
    if (ctl.current) ctl.current.abort();
    if (signalId == null) { setSt({ data: null, error: null, busy: false, sent: null }); return; }
    const c = (ctl.current = new AbortController()); const sent = bodyRef.current;
    setSt(s => ({ ...s, busy: true, error: null }));
    api('/api/v1/admin/policies/preview', { method: 'POST', body: JSON.stringify(sent), signal: c.signal, timeoutMs: 35000 }).then(
      data => { if (!c.signal.aborted) setSt({ data, error: null, busy: false, sent }); },
      e => { if (!c.signal.aborted) setSt(s => ({ ...s, error: e.status === 429 ? t('preview.busy') : e.message, busy: false })); });
  }, [signalId]);
  useEffect(() => { load(); return () => { if (ctl.current) ctl.current.abort(); }; }, [load]);
  if (signalId == null) return null;
  const d = st.data; const stale = d && !same(st.sent, body);
  return <section className="widget preview" data-testid="policy-preview"><h2>{t('preview.title')}</h2>
    {d && d.samples > 0 ? <PreviewPlot data={d} draft={draft} /> : d ? <p className="muted">{t('preview.no_samples')}</p> : null}
    <div role="status">
      {st.busy ? <p className="muted">{t('preview.counting')}</p> : null}
      {d && d.samples > 0 && !st.busy ? <p data-testid="preview-counts" className={stale ? 'muted' : undefined}>{t('preview.counts', { a: d.draft.amber, r: d.draft.red, ca: d.current.amber, cr: d.current.red, base: t(`preview.base_${d.baseline}`), n: d.samples })}
        {d.truncated ? ` ${t('preview.truncated', { from: wallOf(d.from_utc) })}` : ''}</p> : null}
      {stale && !st.busy ? <p className="warn">{t('preview.stale')}</p> : null}
    </div>
    {st.error ? <p className="err" role="alert">{st.error}</p> : null}
    <p className="muted">{t('preview.hint')}</p>
    <button type="button" disabled={st.busy} onClick={load}>{t('preview.recount')}</button>
  </section>;
}
function PreviewPlot({ data, draft }) {
  const W = 380; const H = 120; const pts = data.points;
  const vals = pts.map(p => p[1]).filter(v => v != null);
  const lines = [['amber', draft.amber_on], ['red', draft.red_on]].filter(([, v]) => typeof v === 'number' && Number.isFinite(v));
  const all = [...vals, ...lines.map(l => l[1])];
  let lo = Math.min(...all); let hi = Math.max(...all);
  if (!all.length) { lo = 0; hi = 1; } else if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const t0 = pts[0][0]; const t1 = Math.max(pts[pts.length - 1][0], t0 + 1);
  const x = ms => ((ms - t0) / (t1 - t0)) * W; const y = v => H - ((v - lo) / (hi - lo)) * H;
  let path = ''; let pen = false;
  for (const [ms, v] of pts) { if (v == null) { pen = false; continue; } path += `${pen ? 'L' : 'M'}${x(ms).toFixed(1)} ${y(v).toFixed(1)}`; pen = true; }
  return <svg className="plot" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('preview.plot', { n: data.samples })} preserveAspectRatio="none">
    <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    {lines.map(([k, v]) => <line key={k} data-line={k} x1="0" x2={W} y1={y(v).toFixed(1)} y2={y(v).toFixed(1)} className={`th-${k}`} strokeDasharray={k === 'amber' ? '6 4' : undefined} vectorEffect="non-scaling-stroke" />)}
  </svg>;
}

export function AdminTab({ tab }) {
  const maint = useMaint();
  const spec = FORMS[tab]; const keyName = spec.key || 'id';
  const r = useApi(`/api/v1/admin/${tab}`, 0);
  const rows = useMemo(() => r.data || [], [r.data]);
  const lists = useLists(tab, rows);
  const blank = useMemo(() => JSON.parse(JSON.stringify(spec.blank)), [spec]);
  const [base, setBase] = useState(null);            // the row being edited as the server last sent it (identity and tokens live here)
  const [draft, setDraft] = useState(blank); const [clean, setClean] = useState(blank);   // clean: the draft when nothing has been typed (null: a copy)
  const [epoch, setEpoch] = useState(0); const [again, setAgain] = useState({});   // a new draft: row controls start over (again: those of one field)
  const [jsonText, setJsonText] = useState(null); const [secret, setSecret] = useState('');
  const [errs, setErrs] = useState({}); const [wrong, setWrong] = useState([]);   // (wrong: the paths the last errors were about)
  const [summary, setSummary] = useState([]); const [local, setLocalState] = useState({});
  const [msg, setMsg] = useState(null); const [busy, setBusy] = useState(false); const [conflict, setConflict] = useState(null);
  const [advOpen, setAdvOpen] = useState(!spec.fields); const [focusTick, setFocusTick] = useState(0);
  const [probe, setProbe] = useState(null); const [probing, setProbing] = useState(false);
  const mounted = useRef(true); const rev = useRef(0); const gen = useRef(0); const probeCtl = useRef(null); const formRef = useRef(null);
  const saves = useRef(0);   // how often a save was asked for
  const stash = useRef({});   // (a board: what each kind held when the other was chosen)
  useEffect(() => () => { mounted.current = false; if (probeCtl.current) probeCtl.current.abort(); }, []);
  useEffect(() => { if (r.error) setSummary([r.error.message]); }, [r.error]);
  const editing = base != null;
  const draftOf = row => { const d = stripManaged(row); return spec.tidy ? spec.tidy(d) : d; };   // a saved row as the form takes it up
  const dirty = clean == null || !same(draft, clean) || jsonText != null || secret !== '' || Object.keys(local).length > 0;   // (a text that is not yet a value is unsaved work too)
  useLeaveGuard(dirty);
  const fieldsFor = useCallback(d => (spec.fields || []).filter(f => !f.showIf || f.showIf(d)), [spec]);
  const fields = useMemo(() => fieldsFor(draft), [fieldsFor, draft]);
  // typing that `set` does not see; keys: settings that were given another value — their fields start over from the draft,
  // the others keep what is being typed in them
  const bump = useCallback((keys = []) => {
    rev.current++;
    const hit = (spec.fields || []).map(f => f.key).filter(k => keys.some(x => k === x || k.startsWith(`${x}.`)));
    if (hit.length) setAgain(a => ({ ...a, ...Object.fromEntries(hit.map(k => [k, (a[k] || 0) + 1])) }));
  }, [spec]);
  const forget = useCallback(k => setErrs(e => { if (!e[k]) return e; const n = { ...e }; delete n[k]; return n; }), []);
  const set = useCallback((path, v) => { rev.current++; setDraft(d => setAt(d, path, v)); setMsg(null); }, []);
  // (a text that is not a value counts as typing: the answer of a save in flight must not wipe it)
  const setLocal = useCallback((k, m) => { if (m) rev.current++; setLocalState(s => { if ((s[k] || null) === (m || null)) return s; const n = { ...s }; if (m) n[k] = m; else delete n[k]; return n; }); }, []);
  // a choice that gives another field another shape: what that field held is kept, and is back when the choice is
  const swap = (f, v) => {
    const { field, blank: empty } = f.swaps; const was = draft[f.key]; if (v === was) return;
    if (!blankOf(was)) stash.current[word(was)] = draft[field];   // (no kind yet, after JSON without one: what is there belongs to the one chosen now)
    const d = { ...draft, [f.key]: v, [field]: Object.hasOwn(stash.current, v) ? stash.current[v] : blankOf(was) && draft[field] != null ? draft[field] : empty(v) };
    rev.current++; setDraft(d); setMsg(null); setErrs({}); setSummary([]);
  };
  // a new draft: whatever was asked for the one before (a save, a test collection) no longer belongs on the screen
  const start = (b, d, c) => { gen.current++; stash.current = {}; if (probeCtl.current) probeCtl.current.abort(); setProbing(false); setBusy(false); setBase(b); setDraft(d); setClean(c); setEpoch(e => e + 1); setJsonText(null); setSecret(''); setErrs({}); setSummary([]); setLocalState({}); setMsg(null); setConflict(null); setProbe(null); setAdvOpen(!spec.fields); };
  // on a narrow screen the form stands below the whole list: it is brought to who asked for it
  const [toForm, setToForm] = useState(0);
  useEffect(() => { if (!toForm || !window.matchMedia('(max-width: 900px)').matches) return; const h = document.getElementById('form-title'); if (h) { h.scrollIntoView({ block: 'start' }); h.focus({ preventScroll: true }); } }, [toForm]);
  const edit = x => { if (confirmDiscard()) { const d = draftOf(x); start(x, d, d); setToForm(n => n + 1); } };
  const copy = x => {
    if (!confirmDiscard()) return;
    const f = (spec.fields || []).find(q => q.key === spec.name); const tail = t('form.copy_suffix');
    const d = { ...draftOf(x), [spec.name]: `${String(x[spec.name] ?? '').slice(0, Math.max(0, ((f && f.max) || 128) - tail.length))}${tail}`, enabled: false };
    // (a copy is a new signal: it does not come to sit on the platform's own target or in its category)
    if (tab === 'signals') for (const [k, n] of [['target_id', 'targets'], ['category_id', 'categories']]) if ((lists[n] || []).some(q => q.id === d[k] && reservedRow(n, q))) d[k] = null;
    start(null, d, null); setToForm(n => n + 1);
  };
  const fresh = () => { if (confirmDiscard()) start(null, blank, blank); };

  // errors -> their fields; whatever has no control on the screen goes to the list above the form
  // (list: the fields of the draft the errors are about — after JSON was applied, not the ones still on the screen)
  const show = (byField, all, list = fields) => {
    const fields = list;   // eslint-disable-line no-shadow
    setWrong(Object.keys(byField || {}));
    const e = {}; const used = new Set();
    for (const [p, list] of Object.entries(byField || {})) {
      const f = fields.find(q => q.key === p) || fields.filter(q => p.startsWith(`${q.key}.`)).sort((a, b) => b.key.length - a.key.length)[0] || fields.find(q => q.key.startsWith(`${p}.`));
      if (f) { e[f.key] = [...new Set([...(e[f.key] || []), ...list])]; for (const m of list) used.add(m); }
    }
    setErrs(e); setSummary((all || []).filter(m => !used.has(m)));
    if (fields.some(f => f.fold && e[f.key])) setAdvOpen(true);
    setFocusTick(n => n + 1);
  };
  useEffect(() => {
    if (!focusTick || !formRef.current) return;
    const first = fields.find(f => errs[f.key]);
    // (a field of many rows: the input the error names, when there is one)
    const paths = first ? wrong.filter(p => p.startsWith(`${first.key}.`)) : [];
    const inputOf = p => {   // a setting without an input of its own: the row it is in
      for (let q = p; q.length > first.key.length; q = q.slice(0, q.lastIndexOf('.'))) {
        const x = [...formRef.current.querySelectorAll('[data-path]')].find(y => y.dataset.path === q);
        if (x) return x.matches('.row') ? x.querySelector('select, [data-act=drop]') : x;
      }
      return null;
    };
    const exact = paths.map(inputOf).find(Boolean) || (first && formRef.current.querySelector(`[data-field="${first.key}"] [aria-invalid=true]`));
    const el = exact || (first ? formRef.current.querySelector(`[data-field="${first.key}"] input, [data-field="${first.key}"] select, [data-field="${first.key}"] textarea, [data-field="${first.key}"] button:not(:disabled)`) : formRef.current.querySelector('.form-errors'));
    if (el) el.focus();
  }, [focusTick]);   // eslint-disable-line react-hooks/exhaustive-deps

  // the draft as it will be sent: typed JSON that was not applied yet is applied first — over the saved row, as the
  // server does it (a key the JSON leaves out stays what it is)
  const current = () => {
    if (jsonText == null) return draft;
    let o; try { o = JSON.parse(jsonText); } catch { o = null; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { setSummary([t('admin.bad_json')]); setErrs({}); setAdvOpen(true); setFocusTick(n => n + 1); return null; }
    const was = editing ? draftOf(base) : {}; const d = { ...was, ...stripManaged(o), ...(keyName in was ? { [keyName]: was[keyName] } : {}) };   // (which row it is: not the JSON's to say)
    rev.current++; stash.current = {}; setDraft(d); setJsonText(null); setEpoch(e => e + 1); setLocalState({});
    return d;
  };
  const missing = (d, half = local) => {   // half: texts that are not values, by field
    const e = {};
    for (const f of (spec.fields || []).filter(q => !q.showIf || q.showIf(d))) {
      if (half[f.key]) e[f.key] = [half[f.key]];
      else if (f.kind === 'password') { if (!editing && !secret) e[f.key] = [t('form.required')]; }
      else if (f.required && blankOf(getAt(d, f.key))) e[f.key] = [t('form.required')];
    }
    for (const p of spec.check ? spec.check(d) : []) e[p.path] = [t(p.key, { n: p.n })];
    return e;
  };
  // what the server says about what was sent. Changed meanwhile, the third row may be another one: said above the form,
  // not at a field
  const refused = (b, at, d) => (rev.current === at ? show(b.fields, b.errors, fieldsFor(d)) : show({}, [t('form.refused_sent'), ...b.errors]));
  // (a test collection's: what a save said meanwhile stays, and so does the focus — also when nothing was changed)
  const testRefused = (b, at, asked, d) => (rev.current === at && saves.current === asked ? show(b.fields, b.errors, fieldsFor(d))
    : setSummary(s => [...new Set([...s, ...(rev.current === at ? [] : [t('form.refused_sent')]), ...b.errors])]));
  const save = async () => {
    saves.current++; const applied = jsonText != null; const d = current(); if (!d) return;
    const miss = missing(d, applied ? {} : local);   // (what was half typed went with the fields the JSON replaced)
    if (Object.keys(miss).length) { setMsg(null); show(miss, [], fieldsFor(d)); return; }
    // a window that quiets many signals at once: said, with the number, before it is saved
    // (what will be stored: a field the draft does not carry is the stored row's, or the server's default — everything)
    if (tab === 'maintenance') {
      const eff = k => (k in d ? d[k] : editing ? base[k] : undefined); const scope = eff('scope') ?? 'all';
      if (eff('enabled') !== false && (scope === 'all' || scope === 'service_group')) {
        const links = byTarget((lists.service_targets || []).filter(l => l.enabled)); const w = { scope, scope_id: Number(eff('scope_id')) };
        const mine = (lists.signals || []).filter(s => activeSignal(s, lists) && !systemSignal(s, lists)).map(s => ({ ...s, services: servicesOf(s, links) })).filter(s => scope === 'all' || s.services.includes(w.scope_id));
        const n = mine.filter(s => applies(w, s)).length; const m = mine.length - n;   // (m: another service has them too)
        if (!window.confirm(lists.ready ? t(m ? 'mw.confirm_wide_shared' : 'mw.confirm_wide', { n, m }) : t('mw.confirm_wide_unknown'))) return;
      }
    }
    const body = { ...d };
    if (secret && fieldsFor(d).some(f => f.kind === 'password')) body.password = secret;   // (typed before the account was made a directory one: not sent)
    if (editing) { body.expected_updated_utc = base.updated_utc; if (base.version != null) body.expected_version = base.version; }
    const at = rev.current; const mine = gen.current;
    setBusy(true); setMsg(null); setConflict(null);
    try {
      const row = await api(editing ? `/api/v1/admin/${tab}/${encodeURIComponent(base[keyName])}` : `/api/v1/admin/${tab}`, { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
      if (!mounted.current) return;   // left the tab while saving: nothing more to do
      if (gen.current !== mine) { r.reload(); return; }   // another row was opened meanwhile: this answer is not about it
      const saved = draftOf(row);
      setBase(row); setClean(saved); setErrs({}); setSummary([]);
      if (rev.current === at) { stash.current = {}; setDraft(saved); setEpoch(e => e + 1); setSecret(''); setLocalState({}); }
      else if (keyName in saved) setDraft(d => ({ ...d, [keyName]: saved[keyName] }));   // typed on while it was saving: that stays, and stays unsaved — but the row has its name now
      setMsg(t('admin.saved')); r.reload(); maint.reload();   // (the frame's maintenance line and the lists that count signals follow a save)
    } catch (e) {
      if (!mounted.current || gen.current !== mine) return;
      if (e.status === 409 && e.body && e.body.current) { setErrs({}); setSummary([]); setConflict(e.body.current); setFocusTick(n => n + 1); }
      else if (e.status === 400 && e.body && e.body.errors) refused(e.body, at, d);
      else { setErrs({}); setSummary([e.message]); setFocusTick(n => n + 1); }
    } finally { if (mounted.current && gen.current === mine) setBusy(false); }
  };
  // a board back to what the product came with: a new version, decided on the version this form holds. Not with
  // unsaved work on the form; while it is asked nothing else is saved, and an answer for a draft that has been replaced
  // meanwhile only reads the list again.
  const toPreset = async () => {
    if (dirty) { setErrs({}); setSummary([t('form.revert_dirty')]); setFocusTick(n => n + 1); return; }
    if (!window.confirm(t('form.revert_confirm'))) return;
    const at = rev.current; const mine = gen.current;
    setBusy(true); setMsg(null); setConflict(null);
    try {
      const row = await api(`/api/v1/admin/boards/${encodeURIComponent(base.uid)}/revert`, { method: 'POST', body: JSON.stringify({ expected_version: base.version, to: { preset: true } }) });
      if (!mounted.current) return;
      if (gen.current !== mine) { r.reload(); return; }
      const saved = stripManaged(row);
      setBase(row); setClean(saved); setErrs({}); setSummary([]);
      if (rev.current === at) { stash.current = {}; setDraft(saved); setEpoch(e => e + 1); setLocalState({}); }
      setMsg(t('form.reverted', { v: row.version })); r.reload();
    } catch (e) {
      if (!mounted.current || gen.current !== mine) return;
      if (e.status === 409 && e.body && e.body.current) { setErrs({}); setSummary([]); setConflict(e.body.current); }
      else { setErrs({}); setSummary([e.body && e.body.error === 'nothing_to_revert' ? t('form.revert_same') : e.message]); }
      setFocusTick(n => n + 1);
    } finally { if (mounted.current && gen.current === mine) setBusy(false); }
  };
  const presetOf = editing && tab === 'boards' && base.origin !== 'preset' && rows.some(x => x.uid === base.uid && x.has_preset);
  const takeCurrent = () => { const d = draftOf(conflict); start(conflict, d, d); r.reload(); };

  // collect the draft once, nothing saved (read-only requests only; the server refuses the rest)
  const test = async () => {
    const d = current(); if (!d) return;
    if (probeCtl.current) probeCtl.current.abort();
    const c = (probeCtl.current = new AbortController());
    const limit = Math.min(Number(d.timeout_ms) || 5000, 30000); const at = rev.current; const asked = saves.current;
    setProbing(true); setProbe(null);
    try {
      const out = await api('/api/v1/admin/sources/test', { method: 'POST', signal: c.signal, timeoutMs: limit + 10000,
        body: JSON.stringify({ source_type: d.source_type, config_json: d.config_json || {}, timeout_ms: limit, max_rows: d.max_rows, max_bytes: d.max_bytes, failure_overrides_json: d.failure_overrides_json ?? undefined, source_id: editing ? base.id : undefined }) });
      if (!c.signal.aborted) setProbe({ ...out, cut: Number(d.timeout_ms) > 30000 });
    } catch (e) {
      if (c.signal.aborted) return;
      if (e.status === 400 && e.body && e.body.errors) { testRefused(e.body, at, asked, d); setProbe({ error: t('form.test_invalid') }); }
      else setProbe({ error: e.status === 422 ? (d.source_type === 'sql_scan' && e.body && e.body.hint ? t('form.test_422_sql', { hint: e.body.hint }) : t('form.test_422_http')) : e.status === 429 ? t('form.test_busy') : e.message });
    } finally { if (!c.signal.aborted) setProbing(false); }
  };

  const over = x => x.kind === 'once' && x.end_utc != null && Date.parse(x.end_utc) <= Date.now();   // a one-time window that is behind us
  const shown = useMemo(() => {
    const off = x => (tab === 'users' ? !!x.disabled : x.enabled === false || (tab === 'maintenance' && over(x)));
    const sys = x => !!spec.system && (tab === 'signals' ? systemSignal(x, lists) : (lists.signals || []).some(s => s.id === x.signal_id && systemSignal(s, lists)));
    return rows.filter(x => !sys(x)).map((x, i) => [x, i]).sort((a, b) => off(a[0]) - off(b[0]) || a[1] - b[1]).map(([x]) => ({ x, off: off(x) }));
  }, [rows, lists, tab, spec]);
  const cell = (x, c) => {
    const v = x[c.key];
    if (c.key === '@signals') return t('v.signals', { n: (lists.signals || []).filter(s => (tab === 'targets' ? s.target_id : s.source_id) === x.id).length });
    if (c.key === '@systems') return t('v.systems', { n: (lists.service_targets || []).filter(l => l.service_group_id === x.id && l.enabled).length });
    if (c.key === '@policy') return (lists.policies || []).some(p => p.signal_id === x.id) ? t('v.policy_set') : t('v.policy_default');
    if (c.key === '@scope') {
      const o = x.scope === 'all' ? null : refRows(SCOPE_LIST[x.scope], { ...lists, signals: lists.signals || [] }, spec).find(q => q.v === x.scope_id);
      return `${hasKey(`o.${x.scope}`) ? t(`o.${x.scope}`) : x.scope}${x.scope === 'all' ? '' : ` 「${o ? o.label : `#${x.scope_id}`}」`}`;
    }
    if (c.key === '@period') return x.kind === 'weekly' ? weekly(x) : over(x) ? t('v.mw_past', { span: span(x) }) : span(x);
    if (c.fmt === 'bool') return v ? t('v.on') : t('v.off');
    if (c.fmt === 'yes') return v ? t('v.yes') : '';
    if (c.fmt === 'secs') return t('v.secs', { n: v });
    if (c.opt) return v == null ? '' : hasKey(`o.${v}`) ? t(`o.${v}`) : String(v);   // (a code without a word: the code)
    if (c.ref) { const o = refRows(c.ref, { ...lists, signals: lists.signals || [] }, spec).find(q => q.v === v); return o ? o.label : v == null ? t('common.none') : String(v); }
    return String(v ?? '');
  };
  const nameOf = x => (tab === 'policies' ? cell(x, spec.cols[0]) : tab === 'service_targets' ? `${cell(x, spec.cols[0])} – ${cell(x, spec.cols[1])}` : x[spec.name]);
  const view = jsonText ?? JSON.stringify(draft, null, 2);
  const folded = fields.filter(f => f.fold);

  return <div className="admin" data-testid={`admin-${tab}`}>
    <section className="widget">{!r.data ? <Loading /> : <div className="scroll"><table><thead><tr>{spec.cols.map(c => <th key={c.key} scope="col">{t(c.label)}</th>)}<th scope="col"><span className="sr-only">{t('admin.edit')}</span></th></tr></thead><tbody>
      {shown.map(({ x, off }) => <tr key={x[keyName]} className={off ? 'off' : undefined} aria-current={editing && base[keyName] === x[keyName] ? 'true' : undefined}>{spec.cols.map(c => <td key={c.key}>{cell(x, c)}</td>)}
        <td className="acts"><button type="button" aria-label={t('admin.editing', { k: nameOf(x) })} onClick={() => edit(x)}>{t('admin.edit')}</button>
          {spec.copy ? <button type="button" aria-label={t('form.copying', { k: nameOf(x) })} onClick={() => copy(x)}>{t('form.copy')}</button> : null}</td></tr>)}
    </tbody></table></div>}</section>
    <section className="widget form" ref={formRef} aria-labelledby="form-title">
      <h2 id="form-title" tabIndex={-1}>{editing ? t('admin.editing', { k: nameOf(base) }) : clean == null ? t('form.copy_title') : t('admin.new')}</h2>
      <p className="muted">{t('form.hint')}</p>
      {editing && reservedRow(tab, base) ? <p className="warn" data-testid="reserved-note">{t('form.reserved_note')}</p> : null}
      {editing && ENTITY_OF[tab] ? <p><a data-testid="history-link" href={href(['admin', 'audit'], { entity: ENTITY_OF[tab], entity_id: base[keyName] })}>{t('form.history')}</a></p> : null}
      {tab === 'boards' && editing && base.enabled ? <p><a data-testid="wall-link" href={href(['wall', base.uid])} target="_blank" rel="noopener noreferrer">{t('board.on_wall')}</a> <span className="muted">{t('board.on_wall_hint')}</span></p> : null}
      <div className="form-errors" role="alert" tabIndex={-1}>
        {summary.length ? <ul className="err">{summary.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
        {conflict ? <p className="err">{t('form.conflict')} <button type="button" onClick={takeCurrent}>{t('form.load_current')}</button></p> : null}
      </div>
      {jsonText != null ? <p className="warn" data-testid="json-pending">{t('form.json_pending')} <button type="button" onClick={() => setJsonText(null)}>{t('form.json_discard')}</button></p> : null}
      <fieldset className="plain" disabled={jsonText != null}>
      {fields.filter(f => !f.fold).map(f => <Field key={`${f.key}#${epoch}.${again[f.key] || 0}`} f={f} swap={swap} draft={draft} set={set} errors={errs[f.key] || (local[f.key] ? [local[f.key]] : null)} wrong={errs[f.key] ? wrong : NONE} forget={forget} lists={lists} spec={spec} editing={editing} creating={busy && !editing} secret={secret} setSecret={setSecret} setLocal={setLocal} bump={bump} />)}
      </fieldset>
      {tab === 'boards' && editing && draft.kind !== base.kind ? <p className="warn" data-testid="kind-note">{t('board.kind_note')}</p> : null}
      <OffNote tab={tab} base={base} draft={draft} lists={lists} />
      {spec.json === false && !folded.length ? null : <details className="adv" open={advOpen} onToggle={e => setAdvOpen(e.currentTarget.open)}><summary>{t('form.advanced')}</summary>
        <fieldset className="plain" disabled={jsonText != null}>{folded.map(f => <Field key={`${f.key}#${epoch}.${again[f.key] || 0}`} f={f} draft={draft} set={set} errors={errs[f.key] || (local[f.key] ? [local[f.key]] : null)} wrong={errs[f.key] ? wrong : NONE} forget={forget} lists={lists} spec={spec} editing={editing} creating={busy && !editing} secret={secret} setSecret={setSecret} setLocal={setLocal} bump={bump} />)}</fieldset>
        {spec.json === false ? null : <><label className="block">{t('admin.json')}<textarea className="json" value={view} spellCheck={false} onChange={e => { rev.current++; setJsonText(e.target.value); setMsg(null); }} /></label>
          <div className="row"><button type="button" disabled={jsonText == null} onClick={() => { if (current()) { setErrs({}); setSummary([]); } }}>{t('form.apply_json')}</button><span className="muted">{t('form.json_hint')}</span></div></>}
      </details>}
      <div className="row"><button type="button" className="primary" disabled={busy} onClick={save}>{t('admin.save')}</button>
        {spec.test ? <button type="button" disabled={probing} onClick={test}>{probing ? t('form.testing') : t('form.test')}</button> : null}
        <button type="button" onClick={fresh}>{t('admin.reset')}</button>
        {presetOf ? <button type="button" disabled={busy} data-testid="to-preset" onClick={toPreset}>{t('form.to_preset')}</button> : null}</div>
      <div role="status">{msg ? <p className="ok">{msg}</p> : null}
        {spec.test ? <div data-testid="draft-test">{probe ? <><ProbeResult r={probe} />{probe.cut ? <p className="muted">{t('form.test_cut')}</p> : null}</> : null}</div> : null}</div>
    </section>
    {spec.preview && lists.ready ? <PolicyPreview key={`${word(draft.signal_id)}:${base ? base.version : ''}`} signalId={draft.signal_id ?? null} draft={draft} /> : null}
  </div>;
}
