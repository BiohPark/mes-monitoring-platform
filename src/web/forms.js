// What the administration forms show (U3a): per entity the table columns, the fields of the form and what a new draft
// starts with. A field's key is a path into the row ("config_json.url"); the form writes only the paths its controls
// were used on — everything else of the row, known to this file or not, is sent back as it was read.
//   kind: text | textarea | int | float | bool | select | ref | datetime | weekdays | pairs | conditions | auth | password
//         | widgets | rotation (the rows of a board: boardform.jsx)
//   swaps: another choice gives `field` another shape (`blank`); what it held is kept until the draft is replaced
//   check (of a form): what it can say itself before the server is asked, [{ path, key, n }]
//   empty: what an emptied control writes — 'null', 'omit' (the key is removed) or '' (default: omit inside a JSON
//          column, null otherwise)
//   label / hint: keys of strings.js
// Weekdays are a bit mask, Monday first: Mon 1, Tue 2, Wed 4, Thu 8, Fri 16, Sat 32, Sun 64 (maintenance.js).
import { displayTz } from './lib';
import { blankDefinition, problems } from './boards.mjs';

export const WEEKDAY_BITS = [1, 2, 4, 8, 16, 32, 64];
export const HTTP_HEADERS = ['accept', 'accept-language', 'cache-control', 'user-agent', 'x-request-id'];
export const OPS = ['==', '!=', '<', '<=', '>', '>=', 'contains'];

// never part of a draft: the row's identity, its concurrency tokens and what the server computes
export const MANAGED = ['has_preset', 'id', 'updated_utc', 'created_utc', 'version', 'config_version', 'created_by', 'updated_by', 'secret_env_names', 'origin', 'expected_updated_utc', 'expected_version', 'pw_hash', 'password'];

const http = d => d.source_type === 'http_check';
const sqls = d => d.source_type === 'sql_scan';
const auth = (d, type) => http(d) && !!d.config_json && !!d.config_json.auth && d.config_json.auth.type === type;
const opt = (v, label) => ({ v, label });
// what a new source starts with: a page is asked often enough that three failures in a row are seen within two minutes; a
// query costs the database more
const INTERVAL = { http_check: 30, sql_scan: 60 };

export const FORMS = {
  targets: {
    name: 'name', copy: true, blank: { name: '', kind: 'system', contact: null, enabled: true },
    cols: [{ key: 'name', label: 'f.name' }, { key: 'kind', label: 'f.target.kind' }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }, { key: '@signals', label: 'f.used_by' }],
    fields: [{ key: 'name', kind: 'text', label: 'f.name', required: true, max: 128, empty: '' }, { key: 'kind', kind: 'text', label: 'f.target.kind', hint: 'h.target.kind', max: 32, empty: '' },
      { key: 'contact', kind: 'text', label: 'f.contact', hint: 'h.contact', max: 128 }, { key: 'enabled', kind: 'bool', label: 'f.enabled' }],
  },
  sources: {
    name: 'name', copy: true, test: true,
    // a source saved under an earlier release may carry a body next to a method that sends none: the form has no field for
    // it and nothing is saved with it, so it is not taken up (with POST it stays: as it is, such a source can be switched off)
    tidy: d => (http(d) && ['GET', 'HEAD', '', null, undefined].includes(getAt(d, 'config_json.method')) && getAt(d, 'config_json.body') !== undefined ? setAt(d, 'config_json.body', undefined) : d),
    blank: { source_type: 'http_check', name: '', enabled: true, interval_s: INTERVAL.http_check, timeout_ms: 5000, max_rows: 100, max_bytes: 1048576, config_json: { url: '' } },
    cols: [{ key: 'name', label: 'f.name' }, { key: 'source_type', label: 'f.source.type', opt: true }, { key: 'interval_s', label: 'f.source.interval', fmt: 'secs' }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }, { key: '@signals', label: 'f.used_by' }],
    fields: [
      { key: 'name', kind: 'text', label: 'f.name', required: true, max: 128, empty: '' },
      { key: 'source_type', kind: 'select', label: 'f.source.type', options: [opt('http_check', 'o.http_check'), opt('sql_scan', 'o.sql_scan')], onlyNew: true,
        resets: (v, was) => ({ config_json: v === 'http_check' ? { url: '' } : {}, ...(was.interval_s === INTERVAL[was.source_type] ? { interval_s: INTERVAL[v] || 60 } : {}) }) },   // another way of collecting: the settings of the old one mean nothing to it (an interval somebody chose stays)
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
      { key: 'interval_s', kind: 'int', label: 'f.source.interval', hint: 'h.source.interval', required: true, min: 1, max: 86400 },
      { key: 'timeout_ms', kind: 'int', label: 'f.source.timeout', hint: 'h.source.timeout', required: true, min: 100, max: 120000 },
      { key: 'config_json.url', kind: 'text', label: 'f.http.url', hint: 'h.http.url', required: true, showIf: http, empty: '' },
      { key: 'config_json.method', kind: 'select', label: 'f.http.method', hint: 'h.http.method', none: 'o.method_default', options: [opt('GET', 'o.GET'), opt('HEAD', 'o.HEAD')], showIf: http,
        resets: () => ({ 'config_json.body': undefined }) },
      { key: 'config_json.auth', kind: 'auth', label: 'f.http.auth', hint: 'h.env', showIf: http },
      { key: 'config_json.auth.user_env', kind: 'text', label: 'f.env.user', showIf: d => auth(d, 'basic') },
      { key: 'config_json.auth.password_env', kind: 'text', label: 'f.env.password', showIf: d => auth(d, 'basic') },
      { key: 'config_json.auth.token_env', kind: 'text', label: 'f.env.token', showIf: d => auth(d, 'bearer') },
      { key: 'config_json.conditions', kind: 'conditions', label: 'f.http.conditions', hint: 'h.http.conditions', showIf: http },
      { key: 'config_json.values', kind: 'pairs', label: 'f.http.values', hint: 'h.http.values', k: 'f.pair.metric', v: 'f.pair.path', showIf: http },
      { key: 'config_json.headers', kind: 'pairs', label: 'f.http.headers', hint: 'h.http.headers', k: 'f.pair.header', v: 'f.pair.value', keys: HTTP_HEADERS, showIf: http },
      { key: 'config_json.server', kind: 'text', label: 'f.sql.server', required: true, showIf: sqls, empty: '' },
      { key: 'config_json.port', kind: 'int', label: 'f.sql.port', hint: 'h.sql.port', min: 1, max: 65535, showIf: sqls },
      { key: 'config_json.database', kind: 'text', label: 'f.sql.database', required: true, showIf: sqls, empty: '' },
      { key: 'config_json.user_env', kind: 'text', label: 'f.env.user', hint: 'h.env', required: true, showIf: sqls, empty: '' },
      { key: 'config_json.password_env', kind: 'text', label: 'f.env.password', required: true, showIf: sqls, empty: '' },
      { key: 'config_json.trust_cert', kind: 'bool', label: 'f.sql.trust_cert', hint: 'h.sql.trust_cert', showIf: sqls, empty: 'omit' },
      { key: 'config_json.query', kind: 'textarea', label: 'f.sql.query', hint: 'h.sql.query', required: true, showIf: sqls, empty: '' },
      { key: 'config_json.values', kind: 'pairs', label: 'f.sql.values', hint: 'h.sql.values', k: 'f.pair.metric', v: 'f.pair.column', showIf: sqls },
      { key: 'config_json.instance_column', kind: 'text', label: 'f.sql.instance_column', hint: 'h.sql.instance_column', showIf: sqls },
      { key: 'max_rows', kind: 'int', label: 'f.source.max_rows', required: true, min: 1, max: 100000, fold: true },
      { key: 'max_bytes', kind: 'int', label: 'f.source.max_bytes', required: true, min: 1024, max: 16777216, fold: true },
    ],
  },
  signals: {
    name: 'name', copy: true, system: true, blank: { name: '', category_id: null, target_id: null, source_id: null, metric: '', instance: '', unit: null, stale_after_s: 300, service_group_id: null, required: true, hold_reason: null, enabled: true },
    cols: [{ key: 'name', label: 'f.name' }, { key: 'target_id', label: 'f.signal.target', ref: 'targets' }, { key: 'metric', label: 'f.signal.metric' }, { key: 'instance', label: 'f.signal.instance' }, { key: 'source_id', label: 'f.signal.source', ref: 'sources' },
      { key: 'enabled', label: 'f.enabled', fmt: 'bool' }, { key: '@policy', label: 'f.signal.policy' }],
    fields: [
      { key: 'name', kind: 'text', label: 'f.name', required: true, max: 128, empty: '' },
      { key: 'category_id', kind: 'ref', label: 'f.signal.category', ref: 'categories', required: true },
      { key: 'target_id', kind: 'ref', label: 'f.signal.target', ref: 'targets', required: true },
      { key: 'source_id', kind: 'ref', label: 'f.signal.source', hint: 'h.signal.source', ref: 'sources', none: 'o.none' },
      { key: 'metric', kind: 'text', label: 'f.signal.metric', hint: 'h.signal.metric', required: true, max: 64, empty: '' },
      { key: 'instance', kind: 'text', label: 'f.signal.instance', hint: 'h.signal.instance', max: 64, empty: '' },
      { key: 'unit', kind: 'text', label: 'f.signal.unit', max: 16 },
      { key: 'stale_after_s', kind: 'int', label: 'f.signal.stale', hint: 'h.signal.stale', required: true, min: 0, max: 604800 },
      { key: 'service_group_id', kind: 'ref', label: 'f.signal.group', hint: 'h.signal.group', ref: 'service_groups', none: 'o.all_services' },
      { key: 'required', kind: 'bool', label: 'f.signal.required', hint: 'h.signal.required' },
      { key: 'hold_reason', kind: 'text', label: 'f.signal.hold', hint: 'h.signal.hold' },
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
    ],
  },
  policies: {
    name: 'signal_id', preview: true, system: true, blank: { signal_id: null, direction: 'high', amber_on: null, red_on: null, inclusive: true, enter_n: 3, exit_n: 2, target_fail_state: 'red', gray_escalate_s: 900 },
    cols: [{ key: 'signal_id', label: 'f.policy.signal', ref: 'signals' }, { key: 'direction', label: 'f.policy.direction', opt: true }, { key: 'amber_on', label: 'f.policy.amber' }, { key: 'red_on', label: 'f.policy.red' },
      { key: 'enter_n', label: 'f.policy.enter' }, { key: 'exit_n', label: 'f.policy.exit' }],
    fields: [
      { key: 'signal_id', kind: 'ref', label: 'f.policy.signal', ref: 'signals', required: true, onlyNew: true, free: 'policies' },
      { key: 'direction', kind: 'select', label: 'f.policy.direction', options: [opt('high', 'o.high'), opt('low', 'o.low')] },
      { key: 'amber_on', kind: 'float', label: 'f.policy.amber', hint: 'h.policy.none' },
      { key: 'red_on', kind: 'float', label: 'f.policy.red', hint: 'h.policy.none' },
      { key: 'inclusive', kind: 'bool', label: 'f.policy.inclusive' },
      { key: 'enter_n', kind: 'int', label: 'f.policy.enter', hint: 'h.policy.enter', required: true, min: 1, max: 100 },
      { key: 'exit_n', kind: 'int', label: 'f.policy.exit', hint: 'h.policy.exit', required: true, min: 1, max: 100 },
      { key: 'target_fail_state', kind: 'select', label: 'f.policy.target_fail', options: [opt('red', 'o.red'), opt('amber', 'o.amber')] },
      { key: 'gray_escalate_s', kind: 'int', label: 'f.policy.escalate', hint: 'h.policy.escalate', required: true, min: 0, max: 604800 },
    ],
  },
  service_groups: {
    name: 'name', copy: true, blank: { name: '', contact: null, enabled: true },
    cols: [{ key: 'name', label: 'f.name' }, { key: '@systems', label: 'f.group.systems' }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }],
    fields: [{ key: 'name', kind: 'text', label: 'f.name', required: true, max: 128, empty: '' }, { key: 'contact', kind: 'text', label: 'f.contact', hint: 'h.contact', max: 128 }, { key: 'enabled', kind: 'bool', label: 'f.enabled' }],
  },
  // which systems a service runs on. A row has no name of its own: it is called by its two ends (admin.jsx nameOf)
  service_targets: {
    name: 'id', blank: { service_group_id: null, target_id: null, role: 'other', enabled: true },
    cols: [{ key: 'service_group_id', label: 'f.st.service', ref: 'service_groups' }, { key: 'target_id', label: 'f.st.target', ref: 'targets' }, { key: 'role', label: 'f.st.role', opt: true }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }],
    fields: [
      { key: 'service_group_id', kind: 'ref', label: 'f.st.service', ref: 'service_groups', required: true },
      { key: 'target_id', kind: 'ref', label: 'f.st.target', hint: 'h.st.target', ref: 'targets', required: true },
      { key: 'role', kind: 'select', label: 'f.st.role', options: ['web', 'app', 'db', 'batch', 'link', 'other'].map(v => opt(v, `o.${v}`)) },
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
    ],
  },
  maintenance: {
    name: 'name', copy: true, blank: { name: '', reason: null, scope: 'all', scope_id: null, kind: 'once', start_utc: null, end_utc: null, weekdays: null, local_start: null, duration_min: null, tz: null, enabled: true },   // (tz: the server gives a new window the site's display zone)
    cols: [{ key: 'name', label: 'f.name' }, { key: '@scope', label: 'f.mw.scope' }, { key: '@period', label: 'f.mw.period' }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }],
    fields: [
      { key: 'name', kind: 'text', label: 'f.name', required: true, max: 128, empty: '' },
      { key: 'reason', kind: 'text', label: 'f.mw.reason', hint: 'h.mw.reason', required: true, max: 400 },
      { key: 'scope', kind: 'select', label: 'f.mw.scope', hint: 'h.mw.scope', options: [opt('all', 'o.all'), opt('service_group', 'o.service_group'), opt('target', 'o.target'), opt('signal', 'o.signal')], clears: ['scope_id'] },
      { key: 'scope_id', kind: 'ref', label: 'f.mw.scope_id', ref: d => SCOPE_LIST[d.scope], required: true, showIf: d => d.scope !== 'all' },
      { key: 'kind', kind: 'select', label: 'f.mw.kind', options: [opt('once', 'o.once'), opt('weekly', 'o.weekly')] },
      { key: 'start_utc', kind: 'datetime', label: 'f.mw.start', hint: 'h.mw.time', required: true, showIf: d => d.kind === 'once' },
      { key: 'end_utc', kind: 'datetime', label: 'f.mw.end', hint: 'h.mw.time', required: true, showIf: d => d.kind === 'once' },
      { key: 'weekdays', kind: 'weekdays', label: 'f.mw.weekdays', required: true, showIf: d => d.kind === 'weekly' },
      { key: 'local_start', kind: 'text', label: 'f.mw.local_start', hint: 'h.mw.local_start', required: true, showIf: d => d.kind === 'weekly' },
      { key: 'duration_min', kind: 'int', label: 'f.mw.duration', required: true, min: 1, max: 1440, showIf: d => d.kind === 'weekly' },
      // shown only for a stored window whose zone is not the site's (it keeps it); otherwise the zone is the site's and is not asked
      { key: 'tz', kind: 'text', label: 'f.mw.tz', hint: 'h.mw.tz', required: true, showIf: d => d.kind === 'weekly' && d.tz != null && d.tz !== displayTz(), empty: '' },   // (emptied while it is being retyped: still shown, and required)
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
    ],
  },
  channels: {
    name: 'name', copy: true, blank: { name: '', kind: 'log', config_json: {}, enabled: false },   // (the three intervals of a channel do nothing yet: not asked for; the row keeps what it has)
    cols: [{ key: 'name', label: 'f.name' }, { key: 'kind', label: 'f.channel.kind', opt: true }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }],
    fields: [
      { key: 'name', kind: 'text', label: 'f.name', required: true, max: 64, empty: '' },
      { key: 'kind', kind: 'select', label: 'f.channel.kind', options: [opt('log', 'o.log')], onlyNew: true },
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
      { key: 'config_json.file', kind: 'text', label: 'f.channel.file', hint: 'h.channel.file' },
      { key: 'config_json.max_bytes', kind: 'int', label: 'f.channel.max_bytes', hint: 'h.channel.max_bytes', min: 1048576, max: 1073741824 },
      { key: 'config_json.keep', kind: 'int', label: 'f.channel.keep', hint: 'h.channel.keep', min: 1, max: 50 },
    ],
  },
  users: {
    name: 'login', json: false, blank: { login: '', auth: 'local', role: 'viewer', disabled: false, wall_board_uid: null },
    cols: [{ key: 'login', label: 'f.user.login' }, { key: 'role', label: 'f.user.role', opt: true }, { key: 'auth', label: 'f.user.auth', opt: true }, { key: 'disabled', label: 'f.user.disabled', fmt: 'yes' }],
    fields: [
      { key: 'login', kind: 'text', label: 'f.user.login', required: true, max: 64, empty: '' },
      { key: 'auth', kind: 'select', label: 'f.user.auth', hint: 'h.user.auth', options: [opt('local', 'o.local'), opt('ldap', 'o.ldap')] },
      { key: 'role', kind: 'select', label: 'f.user.role', options: [opt('admin', 'role.admin'), opt('operator', 'role.operator'), opt('viewer', 'role.viewer'), opt('wall', 'role.wall')] },
      { key: 'wall_board_uid', kind: 'ref', label: 'f.user.wall_board', ref: 'boards', none: 'o.wall_default', showIf: d => d.role === 'wall' },
      { key: 'password', kind: 'password', label: 'f.user.password', hint: 'h.user.password', showIf: d => d.auth !== 'ldap' },
      { key: 'disabled', kind: 'bool', label: 'f.user.disabled' },
    ],
  },
  boards: { name: 'uid', key: 'uid', blank: { uid: '', kind: 'board', title: '', definition_json: { widgets: [] }, enabled: true },
    cols: [{ key: 'uid', label: 'f.board.uid' }, { key: 'title', label: 'f.board.title' }, { key: 'kind', label: 'f.board.kind', opt: true }, { key: 'enabled', label: 'f.enabled', fmt: 'bool' }],
    check: problems,
    fields: [
      { key: 'uid', kind: 'text', label: 'f.board.uid', hint: 'h.board.uid', required: true, max: 64, empty: '', onlyNew: true },
      { key: 'title', kind: 'text', label: 'f.board.title', required: true, max: 128, empty: '' },
      { key: 'enabled', kind: 'bool', label: 'f.enabled' },
      { key: 'kind', kind: 'select', label: 'f.board.kind', options: [opt('board', 'o.board'), opt('rotation', 'o.rotation')], swaps: { field: 'definition_json', blank: blankDefinition } },
      { key: 'definition_json.widgets', kind: 'widgets', label: 'f.board.widgets', hint: 'h.board.widgets', required: true, showIf: d => d.kind === 'board' },
      { key: 'definition_json.boards', kind: 'rotation', label: 'f.board.boards', hint: 'h.board.boards', required: true, showIf: d => d.kind === 'rotation' },
      { key: 'definition_json.interval_s', kind: 'int', label: 'f.board.interval', hint: 'h.board.interval', required: true, min: 5, max: 3600, showIf: d => d.kind === 'rotation' },
    ] },
};

// the lists a tab needs for its references, its "used by" column and the switch-off sentence
export const SCOPE_LIST = { service_group: 'service_groups', target: 'targets', signal: 'signals' };   // where the target of a maintenance window's scope is found
export const NEEDS = { targets: ['signals', 'sources'], sources: ['signals', 'targets'], signals: ['categories', 'targets', 'sources', 'service_groups', 'policies'], policies: ['signals', 'targets', 'categories'],
  maintenance: ['service_groups', 'targets', 'signals', 'sources', 'categories', 'service_targets'], users: ['boards'], service_groups: ['service_targets'], service_targets: ['service_groups', 'targets'], channels: [], boards: [] };
export const REF = { boards: { value: 'uid', label: 'title' }, categories: { value: 'id', label: 'name' } };

// --- paths
export const getAt = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
// a copy of `o` with `path` set (or, v === undefined, removed); objects on the way are copied, never changed in place,
// and their other keys keep their order
export function setAt(o, path, v) {
  const [k, ...rest] = path.split('.');
  const base = o != null && typeof o === 'object' && !Array.isArray(o) ? { ...o } : {};
  if (!rest.length) { if (v === undefined) delete base[k]; else base[k] = v; return base; }
  base[k] = setAt(base[k], rest.join('.'), v);
  return base;
}
export const emptyOf = f => (f.empty === 'omit' ? undefined : f.empty === '' ? '' : f.empty === 'null' ? null : f.key.includes('.') ? undefined : null);
export const stripManaged = row => Object.fromEntries(Object.entries(row || {}).filter(([k]) => !MANAGED.includes(k)));
// the engine's rule for "this signal is evaluated" (engine.js active())
export const activeSignal = (s, lists) => {
  const tg = (lists.targets || []).find(x => x.id === s.target_id); const src = s.source_id == null ? null : (lists.sources || []).find(x => x.id === s.source_id);
  return !!s.enabled && !!tg && !!tg.enabled && (s.source_id == null || (!!src && !!src.enabled));
};
// the platform's own rows: its target, the category of its signals, and its two signals (the server refuses to change
// them, api.js reservedErrors). Compared as they are written: every start spells our rows right (engine.js restoreOwnRows)
// and no save changes that, while on some databases `Platform`, and on all of them ` platform`, is a name like any other
const own = v => v === 'platform';
export const reservedRow = (list, x) => (list === 'targets' ? own(x.name) : list === 'categories' ? own(x.code) : false);
export const systemSignal = (s, lists) => ['self', 'capacity_pct'].includes(s.metric)
  && (lists.targets || []).some(x => x.id === s.target_id && own(x.name)) && (lists.categories || []).some(x => x.id === s.category_id && own(x.code));
