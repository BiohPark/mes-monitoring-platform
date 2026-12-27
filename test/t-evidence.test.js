'use strict';
// V1: what the screens of a service say (src/web/evidence.mjs) and when they say that what they show is old
// (src/web/stale.mjs). With the real words of strings.js: a sentence is what an operator reads out on the telephone, so
// the whole line is compared. The clock is a fixed one; nothing here needs a browser or a database.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { REASONS } = require('../src/server/reasons');
const { judge } = require('../src/server/services');
const { migrationFiles } = require('../src/server/db');

const web = f => path.join(__dirname, '..', 'src', 'web', f);
function strings() {
  const { code } = require('esbuild').transformSync(fs.readFileSync(web('strings.js'), 'utf8'), { format: 'cjs', loader: 'js' });
  const m = { exports: {} }; new Function('module', 'exports', code)(m, m.exports); return m.exports;
}
const { t, hasKey } = strings();
const T = '2026-01-05T02:03:04.000Z'; const NOW = Date.parse('2026-01-05T02:10:00.000Z');
const clock = d => new Date(d).toISOString().slice(11, 19); const hhmm = d => clock(d).slice(0, 5); const mins = s => `${Math.floor(s / 60)}분`;
const val = (v, unit) => `${v}${unit ? ` ${unit}` : ''}`;
let words; let lineOf; let kindOf; let staleOf;
test.before(async () => {
  const e = await import(web('evidence.mjs')); ({ lineOf, kindOf } = e); ({ staleOf } = await import(web('stale.mjs')));
  words = e.evidence({ t, hasKey, at: clock, until: hhmm, dur: mins, val });
});
const fact = (over = {}) => ({ id: 1, name: '디스크 사용률', target_id: 1, target: 'db1', category: 'infra', metric: 'volume_used_pct', instance: '', unit: '%', required: true, off: null, service_group_id: null, state: 'red', gray_kind: null, reason_code: null,
  since_utc: '2026-01-05T01:52:00.000Z', quality: 'ok', value: 95, last_value: 95, last_sample_utc: T, last_ok_utc: T, pending: null, rule: { direction: 'high', amber_on: 80, red_on: 90, inclusive: true }, hold: null, alert: null, ...over });
const gray = (reason_code, over) => fact({ state: 'gray', gray_kind: 'unknown', reason_code, ...over });
const say = (signals, over = {}) => lineOf(words.verdict(judge([].concat(signals), over)));
const SYSTEM = { name: 'db1', contact: '내선 200' }; const SERVICE = { name: '생산', contact: '내선 100' };
const act = (f, over = { system: SYSTEM, service: SERVICE }) => words.action(judge([f]), over);

test('A value and the limit it crossed: high and low, "from" and "beyond", with and without an instance', () => {
  assert.strictEqual(say(fact()), 'db1 · 디스크 사용률 02:03:04 값 95 % (위험 기준 90 % 이상)');
  assert.strictEqual(say(fact({ instance: 'C:', state: 'amber', last_value: 85 })), 'db1 · 디스크 사용률 (C:) 02:03:04 값 85 % (주의 기준 80 % 이상)');
  assert.strictEqual(say(fact({ name: '디스크 사용률 c:', instance: 'C:' })), 'db1 · 디스크 사용률 c: 02:03:04 값 95 % (위험 기준 90 % 이상)');
  const low = { direction: 'low', amber_on: 20, red_on: 10, inclusive: false };
  assert.strictEqual(say(fact({ last_value: 5, rule: low })), 'db1 · 디스크 사용률 02:03:04 값 5 % (위험 기준 10 % 미만)');
  assert.strictEqual(say(fact({ last_value: 5, rule: { ...low, inclusive: true } })), 'db1 · 디스크 사용률 02:03:04 값 5 % (위험 기준 10 % 이하)');
  assert.strictEqual(say(fact({ rule: { direction: 'high', amber_on: null, red_on: 90, inclusive: false } })), 'db1 · 디스크 사용률 02:03:04 값 95 % (위험 기준 90 % 초과)');
  assert.strictEqual(say(fact({ rule: null, unit: null })), 'db1 · 디스크 사용률 02:03:04 값 95');
  // while a state is counted up or down the value may meet the other limit: that one stands beside it, never the state's
  assert.strictEqual(say(fact({ state: 'amber', pending: { state: 'red', count: 1, need: 3 } })), 'db1 · 디스크 사용률 02:03:04 값 95 % (위험 기준 90 % 이상) · 위험 확인 중 1/3');
  assert.strictEqual(say(fact({ last_value: 85, pending: { state: 'amber', count: 1, need: 2 } })), 'db1 · 디스크 사용률 02:03:04 값 85 % (주의 기준 80 % 이상) · 주의 확인 중 1/2');
  assert.strictEqual(say(fact({ state: 'amber', last_value: 15, rule: low })), 'db1 · 디스크 사용률 02:03:04 값 15 % (주의 기준 20 % 미만)');
  assert.strictEqual(words.ruleOf(fact()), '주의 기준 80 % 이상 · 위험 기준 90 % 이상'); assert.strictEqual(words.ruleOf(fact({ rule: null })), null);
  assert.strictEqual(words.lasting(fact(), NOW), '위험 18분째'); assert.strictEqual(words.lasting(fact({ since_utc: null }), NOW), '위험');
  assert.strictEqual(words.nameOf(fact({ instance: 'C:' }), true), '디스크 사용률 (C:)');
});

test('What is judged and what was last seen are two things, each with its own time', () => {
  // still Red while the last collections failed: the failure is what was seen last, the value is of before
  assert.strictEqual(say(fact({ quality: 'collector_fail', reason_code: 'sql_login_fail', last_ok_utc: '2026-01-05T02:01:00.000Z', pending: { state: 'gray', count: 2, need: 3 } })),
    `db1 · 디스크 사용률 02:03:04 ${t('reason.sql_login_fail')} · 마지막 값 02:01:00 · 수집 실패 2/3`);
  // a value that is back within its limits, and not Green yet
  assert.strictEqual(say(fact({ last_value: 70, pending: { state: 'green', count: 1, need: 2 } })), 'db1 · 디스크 사용률 02:03:04 값 70 % (위험 기준 90 % 이상) · 정상 확인 중 1/2');
  // Green, and on its way to Red: the limit it is on its way to
  assert.strictEqual(say(fact({ state: 'green', pending: { state: 'red', count: 1, need: 3 } })), '정상 유지 · 이상 확인 중 1개: db1 · 디스크 사용률 02:03:04 값 95 % (위험 기준 90 % 이상) · 위험 확인 중 1/3');
  assert.strictEqual(say(gray('stale')), 'db1 · 디스크 사용률 새 값 없음, 마지막 값 02:03:04');
  assert.strictEqual(say(gray('no_data', { quality: null, last_value: null, last_sample_utc: null, last_ok_utc: null })), `db1 · 디스크 사용률 ${t('reason.no_data')}`);
  assert.strictEqual(say(gray(null, { quality: null, last_value: null, last_sample_utc: null, last_ok_utc: null })), `db1 · 디스크 사용률 ${t('reason.no_data')}`);
  // `quality` stays what the last collection said when the engine itself writes Gray: a switched-on signal has no value yet
  for (const code of ['key_changed', 'switched_on', 'not_collectable', 'source_unsupported']) assert.strictEqual(say(gray(code)), `db1 · 디스크 사용률 ${t(`reason.${code}`)}`);
  // on hold: what it is really at, beside the maintenance
  const hold = { kind: 'maintenance', reason: null, window: { id: 1, name: '정기 점검', end_utc: '2026-01-05T05:00:00.000Z' }, raw_state: 'red', raw_reason_code: null };
  const h = fact({ state: 'gray', gray_kind: 'hold', reason_code: 'maintenance', hold });
  assert.strictEqual(say([h, fact({ id: 2, state: 'green' })]), '점검 중 1개: db1 · 디스크 사용률 (정기 점검, 05:00까지) · 나머지 1개 정상');
  assert.strictEqual(words.observed(h), '02:03:04 값 95 % (위험 기준 90 % 이상)');
  assert.strictEqual(words.heldBy(fact({ hold: { ...hold, window: { id: 1, name: '계속', end_utc: null } } })), '계속');
  assert.strictEqual(words.heldBy(fact({ hold: { ...hold, window: null, reason: '이설 작업' } })), '이설 작업'); assert.strictEqual(words.heldBy(fact({ hold: { ...hold, window: null } })), t('reason.hold'));
  assert.strictEqual(words.observed(fact({ state: 'gray', gray_kind: 'hold', reason_code: 'maintenance', hold: { ...hold, raw_state: 'gray', raw_reason_code: 'stale' } })), '새 값 없음, 마지막 값 02:03:04');
});

test('The rest that is wrong is counted beside it: a Red never hides an unknown one', () => {
  const two = (over, n = 2) => Array.from({ length: n }, (_, i) => fact({ id: 10 + i, ...over }));
  const line = say([...two({}), ...two({ state: 'gray', gray_kind: 'unknown', reason_code: 'stale' }), ...two({ state: 'amber' }, 1), fact({ id: 30, off: 'signal' }), fact({ id: 31, required: false })], { systems: [{ id: 1, name: 'db1' }, { id: 2, name: 'was1' }] });
  assert.ok(line.endsWith('· 다른 위험 1 · 확인 불가 2 · 꺼진 필수 신호 1 · 지켜보지 않는 시스템 1 · 주의 1 · 선택 신호 위험 1'), line);
  assert.ok(say(two({ state: 'gray', gray_kind: 'unknown', reason_code: 'stale' }, 3)).endsWith('· 다른 확인 불가 2'));
  assert.strictEqual(say([fact({ state: 'green' })]), '필수 신호 1개 모두 정상');
  assert.strictEqual(say([fact({ state: 'green', required: false })], { optional: true }), '신호 1개 모두 정상');
  assert.strictEqual(say([fact({ state: 'green' }), fact({ id: 2, required: false, state: 'gray', gray_kind: 'unknown' })]), '필수 신호 1개 모두 정상 · 선택 신호 확인 불가 1');
  assert.ok(say([fact({ state: 'green' }), fact({ id: 2, required: false })]).startsWith('필수가 아닌 신호가 위험: db1 · 디스크 사용률 02:03:04 값 95 %'));
  assert.strictEqual(say([fact({ off: 'source', state: 'gray', gray_kind: 'unknown', reason_code: 'source_disabled' })]), `필수 신호가 꺼져 있음: db1 · 디스크 사용률 (${t('reason.source_disabled')})`);
  // …and on a system where nothing is required, that is not said to be
  assert.strictEqual(say([fact({ off: 'signal', required: false, state: 'gray', gray_kind: 'unknown', reason_code: 'signal_disabled' })], { optional: true }), `신호가 꺼져 있음: db1 · 디스크 사용률 (${t('reason.signal_disabled')})`);
  // …and it is said once: not also as a system nobody watches, nor as a signal somebody needs
  const idle = n => say(two({ off: 'signal', required: false, state: 'gray', gray_kind: 'unknown', reason_code: 'signal_disabled' }, n), { systems: [{ id: 1, name: 'db1' }], optional: true });
  assert.ok(idle(1).endsWith(`(${t('reason.signal_disabled')})`), idle(1)); assert.ok(idle(3).endsWith(') · 다른 꺼진 신호 2'), idle(3));
  assert.strictEqual(say([], { systems: [{ id: 2, name: 'was1' }] }), 'was1: 지켜보는 신호가 없음'); assert.strictEqual(say([]), '업무를 판정할 필수 신호가 없음');
});

test('Whom to tell: by who reported the failure, never by the code alone', () => {
  // the same code: the system refused (its people), or MMP could not (the people of MMP — and not "the system is down")
  const db = act(fact({ quality: 'target_fail', reason_code: 'sql_conn_fail' }));
  assert.deepStrictEqual([db.who, db.contact, db.missing, db.say], ['시스템 담당(db1)', '내선 200', false, [t('ev.do.no_answer')]]);
  const ours = act(gray('sql_conn_fail', { quality: 'collector_fail' }));
  assert.deepStrictEqual([ours.who, ours.contact], ['MMP 운영 담당', null]); assert.match(ours.say[0], /^MMP가 값을 가져오지 못하고 있습니다/); assert.strictEqual(ours.say[1], t('ev.do.not_known'));
  assert.deepStrictEqual(act(gray('http_auth', { quality: 'collector_fail' })).say[0], t('ev.do.our_account'));
  assert.deepStrictEqual(act(fact({ quality: 'target_fail', reason_code: 'http_auth' })).say, [t('ev.do.account')]);
  // a Red of before, not seen now: said as such, to people who can look — and to those who can make it seen again
  const kept = act(fact({ quality: 'collector_fail', reason_code: 'sql_conn_fail' }));
  assert.deepStrictEqual([kept.who, kept.say], ['시스템 담당(db1)', [t('ev.do.last_known', { state: '위험' }), t('ev.do.look'), t('ev.do.ops_too')]]);
  assert.deepStrictEqual(act(fact()).say, [t('ev.do.value')]); assert.deepStrictEqual(act(fact({ pending: { state: 'green', count: 1, need: 2 } })).say, [t('ev.do.recovering')]);
  assert.deepStrictEqual([act(gray('stale')).who, act(gray('stale')).say[1]], ['MMP 운영 담당', t('ev.do.not_known')]);
  // nobody to call while the first value is on its way
  for (const code of ['no_data', 'key_changed', 'switched_on']) assert.deepStrictEqual(act(gray(code)), { who: null, contact: null, say: [t('ev.do.first')] });
  assert.deepStrictEqual(act(gray('awaiting_samples')).say, [t('ev.do.counting')]);
  assert.deepStrictEqual([act(gray('awaiting_samples', { pending: { state: 'red', count: 2, need: 3 } })).who, act(gray('not_collectable')).who], ['시스템 담당(db1)', 'MMP 관리자']);
  // no source is connected and none ever was: that has to be done, not waited for
  for (const code of ['not_collectable', 'source_unsupported']) { const a = act(gray(code, { quality: null, last_value: null, last_sample_utc: null, last_ok_utc: null })); assert.deepStrictEqual([a.who, a.say], ['MMP 관리자', [t(`ev.do.${code}`)]]); }
  const inst = act(gray('instance_missing', { quality: 'collector_fail' })); assert.deepStrictEqual([inst.who, inst.say], ['시스템 담당(db1)', [t('ev.do.our_instance'), t('ev.do.not_known')]]);
  for (const f of [fact({ state: 'green' }), fact({ state: 'gray', gray_kind: 'hold', hold: { kind: 'manual', reason: null, window: null } })]) assert.strictEqual(act(f), null);
  for (const signals of [[], [fact({ off: 'signal' })]]) assert.strictEqual(words.action(judge(signals), {}).who, 'MMP 관리자');
  assert.strictEqual(words.action(judge([], { systems: [{ id: 2, name: 'was1' }] }), {}).say[0], t('ev.do.not_watched'));
  assert.strictEqual(words.action(judge([fact({ off: 'signal', required: false })], { optional: true }), {}).say[0], t('ev.do.switched_off_any'));
  // MMP's own signals are told by their kind too: a site may call a metric of its own `self`
  assert.deepStrictEqual(['platform', 'infra'].map(category => act(fact({ category, target: 'platform', metric: 'self', unit: null })).who), ['MMP 운영 담당', '시스템 담당(db1)']);
});

test('Whose telephone: the system\'s people; those of the service first for a signal it calls its own; who is there when one is missing', () => {
  const who = (f, over) => { const a = act(f, over); return [a.who, a.contact, a.missing]; };
  assert.deepStrictEqual(who(fact()), ['시스템 담당(db1)', '내선 200', false]);
  assert.deepStrictEqual(who(fact({ service_group_id: 7 })), ['업무 담당(생산)', '내선 100', false]);
  assert.deepStrictEqual(who(fact(), { system: { name: 'db1', contact: null }, service: SERVICE }), ['업무 담당(생산)', '내선 100', false]);
  assert.deepStrictEqual(who(fact({ service_group_id: 7 }), { system: SYSTEM, service: { name: '생산', contact: null } }), ['시스템 담당(db1)', '내선 200', false]);
  assert.deepStrictEqual(who(fact(), { system: { name: 'db1', contact: null }, service: null }), ['시스템 담당', null, true]);
  assert.deepStrictEqual(who(fact({ service_group_id: 7 }), {}), ['업무 담당', null, true]);
});

test('Every reason code there is, whatever the last collection said: a sentence without a hole, and the right side to tell', () => {
  const mapped = migrationFiles().flatMap(f => [...f.text.matchAll(/\('(?:[a-z_]+|\*)', '([a-z0-9_]+)', '(?:target|collector)', [01]\b/g)].map(m => m[1]));
  const codes = [...new Set([...REASONS, ...mapped])]; assert.ok(codes.length > 40 && codes.includes('http_5xx') && codes.includes('stale'), String(codes.length));
  const whole = s => assert.ok(typeof s === 'string' && s.trim() && !/\{\w+\}|undefined|null|NaN|^ev\.|reason\./.test(s), s);
  for (const code of codes) for (const quality of ['ok', 'target_fail', 'collector_fail']) for (const state of ['red', 'amber', 'gray']) for (const last_value of [95, null]) {
    const f = fact({ state, gray_kind: state === 'gray' ? 'unknown' : null, reason_code: code, quality, last_value, last_ok_utc: last_value == null ? null : T });
    whole(say(f)); const a = act(f); assert.ok(a, code); a.say.forEach(whole); assert.ok(a.say.length >= 1 && a.say.length <= 3);
    if (a.who) whole(a.who);
    if (quality === 'target_fail' && state !== 'gray') assert.strictEqual(a.who, '시스템 담당(db1)', `${code} ${state}`);
    // unknown because the collection failed: MMP's people, or its administrator — the system's only to ask after an item that is gone
    if (quality === 'collector_fail' && state === 'gray' && a.who === '시스템 담당(db1)') assert.strictEqual(code, 'instance_missing');
    if (quality === 'collector_fail' && state === 'gray' && a.who === 'MMP 운영 담당') assert.ok(a.say.includes(t('ev.do.not_known')), code);
  }
});

test('Whether the screen shows the present: no answer, a stopped collection, one that does not save (said only to the people who work with it)', () => {
  const d = (over = {}, hb = -5) => ({ generated_utc: T, platform: { last_heartbeat_utc: hb == null ? null : new Date(Date.parse(T) + hb * 1000).toISOString(), self_stale_s: 30, health: 'ok', last_full_save_utc: '2026-01-05T01:00:00.000Z', ...over } });
  const at0 = { receivedMs: 1000, receivedMono: 500 };
  assert.strictEqual(staleOf({ data: null, error: null }, 0), null);   // (the first answer is on its way)
  assert.deepStrictEqual(staleOf({ data: null, error: new Error('x') }, 0), { kind: 'unreachable', at: null });
  assert.strictEqual(staleOf({ data: d(), ...at0 }, 600), null); assert.strictEqual(staleOf({ data: d(), error: new Error('x'), ...at0 }, 15500), null);
  assert.deepStrictEqual(staleOf({ data: d(), ...at0 }, 15501), { kind: 'unreachable', at: 1000 });
  assert.deepStrictEqual(staleOf({ data: d({}, null), ...at0 }, 600), { kind: 'stopped', at: null });
  assert.deepStrictEqual(staleOf({ data: d({}, -31), ...at0 }, 500), { kind: 'stopped', at: Date.parse(T) - 31000 });
  // the age goes on growing while an answer stays on the screen
  assert.strictEqual(staleOf({ data: d({}, -25), ...at0 }, 5000), null); assert.strictEqual(staleOf({ data: d({}, -25), ...at0 }, 6000).kind, 'stopped');
  for (const health of ['degraded', 'stale']) {
    assert.deepStrictEqual(staleOf({ data: d({ health }), ...at0 }, 600, true), { kind: 'degraded', at: '2026-01-05T01:00:00.000Z' }); assert.strictEqual(staleOf({ data: d({ health }), ...at0 }, 600), null);
  }
  assert.strictEqual(staleOf({ data: d({ health: 'starting' }), ...at0 }, 600, true), null);
  assert.strictEqual(kindOf({ state: 'gray', gray_kind: null }), 'unknown');
});
