// The audit trail on the screen (U3b): filters in the address, one sentence per change, the fields that differ when a
// row is opened, export, and — for a board's rows — going back to that version. The list keeps its own pages (the
// cursor of the next page is in a header).
import { useEffect, useRef, useState } from 'react';
import { t, hasKey } from './strings';
import { api, useApi, go, href, full, typedRange } from './lib';
import { useFilterDraft } from './board';
import { FORMS } from './forms';
import { settingName } from './settings';
import { TABS, diff, parse, text, clip, nameOf, isVersion } from './changes.mjs';

const FILTERS = ['entity', 'entity_id', 'actor', 'action', 'from', 'to'];
const ENTITIES = [...Object.keys(TABS), 'alert', 'setting', 'audit_log', 'diagnostics', 'source_draft', 'config', 'engine'];
const ACTIONS = ['create', 'update', 'revert', 'ack', 'unack', 'ack_expired', 'take', 'release', 'note', 'login', 'login_failed', 'login_throttled', 'login_many_failures', 'password_change', 'password_change_failed', 'export', 'import', 'probe', 'test', 'host_check', 'store_outage'];
const PAGE = 50;
const word = (kind, k) => (hasKey(`audit.${kind}.${k}`) ? t(`audit.${kind}.${k}`) : String(k ?? ''));
// (names of what is in no form)
const LABELS = { setting: { value: 'set.col.value' }, app_user: { source: 'audit.f.source', reason: 'audit.f.reason' },
  channel: { group_wait_s: 'f.channel.group_wait', group_interval_s: 'f.channel.group_interval', repeat_interval_s: 'f.channel.repeat' } };
export const fieldLabel = (entity, path) => { const tab = TABS[entity]; const f = tab && FORMS[tab] && (FORMS[tab].fields || []).find(x => x.key === path); const k = f ? f.label : (LABELS[entity] || {})[path]; return k ? t(k) : null; };
const shown = v => { if (typeof v === 'string' && /^dir_[a-z_]+$/.test(v)) { const k = `audit.reason.${v}`; const w = t(k); if (w !== k) return w; }   // why a sign-in failed
  const s = text(v); return s == null || s === '' ? t('common.none') : s; };

// a value in full: a long one in a box of its own height that can be copied (a definition, a query)
function Val({ v }) {
  const s = shown(v); const box = useRef(null); const [said, setSaid] = useState(null);
  if (s.length <= 120 && !s.includes('\n')) return s;
  const whole = v && typeof v === 'object' ? JSON.stringify(v, null, 2) : s;
  const select = () => { const g = window.getSelection(); g.removeAllRanges(); const a = document.createRange(); a.selectNodeContents(box.current); g.addRange(a); box.current.focus(); setSaid('hand'); };
  const copy = () => { if (navigator.clipboard) navigator.clipboard.writeText(whole).then(() => setSaid('ok'), select); else select(); };   // (no clipboard on a plain http page)
  return <><pre ref={box} tabIndex={0} role="group" aria-label={t('audit.long', { n: whole.length })}>{whole}</pre>
    <button type="button" className="no-print" onClick={copy}>{t('audit.copy')}</button> <span role="status">{said ? t(said === 'ok' ? 'handover.copied' : 'handover.copy_failed') : ''}</span></>;
}

function Row({ r, board, onRevert, busy }) {
  const [open, setOpen] = useState(false);
  const before = parse(r.before_json); const after = parse(r.after_json);
  const lost = before === '(unreadable)' || after === '(unreadable)';
  const d = r.action === 'create' ? diff(null, after).filter(x => x.after != null) : diff(before, after);
  const one = r.action !== 'create' && d.length === 1 ? d[0] : null;
  const label = p => fieldLabel(r.entity, p) || p;
  const name = r.entity === 'setting' ? settingName(nameOf(r, before, after)) : nameOf(r, before, after);
  const head = <><span className="when">{full(r.at_utc)}</span> · <b>{r.actor}</b> · {word('entity', r.entity)}{name ? ` 「${name}」` : ''}{r.entity === 'rag_policy' && name !== String(r.entity_id) ? ` #${r.entity_id}` : ''} {word('action', r.action)}
    {one ? <> · {label(one.path)} <span className="was">{clip(shown(one.before), 60)}</span> → <span className="is">{clip(shown(one.after), 60)}</span></> : null}
    {!one && d.length > 0 && r.action !== 'create' ? ` · ${t('audit.n_fields', { n: d.length })}` : ''}{lost ? ` · ${t('audit.unreadable')}` : ''}</>;
  const revert = r.entity === 'board' && board && isVersion(after) && after.version !== board.version
    ? <button type="button" disabled={busy} onClick={() => onRevert(r, after, board)}>{t('audit.revert', { v: after.version ?? '?' })}</button> : null;
  if (!d.length) return <li data-id={r.id}><div className="line">{head} {revert}</div></li>;
  return <li data-id={r.id}><details onToggle={e => setOpen(e.currentTarget.open)}><summary>{head}</summary>
    {open ? <><div className="scroll"><table className="diff"><thead><tr><th scope="col">{t('audit.col.field')}</th><th scope="col">{t('audit.col.before')}</th><th scope="col">{t('audit.col.after')}</th></tr></thead>
      <tbody>{d.map(x => <tr key={x.path}><th scope="row">{fieldLabel(r.entity, x.path) || <code>{x.path}</code>}</th>
        <td><Val v={x.before} /></td><td><Val v={x.after} /></td></tr>)}</tbody></table></div>
    {r.entity === 'setting' ? <p><a href={href(['admin', 'settings'])}>{t('audit.to_settings')}</a></p> : null}</> : null}
  </details>{revert}</li>;
}

export function AuditPage({ query }) {
  const f = Object.fromEntries(FILTERS.filter(k => query[k]).map(k => [k, query[k]]));
  const at = /^[1-9]\d{0,17}$/.test(query.at || '') ? query.at : null;
  const key = JSON.stringify([f, at]);
  const [st, setSt] = useState({ key: null, rows: [], next: null, more: false, error: null, busy: false });
  const seq = useRef(0); const ctl = useRef(null); const keyRef = useRef(key); keyRef.current = key;
  const load = (before, prev) => {
    const n = ++seq.current;
    if (ctl.current) ctl.current.abort();
    ctl.current = new AbortController();
    setSt(s => ({ ...s, key, rows: prev, busy: true, error: null, ...(prev.length ? {} : { next: null, more: false }) }));   // (a first page owes nothing to the list before it)
    const qs = new URLSearchParams({ ...f, limit: String(PAGE), ...(before ? { before_id: before } : {}) });
    api(`/api/v1/admin/audit?${qs}`, { raw: 'json', signal: ctl.current.signal }).then(r => {
      const rows = r.data;
      if (n === seq.current) setSt({ key, rows: [...prev, ...rows], next: r.headers.get('x-next-before-id'), more: r.headers.get('x-has-more') === 'true', error: null, busy: false });
    }, e => { if (n === seq.current) setSt(s => ({ ...s, busy: false, error: e })); });
  };
  // a new address starts over (an answer for the one before is dropped)
  useEffect(() => { load(at ? String(BigInt(at) + 1n) : null, []); return () => { seq.current++; if (ctl.current) ctl.current.abort(); }; }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const rows = st.key === key ? st.rows : [];

  // --- the filter form: what is typed stays here until it is asked for; times are typed in the display zone
  const { zone, draft, setDraft, was } = useFilterDraft(f, key, Object.fromEntries(FILTERS.map(k => [k, f[k] || '']))); const [bad, setBad] = useState(null);
  useEffect(() => { setBad(null); setMsg(null); setExp(x => ({ ...x, msg: null, err: null })); }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const put = k => e => setDraft(d => ({ ...d, [k]: e.target.value }));
  const submit = e => {
    e.preventDefault();
    const span = typedRange(draft, f, zone); if (span.bad) { setBad(t(span.bad)); return; }
    const rest = FILTERS.filter(k => k !== 'from' && k !== 'to').map(k => [k, String(draft[k] || '').trim()]);
    setBad(null); go(href(['admin', 'audit'], { ...Object.fromEntries(rest), ...span }));
  };

  // --- a board's row: back to that version (a new version; decided on the version the board has now)
  const hasBoards = rows.some(r => r.entity === 'board');
  const boards = useApi(hasBoards ? '/api/v1/admin/boards' : null, 0);
  const [msg, setMsg] = useState(null); const [busy, setBusy] = useState(false);
  const alive = useRef(true); const expCtl = useRef(null); useEffect(() => () => { alive.current = false; if (expCtl.current) expCtl.current.abort(); }, []);
  const onRevert = async (r, after, board) => {
    if (busy || !window.confirm(t('audit.revert_confirm', { title: board.title, v: after.version ?? '?' }))) return;
    const asked = key;   // the list this was clicked in: an answer that comes after another filter was chosen changes nothing there
    setBusy(true); setMsg(null);
    try {
      const row = await api(`/api/v1/admin/boards/${encodeURIComponent(board.uid)}/revert`, { method: 'POST', body: JSON.stringify({ expected_version: board.version, to: { audit_id: String(r.id) } }) });
      if (!alive.current || keyRef.current !== asked) return;
      setMsg({ ok: t('audit.reverted', { title: row.title, v: row.version }) });
    } catch (e) {
      if (!alive.current || keyRef.current !== asked) return;
      setMsg({ err: e.status === 409 ? t('audit.revert_conflict') : e.status === 404 ? t('audit.revert_gone') : e.body && e.body.error === 'nothing_to_revert' ? t('audit.revert_same') : e.message });
    } finally {
      // read again from the newest (an address that started at a chosen row would hide what was just written)
      if (alive.current) { setBusy(false); boards.reload(); if (keyRef.current === asked) { if (at) go(href(['admin', 'audit'], f), { replace: true }); else load(null, []); } }
    }
  };

  // --- export: the filters of the address, as a file (not while the form holds filters that were not asked for yet)
  const pending = JSON.stringify(draft) !== JSON.stringify(was);
  const [redact, setRedact] = useState(false); const [exp, setExp] = useState({ busy: false, msg: null, err: null });
  const exportCsv = async () => {
    setExp({ busy: true, msg: null, err: null });
    try {
      const ctl = (expCtl.current = new AbortController());
      const r = await api('/api/v1/admin/audit/export', { method: 'POST', raw: 'blob', signal: ctl.signal, timeoutMs: 120000, body: JSON.stringify({ ...f, redact }) });
      const blob = r.data; const n = r.headers.get('x-rows'); const cut = r.headers.get('x-truncated') === 'true';
      if (!alive.current) return;   // left the screen (or signed out) while it was coming: no file appears afterwards
      const url = URL.createObjectURL(blob); const a = document.createElement('a');
      a.href = url; a.download = redact ? 'audit-redacted.csv' : 'audit.csv'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (alive.current) setExp({ busy: false, msg: cut ? t('audit.export_cut', { n }) : t('audit.export_done', { n }), err: null });
    } catch (e) { if (alive.current) setExp({ busy: false, msg: null, err: e.status === 429 ? t('audit.export_busy') : e.message }); }
  };

  return <div className="audit" data-testid="audit">
    <section className="widget"><form className="filters" onSubmit={submit} aria-label={t('audit.filters')}>
      <label>{t('audit.f.entity')}<select value={draft.entity} onChange={put('entity')}><option value="">{t('common.all')}</option>
        {draft.entity && !ENTITIES.includes(draft.entity) ? <option value={draft.entity}>{draft.entity}</option> : null}{ENTITIES.map(k => <option key={k} value={k}>{word('entity', k)}</option>)}</select></label>
      <label>{t('audit.f.entity_id')}<input value={draft.entity_id} maxLength={64} onChange={put('entity_id')} /></label>
      <label>{t('audit.f.actor')}<input value={draft.actor} maxLength={64} onChange={put('actor')} /></label>
      <label>{t('audit.f.action')}<select value={draft.action} onChange={put('action')}><option value="">{t('common.all')}</option>
        {draft.action && !ACTIONS.includes(draft.action) ? <option value={draft.action}>{draft.action}</option> : null}{ACTIONS.map(k => <option key={k} value={k}>{word('action', k)}</option>)}</select></label>
      <label>{t('audit.f.from')} <span className="muted hint">{zone}</span><input value={draft.from} placeholder="2026-01-31 22:00" onChange={put('from')} /></label>
      <label>{t('audit.f.to')} <span className="muted hint">{zone}</span><input value={draft.to} placeholder="2026-02-01 06:00" onChange={put('to')} /></label>
      <div className="row"><button type="submit" className="primary">{t('audit.apply')}</button><a href={href(['admin', 'audit'])}>{t('audit.clear')}</a></div>
      {bad ? <p className="err" role="alert">{bad}</p> : null}
    </form></section>
    <section className="widget"><h2>{t('audit.list')}</h2>
      <p className="muted">{t('audit.hint')}{at ? ` ${t('audit.from_row')}` : ''}</p>
      <div role="status">{msg && msg.ok ? <p className="ok">{msg.ok}</p> : null}{msg && msg.err ? <p className="err">{msg.err}</p> : null}</div>
      {st.error ? <p className="err" role="alert">{st.error.status === 400 ? t('audit.bad_filter') : t('common.failed')}</p> : null}
      {rows.length ? <ul className="audit-rows" data-testid="audit-rows">{rows.map(r => <Row key={r.id} r={r} busy={busy} onRevert={onRevert}
        board={r.entity === 'board' && boards.data ? boards.data.find(b => String(b.uid).toLowerCase() === String(r.entity_id).toLowerCase()) : null} />)}</ul>
        : st.busy ? <p className="muted" role="status">{t('common.loading')}</p> : !st.error ? <p data-testid="audit-none">{t('audit.none')}</p> : null}
      {st.key === key && st.more ? <button type="button" disabled={st.busy} data-testid="audit-more" onClick={() => load(st.next, rows)}>{t('audit.more')}</button> : null}
    </section>
    <section className="widget"><h2>{t('audit.export')}</h2>
      <p className="muted">{t('audit.export_hint')}</p>
      <div className="row"><label className="check"><input type="checkbox" checked={redact} onChange={e => setRedact(e.target.checked)} /> {t('audit.redact')}</label>
        <button type="button" disabled={exp.busy || pending} data-testid="audit-export" onClick={exportCsv}>{exp.busy ? t('audit.exporting') : t('audit.export_do')}</button></div>
      {pending ? <p className="warn">{t('audit.export_pending')}</p> : null}
      <div role="status">{exp.msg ? <p className="ok" data-testid="audit-exported">{exp.msg}</p> : null}{exp.err ? <p className="err">{exp.err}</p> : null}</div>
    </section>
  </div>;
}
