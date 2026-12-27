// The screens people work from (docs/adr/011): the overview of the business services, one service, one system. They answer
// in this order: which service, why, whom to tell. What the state is comes from the server; the words from evidence.mjs.
import { t, hasKey } from './strings';
import { useApi, href, moment, until, dur } from './lib';
import { fmtVal } from './format.mjs';
import { evidence, kindOf, isPlatform } from './evidence.mjs';
import { StateBadge, Loading, Page, Reason } from './ui';
import { useSummary, useStale, SummaryVerdict, Board } from './board';

const words = evidence({ t, hasKey, at: moment, until, dur, val: fmtVal });
const KINDS = ['red', 'unknown', 'amber', 'hold', 'green'];
const toService = id => href(['services', id]); const toSystem = id => href(['systems', id]); const toSignal = id => href(['signals', id]); const toAlert = id => href(['alerts'], { open: id });

// While what is shown may not be the present it is dimmed, and says since when: no answer or no collection (the band on
// top says which), this page's own request failing (`error`) while others are answered, or results that are not all saved.
// Its own clock: only this box is looked at every second, what is in it is not drawn again.
function Fresh({ at, error, children }) {
  const s = useStale(true); const old = !s ? (error ? 'unread' : null) : s.kind === 'degraded' && error ? 'unread' : s.kind;
  return <div className={old ? 'old' : undefined} data-testid="fresh" data-old={old || undefined}>
    {old ? <p className="warn" role="status">{old === 'degraded' ? t('sb.part_old') : <>{old === 'unread' ? `${t('board.stale')} ` : null}{t('sb.last_known', { at: moment(at) })}</>}</p> : null}{children}</div>;
}
// who has it: the one who took it; one who only acknowledged it has seen it, and is named as that
const who = a => (a.assignee ? t('sb.owner', { who: a.assignee }) : a.ack_by ? t('sb.acked', { who: a.ack_by }) : t('sb.nobody'));
const AlertLink = ({ a }) => <a href={toAlert(a.id)} data-testid="svc-alert"><span className="nw">#{a.id}</span> {who(a)}</a>;

// why a service or a system is what it is: the signal (a link) and since when, what was last seen, what else is wrong
function Why({ j, nowMs, bare }) {
  const v = words.verdict(j, bare);
  const what = v.signal ? <a href={toSignal(v.signal.id)}>{v.signal.text}</a> : v.system ? <a href={toSystem(v.system.id)}>{v.system.text}</a> : null;
  return <div className="why" data-testid="why">
    {v.before || what ? <p>{v.before}{v.before && what ? ' ' : null}{what}{v.timed ? <span className="nw"> · {words.lasting(j.lead, nowMs)}</span> : null}</p> : null}
    {v.after ? <p className="seen">{v.after}</p> : null}
    {v.beside.length ? <p className="muted beside">{v.beside.join(' · ')}</p> : null}
  </div>;
}

function CountLine({ list }) {
  const n = Object.fromEntries(KINDS.map(k => [k, list.filter(g => kindOf(g) === k).length]));
  const watching = list.filter(g => g.reason === 'green' && g.counts.watching > 0).length;
  const worst = n.red ? ' v-red' : n.unknown ? ' v-gray' : n.amber ? ' v-amber' : '';
  return <p className={`sum-verdict${worst}`} data-testid="svc-count">{n.green === list.length ? (watching ? t('sb.ok_watching', { n: list.length, k: watching }) : t('sb.all_ok', { n: list.length }))
    : t('sb.count', { n: list.length, list: KINDS.filter(k => n[k]).map(k => t('sb.kind', { state: words.word(k), n: n[k] })).join(' · ') })}</p>;
}
function Mmp({ p }) {
  const ok = p.state === 'green' && ['ok', 'starting'].includes(p.health);
  return ok ? t(p.health === 'starting' ? 'sb.mmp_starting' : 'sb.mmp_ok') : <b className="warn">{t('sb.mmp_bad')}{p.reason_code ? <> (<Reason code={p.reason_code} />)</> : null}</b>;
}

export function Overview({ me }) {
  const { data: d, error } = useSummary();
  const title = t('page.summary');
  if (!d) return <Page title={title}>{error ? <p className="err" role="alert">{t('common.failed')}</p> : <Loading />}</Page>;
  const nowMs = Date.parse(d.generated_utc);
  // no service yet (or a site that does not work with them): what this page has always shown, after one line that says so
  if (!d.services.length) return <Page title={title}>
    <p className="band-info" data-testid="svc-none">{t('sb.none')}{me.role === 'admin' ? <> <a href={href(['admin', 'service_groups'])}>{t('sb.none_admin')}</a></> : null}</p>
    <Fresh at={d.generated_utc}><SummaryVerdict /><Board uid="t1-summary" /></Fresh></Page>;
  const loose = d.loose; const wrong = KINDS.filter(k => loose[k]).map(k => t('sb.kind', { state: words.word(k), n: loose[k] })).join(' · ');
  return <Page title={title}><Fresh at={d.generated_utc}>
    <p className="muted sb-head" data-testid="sb-head">{t('sb.head', { at: moment(d.generated_utc) })} · <Mmp p={d.platform} /></p>
    <div className="sb-top"><CountLine list={d.services} />
      <p className="sb-links"><a href={href(['alerts'], { unacked: 1 })} data-testid="sb-unacked">{t('sb.unacked', { n: d.open_unacked })}</a>{me.role === 'viewer' ? null : <a href={href(['alerts'], { mine: 1 })}>{t('sb.mine')}</a>}</p></div>
    <ul className="svc-list" aria-label={t('sb.list')} data-testid="svc-list">{d.services.map(g => <li key={g.id} className={`svc e-${kindOf(g)}`} data-id={g.id} data-kind={kindOf(g)}>
      <div className="svc-state"><StateBadge state={g.state} grayKind={g.gray_kind} /></div>
      <h2 className="svc-name"><a href={toService(g.id)}>{g.name}</a></h2>
      <Why j={g} nowMs={nowMs} />
      <div className="svc-side">{g.lead && g.lead.alert ? <AlertLink a={g.lead.alert} /> : null}{g.alerts_unacked > (g.lead && g.lead.alert && !g.lead.alert.acked ? 1 : 0) ? <span className="muted nw">{t('sb.more_alerts', { n: g.alerts_unacked })}</span> : null}</div>
    </li>)}</ul>
    <p className="sb-foot">{loose.total ? <a href={href(['signals'], { svc: 'none' })} data-testid="sb-loose">{t('sb.loose', { n: loose.total })}{`: ${wrong || t('sb.loose_ok')}`}</a> : null}<a href={href(['board', 't1-summary'])}>{t('board.by_kind')}</a></p>
  </Fresh></Page>;
}

// --- one service, one system
function Section({ title, id, children }) { return <section className="widget" data-testid={id}><h2>{title}</h2>{children}</section>; }
const Contact = ({ label, who: c }) => <p data-testid="contact">{label} · {c ? <b>{c}</b> : <span className="muted">{t('sv.contact_none')}</span>}</p>;

function DoNow({ a, alert }) {
  if (!a) return null;
  return <section className="widget do-now" data-testid="do-now"><h2>{t('sv.do')}</h2>
    {a.who ? <p className="do-who"><b>{a.who}</b>{a.contact ? <> · <b>{a.contact}</b></> : a.missing ? <span className="muted"> · {t('sv.contact_none')}</span> : null}</p> : null}
    {a.say.map((s, i) => <p key={i}>{s}</p>)}
    {alert ? <p><a href={toAlert(alert.id)}>{t('sv.alert_open', { id: alert.id })}</a></p> : null}</section>;
}
function SignalRows({ list, nowMs, bare, rules }) {
  return <ul className="svc-list sig-list">{list.map(f => { const kind = kindOf(f); const rule = rules && !f.off ? words.ruleOf(f) : null; return <li key={f.id} className={`svc e-${kind}`} data-id={f.id} data-kind={kind}>
    <div className="svc-state"><StateBadge state={f.state} grayKind={f.gray_kind} /></div>
    <div className="svc-name"><a href={toSignal(f.id)}>{words.nameOf(f, bare)}</a>{f.required ? null : <> <span className="chip-s" title={t('sv.optional_hint')}>{t('sv.optional')}</span></>}</div>
    <div className="why"><p className="seen">{kind === 'red' || kind === 'amber' || kind === 'unknown' ? <><span className="nw">{words.lasting(f, nowMs)}</span> · </> : null}{f.hold ? <>{words.heldBy(f)} · </> : null}{words.observed(f)}</p>{rule ? <p className="muted beside">{rule}</p> : null}</div>
    <div className="svc-side">{f.alert ? <AlertLink a={f.alert} /> : null}</div></li>; })}</ul>;
}
function sectionsOf({ all, nowMs, bare, rules }) {
  const on = all.filter(f => !f.off); const off = all.filter(f => f.off); const alerts = all.filter(f => f.alert).sort((a, b) => Date.parse(a.alert.opened_utc) - Date.parse(b.alert.opened_utc));
  return {
    signals: <Section key="signals" id="sv-signals" title={t('sv.signals')}>{on.length ? <SignalRows list={on} nowMs={nowMs} bare={bare} rules={rules} /> : <p>{t('sv.signals_none')}</p>}</Section>,
    alerts: <Section key="alerts" id="sv-alerts" title={t('sv.alerts')}>{alerts.length ? <ul className="plain">{alerts.map(f => <li key={f.id}><AlertLink a={f.alert} /> · {words.nameOf(f, bare)} · <span className="nw">{t('sv.opened', { at: until(f.alert.opened_utc) })}</span></li>)}</ul> : <p>{t('sv.alerts_none')}</p>}</Section>,
    off: off.length ? <Section key="off" id="sv-off" title={t('sv.off')}><ul className="plain">{off.map(f => <li key={f.id}><a href={toSignal(f.id)}>{words.nameOf(f, bare)}</a> · {words.why(f.reason_code)}{f.required ? null : <> <span className="chip-s">{t('sv.optional')}</span></>}</li>)}</ul></Section> : null,
  };
}
// the frame both share: the way back, how old it is
function Detail({ r, title, gone, children }) {
  const back = <p><a href={href(['summary'])}>{t('page.summary')}</a></p>;
  if (!r.data) return <Page title={title}>{back}{!r.error ? <Loading /> : <p className="err" role="alert">{r.error.status === 404 ? gone : t('common.failed')}</p>}</Page>;
  return <Page title={title}>{back}<Fresh at={r.data.generated_utc} error={r.error}>{children}</Fresh></Page>;
}
// a system that is switched off is judged by nothing — unless the service needs a signal on it: that is what is wrong then
const tells = x => x.enabled || (x.reason === 'switched_off' && !x.optional);
const titleOf = (key, name) => t(key, { name: name || '' }).trim();
const Head = ({ j, nowMs, bare, note, children }) => <section className={`widget sv-head e-${kindOf(j)}`} data-testid="sv-head" data-kind={kindOf(j)}><StateBadge state={j.state} grayKind={j.gray_kind} /><Why j={j} nowMs={nowMs} bare={bare} />{note}{children}</section>;

export function Service({ id }) {
  useSummary();   // (the display zone comes with it: the times are drawn again)
  const r = useApi(`/api/v1/services/${id}`, 5000, { gone: true }); const d = r.data;
  const title = titleOf('page.service', d && d.service.name); const gone = t('sv.gone_service', { id });
  if (!d) return <Detail r={r} title={title} gone={gone} />;
  const g = d.service; const nowMs = Date.parse(d.generated_utc); const parts = sectionsOf({ all: d.signals, nowMs });
  const system = g.lead ? d.systems.find(x => x.id === g.lead.target_id) : null;
  return <Detail r={r} title={title} gone={gone}>
    {g.enabled ? null : <p className="band-info" data-testid="is-off">{t('sv.service_off')}</p>}
    <Head j={g} nowMs={nowMs}><Contact label={t('sv.owner_service')} who={g.contact} /></Head>
    {g.enabled ? <DoNow a={words.action(g, { system, service: g })} alert={g.lead && g.lead.alert} /> : null}
    <Section id="sv-systems" title={t('sv.systems')}>{d.systems.length ? <ul className="svc-list">{d.systems.map(x => { const says = tells(x); return <li key={x.id} className={says ? `svc e-${kindOf(x)}` : 'svc'} data-id={x.id} data-kind={says ? kindOf(x) : 'off'}>
      <div className="svc-state">{x.enabled ? <StateBadge state={x.state} grayKind={x.gray_kind} /> : <span className="muted">{t('sv.is_off')}</span>}</div>
      <div className="svc-name">{x.role ? <span className="muted">{t(`o.${x.role}`)} </span> : null}<a href={toSystem(x.id)}>{x.name}</a>{x.optional && x.counts.judged ? <> <span className="chip-s" title={t('sv.optional_hint')}>{t('sv.optional')}</span></> : null}</div>
      {says ? <Why j={x} nowMs={nowMs} bare /> : <div className="why" />}
      <div className="svc-side">{x.linked ? null : <span className="muted">{t('sv.not_linked')}</span>}{x.others.length ? <span className="muted">{t('sv.shared')}{x.others.map((o, i) => <span key={o.id}>{i ? ', ' : null}<a href={toService(o.id)}>{o.name}</a></span>)}</span> : null}</div></li>; })}</ul> : <p>{t('sv.systems_none')}</p>}</Section>
    {parts.signals}{parts.alerts}{parts.off}
  </Detail>;
}

export function System({ id }) {
  useSummary();
  const r = useApi(`/api/v1/systems/${id}`, 5000, { gone: true }); const d = r.data;
  const title = titleOf('page.system', d && d.system.name); const gone = t('sv.gone_system', { id });
  if (!d) return <Detail r={r} title={title} gone={gone} />;
  const x = d.system; const nowMs = Date.parse(d.generated_utc); const parts = sectionsOf({ all: d.signals, nowMs, bare: true, rules: true });
  // whose signal it is, when it counts for one service only
  const service = x.lead && x.lead.services.length === 1 ? d.services.find(g => g.id === x.lead.services[0].id) : null;
  const owner = d.signals.some(isPlatform) ? null : <Contact label={t('sv.owner_system')} who={x.contact} />;
  return <Detail r={r} title={title} gone={gone}>
    {x.enabled ? null : <p className="band-info" data-testid="is-off">{t('sv.system_off')}</p>}
    {x.enabled ? <Head j={x} nowMs={nowMs} bare note={<p className="muted">{t('sv.whole')}</p>}>{owner}</Head> : <section className="widget sv-head" data-testid="sv-head" data-kind="off">{owner}</section>}
    {x.enabled ? <DoNow a={words.action(x, { system: x, service })} alert={x.lead && x.lead.alert} /> : null}
    {parts.signals}
    <Section id="sv-services" title={t('sv.services')}>{d.services.length ? <ul className="plain">{d.services.map(g => <li key={g.id} data-kind={kindOf(g)}><StateBadge state={g.state} grayKind={g.gray_kind} /> <a href={toService(g.id)}>{g.name}</a>{g.role ? <span className="muted"> · {t(`o.${g.role}`)}</span> : null}{g.contact ? <span className="muted"> · {t('sv.contact', { who: g.contact })}</span> : null}</li>)}</ul> : <p>{t('sv.services_none')}</p>}</Section>
    <Section id="sv-sources" title={t('sv.sources')}>{d.sources.length ? <ul className="plain">{d.sources.map(s => <li key={s.id}><b>{s.name}</b> · {hasKey(`o.${s.type}`) ? t(`o.${s.type}`) : s.type} · {s.enabled ? t('sv.every', { n: s.interval_s }) : t('sv.is_off')}
      {' · '}<span className="nw">{t('sv.last_sample')} {s.last_sample_utc ? until(s.last_sample_utc) : t('common.none')}</span> · <span className="nw">{t('sv.last_ok')} {s.last_ok_utc ? until(s.last_ok_utc) : t('common.none')}</span>{s.reason_code ? <> · <Reason code={s.reason_code} /></> : null}</li>)}</ul> : <p>{t('sv.sources_none')}</p>}</Section>
    {parts.alerts}{parts.off}
  </Detail>;
}
