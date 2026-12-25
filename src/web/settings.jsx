// The settings (U10c): one table, one value changed at a time. The save says which value it replaces (a change by somebody
// else is shown, not overwritten); lowering a retention limit is confirmed with what the server says it will take, a
// change of where HTTP may connect with both lists side by side.
import { useEffect, useRef, useState } from 'react';
import { t, hasKey } from './strings';
import { api, useApi, href, full, useLeaveGuard, confirmDiscard } from './lib';
import { Loading } from './ui';

// in the order of the screen; a setting this build has no words for follows them, by its key
const ORDER = ['cycle_s', 'collect_max', 'buffer_max', 'http_allow', 'self_stale_s', 'display_tz', 'ack_expire_h', 'accept_hours', 'raw_days', 'hourly_days', 'heartbeat_days', 'retention_hour_local', 'retention_batch'];
const place = k => { const i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i; };
export const settingName = k => (hasKey(`set.${k}`) ? t(`set.${k}`) : k);
const unitOf = k => (hasKey(`set.u.${k}`) ? t(`set.u.${k}`) : '');
const shown = (k, v) => (v === '' ? t('set.empty') : `${v}${unitOf(k)}`);
const ZONES = (() => { try { return [...new Set([...Intl.supportedValuesOf('timeZone'), 'UTC'])]; } catch { return []; } })();

function effectText(k, e) {
  if (!e) return '';
  if (e.kind === 'delete') return e.before_utc ? t(k === 'raw_days' ? 'set.eff.delete_raw' : 'set.eff.delete', { what: t(`set.what.${k}`), before: full(e.before_utc) }) : t('set.eff.delete_none', { what: t(`set.what.${k}`) });
  if (e.kind === 'close') return e.from_utc ? t('set.eff.close', { from: full(e.from_utc), before: full(e.before_utc) }) : t('set.eff.close_none');
  if (e.kind === 'drop') return e.dropped ? t('set.eff.drop', { held: e.held, dropped: e.dropped }) : t('set.eff.drop_none', { held: e.held });
  return '';
}

function Form({ row, onDone, onClose, onStale, setDirty, busy, setBusy }) {
  const k = row.key;
  const [was, setWas] = useState(row.value);        // the value this change replaces
  const [v, setV] = useState(row.value);
  const [err, setErr] = useState(null); const [ask, setAsk] = useState(null); const [note, setNote] = useState(null);
  const input = useRef(null); const alive = useRef(true); const askRef = useRef(null);
  useEffect(() => { alive.current = true; input.current.focus(); return () => { alive.current = false; }; }, []);
  useEffect(() => { setDirty(v !== was); }, [v, was, setDirty]);
  useEffect(() => { if (ask && askRef.current) askRef.current.focus(); }, [ask]);
  const put = x => { setV(x); setErr(null); setAsk(null); };
  const whole = row.min != null;
  const save = async (value, confirmed) => {
    if (whole && (!/^(0|[1-9]\d*)$/.test(value) || Number(value) < row.min || Number(value) > row.max)) { setErr(t('set.bad_number', { min: row.min, max: row.max })); return; }
    if (value === '' && k !== 'http_allow') { setErr(t('set.need')); return; }
    if (value === was) { setErr(t('set.same')); return; }
    if (k === 'http_allow' && !confirmed) { setAsk({ kind: 'http', to: value }); return; }
    setBusy(true); setErr(null); setNote(null);
    try {
      await api(`/api/v1/admin/settings/${encodeURIComponent(k)}`, { method: 'PUT', body: JSON.stringify({ value, expected_value: was, ...(confirmed && confirmed !== 'http' ? { confirm: confirmed } : {}) }) });
      if (alive.current) onDone(k, value);
    } catch (e) {
      if (!alive.current) return;
      const b = e.body || {};
      setAsk(null);
      if (e.status === 409 && b.error === 'confirm_needed') setAsk({ kind: 'decrease', to: value, effect: b.effect });
      else if (e.status === 409 && b.current) { setWas(b.current.value); onStale(); setNote(t('set.conflict', { v: shown(k, b.current.value) })); }
      else if (b.error === 'stale_too_short') setErr(t(k === 'cycle_s' ? 'set.pair_cycle' : 'set.pair_stale', { n: b.needs }));
      else if (e.status === 400 && k === 'display_tz') setErr(b.suggest ? t('set.bad_zone_as', { zone: b.suggest }) : t('set.bad_zone'));
      else if (e.status === 400 && k === 'http_allow') setErr(`${t('set.bad_allow')} ${(b.errors || []).join(' · ')}`);
      else setErr(e.message);
      if (!(e.status === 409 && b.error === 'confirm_needed')) input.current.focus();
    } finally { if (alive.current) setBusy(false); }
  };
  const said = `set-help${err ? ' set-err' : ''}`;
  return <section className="widget form" aria-labelledby="set-title" data-testid="setting-form">
    <h2 id="set-title">{t('admin.editing', { k: settingName(k) })}</h2>
    <form onSubmit={e => { e.preventDefault(); if (!busy) save(v.trim(), null); }}>
      <label className="block" htmlFor="fld-setting">{settingName(k)}{unitOf(k) ? ` (${unitOf(k)})` : ''}{whole ? ` — ${t('set.range', { min: row.min, max: row.max })}` : ''}</label>
      <input id="fld-setting" ref={input} type="text" inputMode={whole ? 'numeric' : undefined} maxLength={400} value={v} readOnly={busy} autoComplete="off" spellCheck={false} list={k === 'display_tz' ? 'set-zones' : undefined}
        aria-invalid={err ? 'true' : undefined} aria-describedby={said} onChange={e => put(e.target.value)} />
      {k === 'display_tz' ? <datalist id="set-zones">{ZONES.map(z => <option key={z} value={z} />)}</datalist> : null}
      <p className="muted" id="set-help">{hasKey(`set.h.${k}`) ? t(`set.h.${k}`) : ''} {hasKey(`set.w.${k}`) ? <b>{t('set.applies', { when: t(`set.w.${k}`) })}</b> : null}</p>
      <div role="alert">{err ? <p className="err" id="set-err">{err}</p> : null}{note ? <p className="warn" data-testid="set-conflict">{note}</p> : null}</div>
      {ask ? <div className="warnbox" role="group" aria-labelledby="set-ask" aria-describedby="set-ask-what" tabIndex={-1} ref={askRef} data-testid="set-confirm">
        <p id="set-ask"><b>{ask.kind === 'http' ? t('set.ask_http') : t('set.ask_decrease', { from: shown(k, was), to: shown(k, ask.to) })}</b></p>
        <div id="set-ask-what">{ask.kind === 'http' ? <><dl className="twolists"><dt>{t('set.before')}</dt><dd><code>{shown(k, was)}</code></dd><dt>{t('set.after')}</dt><dd><code>{shown(k, ask.to)}</code></dd></dl><p>{t('set.http_note')}</p></>
          : <p>{effectText(k, ask.effect)}{ask.effect && ask.effect.at_utc ? ` ${t('set.eff.at', { at: full(ask.effect.at_utc) })}` : ''}</p>}</div>
        <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => save(ask.to, ask.kind === 'http' ? 'http' : ask.effect)}>{t(ask.kind === 'http' ? 'set.do_http' : 'set.do_decrease')}</button>
          <button type="button" disabled={busy} onClick={() => { setAsk(null); input.current.focus(); }}>{t('set.back')}</button></div>
      </div> : <div className="row"><button type="submit" className="primary" disabled={busy}>{t('admin.save')}</button><button type="button" disabled={busy} onClick={onClose}>{t('set.close')}</button></div>}
    </form>
    <p><a data-testid="history-link" href={href(['admin', 'audit'], { entity: 'setting', entity_id: k })}>{t('form.history')}</a></p>
  </section>;
}

export function SettingsPage() {
  const s = useApi('/api/v1/admin/settings', 0);
  const [open, setOpen] = useState(null);           // { row, n }: n makes the same row a new form
  const [dirty, setDirty] = useState(false); const [busy, setBusy] = useState(false); const [msg, setMsg] = useState(null);
  const back = useRef(null); const root = useRef(null);
  useLeaveGuard(dirty || busy);
  // the form is gone: the reader is back at the row it came from
  useEffect(() => { if (open || !back.current || !root.current) return; const b = root.current.querySelector(`button[data-key="${back.current}"]`); back.current = null; if (b) b.focus(); }, [open]);
  if (!s.data) return s.error ? <p className="err" role="alert">{t('common.failed')}</p> : <Loading />;
  const all = [...s.data].sort((a, b) => place(a.key) - place(b.key) || (a.key < b.key ? -1 : 1));
  const own = all.filter(r => r.system); const rows = all.filter(r => !r.system);
  const edit = r => { if (busy || (dirty && !confirmDiscard())) return; setMsg(null); setDirty(false); setOpen(o => ({ row: r, n: (o ? o.n : 0) + 1 })); };
  const shut = k => { back.current = k; setDirty(false); setOpen(null); };
  const who = r => (r.updated_by ? `${r.updated_by} · ${full(r.updated_utc)}` : t('common.none'));
  return <div className="admin" data-testid="admin-settings" ref={root}>
    <section className="widget"><p className="muted">{t('set.hint')}</p>
      {s.error ? <p className="err" role="alert">{t('common.failed')}</p> : null}
      <div role="status">{msg ? <p className="ok">{msg}</p> : null}</div>
      <div className="scroll"><table><thead><tr><th scope="col">{t('set.col.name')}</th><th scope="col">{t('set.col.value')}</th><th scope="col">{t('set.col.range')}</th><th scope="col">{t('set.col.who')}</th><th scope="col"><span className="sr-only">{t('admin.edit')}</span></th></tr></thead>
        <tbody>{rows.map(r => <tr key={r.key} data-key={r.key} aria-current={open && open.row.key === r.key ? 'true' : undefined}><td>{settingName(r.key)}<br /><code className="muted">{r.key}</code></td><td>{shown(r.key, r.value)}{r.used != null ? <><br /><span className="warn">{t('set.used', { v: shown(r.key, r.used) })}</span></> : null}</td>
          <td className="nw">{r.min != null ? t('set.range', { min: r.min, max: r.max }) : ''}</td><td>{who(r)}</td>
          <td className="acts"><button type="button" data-key={r.key} disabled={busy} aria-label={t('admin.editing', { k: settingName(r.key) })} onClick={() => edit(r)}>{t('admin.edit')}</button></td></tr>)}</tbody></table></div>
      <details className="adv"><summary>{t('set.system')}</summary><p className="muted">{t('set.system_hint')}</p>
        <table className="kv" data-testid="settings-system"><tbody>{own.map(r => <tr key={r.key}><th scope="row"><code>{r.key}</code></th><td>{r.value === '' ? t('common.none') : r.value}</td></tr>)}</tbody></table></details></section>
    {open ? <Form key={`${open.row.key}#${open.n}`} row={open.row} busy={busy} setBusy={setBusy} setDirty={setDirty} onStale={s.reload} onClose={() => { if (confirmDiscard()) shut(open.row.key); }}
      onDone={(k, v) => { setMsg(t('set.saved', { name: settingName(k), v: shown(k, v) })); shut(k); s.reload(); }} /> : null}
  </div>;
}
