'use strict';
// I1: configuration bundles. A bundle is JSON that names what to monitor by natural keys (no database ids): service
// groups, targets, which target belongs to which service, sources, signals with their policy, boards. It is written here (or anywhere) with placeholders, and
// a values file that exists only at the site fills them in. An import goes through the same row write as the admin
// forms (api.js, writeRow): one transaction, the same checks, the same audit.
//
//   prepare(bundle, values, { schemaVersion })  -> { ok, errors, resolved, digest }      (pure: shape, placeholders)
//   run(ctx, resolved, { mode })                -> { plan, errors, impact }               (inside the caller's transaction)
//   exportAll(ctx)                              -> a bundle of what is configured (site-local: it names the site)
//
// What a bundle never holds: accounts, sessions, secrets (credentials are variable NAMES, MMP_SRC_…), history, alerts,
// maintenance windows, settings; and never the platform's own target and signals.
const crypto = require('node:crypto');
const { sql } = require('./db');
const { DMV } = require('./presets');
const { instanceKey, instanceError } = require('./services');
const { withoutBody } = require('./collectors/http');

const VERSION = 1;
const KINDS = ['service_groups', 'targets', 'service_targets', 'sources', 'signals', 'boards'];
const TOP = new Set(['mmp_bundle', 'name', 'site_local', 'requires_schema', ...KINDS]);
const FIELDS = {
  service_groups: ['name', 'contact', 'enabled'],
  targets: ['name', 'kind', 'contact', 'enabled'],
  service_targets: ['service_group', 'target', 'role', 'enabled'],
  sources: ['name', 'source_type', 'interval_s', 'timeout_ms', 'max_rows', 'max_bytes', 'enabled', 'config_json', 'failure_overrides_json'],
  signals: ['name', 'category', 'target', 'source', 'metric', 'instance', 'service_group', 'required', 'stale_after_s', 'unit', 'enabled', 'policy'],
  boards: ['uid', 'kind', 'title', 'definition', 'enabled'],
};
const POLICY_FIELDS = ['direction', 'amber_on', 'red_on', 'inclusive', 'enter_n', 'exit_n', 'target_fail_state', 'gray_escalate_s'];
// where a placeholder may stand (the whole value, nowhere else): names and addresses — never a query, a request body,
// a variable name or a key
const PLACE = {
  service_groups: /^(name|contact)$/, targets: /^(name|contact)$/, service_targets: /^(service_group|target)$/,
  sources: /^(name|config_json\.(server|port|database|url))$/,
  signals: /^(name|target|source|service_group|instance)$/,   // (an instance can be the name of the site's own job)
  boards: /^title$/,
};
const TYPE = { name: 'string', kind: 'string', contact: 'string', enabled: 'boolean', source_type: 'string', interval_s: 'int', timeout_ms: 'int', max_rows: 'int', max_bytes: 'int', config_json: 'object', failure_overrides_json: 'object',
  category: 'string', target: 'string', source: 'string', metric: 'string', instance: 'string', service_group: 'string', role: 'string', required: 'boolean', stale_after_s: 'int', unit: 'string', uid: 'string', title: 'string', definition: 'object',
  direction: 'string', amber_on: 'number', red_on: 'number', inclusive: 'boolean', enter_n: 'int', exit_n: 'int', target_fail_state: 'string', gray_escalate_s: 'int' };
const NULLABLE = new Set(['source', 'service_group', 'contact', 'unit', 'amber_on', 'red_on', 'failure_overrides_json']);
// a values-file name that says "secret" anywhere between its underscores (a values file holds names and addresses)
const SECRET_NAME = /(^|_)(PASS(WORD|WD|PHRASE)?S?|PWD|PW|SECRETS?|TOKENS?|CRED(ENTIAL)?S?|AUTH(ORIZATION)?|COOKIES?|(API|PRIVATE|SECRET|ACCESS|SIGNING|MASTER|CLIENT)_?KEYS?)(_|$)/;
const PH = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$/;
const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const err = (path, code, detail) => ({ path, code, ...(detail ? { detail } : {}) });

// Shape and placeholders. Errors carry a path into the bundle and a code — never a value from the values file.
function prepare(bundle, values, { schemaVersion = null } = {}) {
  const errors = [];
  if (!isObj(bundle)) return { ok: false, errors: [err('', 'bundle_not_an_object')] };
  if (bundle.mmp_bundle !== VERSION) errors.push(err('mmp_bundle', 'bundle_version', `this build reads version ${VERSION}`));
  for (const k of Object.keys(bundle)) if (!TOP.has(k)) errors.push(err(k, 'unknown_key'));
  if (bundle.name != null && (typeof bundle.name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(bundle.name))) errors.push(err('name', 'bundle_name', 'letters, digits, . _ - (at most 64)'));
  if (bundle.requires_schema != null && (!Number.isInteger(bundle.requires_schema) || (schemaVersion != null && bundle.requires_schema > schemaVersion))) errors.push(err('requires_schema', 'bundle_needs_newer_release'));
  values = values == null ? {} : values;
  if (!isObj(values)) { errors.push(err('(values)', 'values_not_an_object')); values = {}; }
  for (const [k, v] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) errors.push(err(`(values).${k.slice(0, 64)}`, 'value_name', 'capital letters, digits and _'));
    else if (SECRET_NAME.test(k)) errors.push(err(`(values).${k}`, 'value_looks_like_secret', 'a values file holds names and addresses; secrets are variables on the machine (MMP_SRC_…)'));
    else if (!['string', 'number', 'boolean'].includes(typeof v) || (typeof v === 'string' && (!v.length || v.length > 400)) || (typeof v === 'number' && !Number.isFinite(v))) errors.push(err(`(values).${k}`, 'value_type', 'text (1..400), a number or true / false'));
  }
  const used = new Set();
  // every string in an entity: a whole-value placeholder where one may stand, or plain text without "${"
  const walk = (kind, at, rel, v, set) => {
    if (typeof v === 'string') {
      const m = PH.exec(v);
      if (m) {
        if (!PLACE[kind].test(rel)) { errors.push(err(at, 'placeholder_not_allowed_here')); return; }
        if (!(m[1] in values)) { errors.push(err(at, 'placeholder_without_value', m[1])); return; }
        used.add(m[1]); set(values[m[1]]);
      } else if (v.includes('${') && PLACE[kind].test(rel)) errors.push(err(at, 'placeholder_inside_text', 'a placeholder is the whole value'));
      // (elsewhere — a query, a request body — "${" is ordinary text)
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(kind, `${at}[${i}]`, `${rel}[${i}]`, x, y => { v[i] = y; })); return; }
    if (isObj(v)) for (const k of Object.keys(v)) {
      if (k.includes('${')) { errors.push(err(`${at}.${k.slice(0, 40)}`, 'placeholder_in_key')); continue; }
      walk(kind, at ? `${at}.${k}` : k, rel ? `${rel}.${k}` : k, v[k], y => { v[k] = y; });
    }
  };
  const resolved = { name: bundle.name || null };
  const labels = Object.fromEntries(KINDS.map(k => [k, []]));
  for (const kind of KINDS) {
    const list = bundle[kind] == null ? [] : bundle[kind];
    if (!Array.isArray(list)) { errors.push(err(kind, 'not_a_list')); resolved[kind] = []; continue; }
    if (list.length > 2000) errors.push(err(kind, 'too_many', 'at most 2000'));
    resolved[kind] = [];
    list.slice(0, 2000).forEach((raw, i) => {
      const at = `${kind}[${i}]`;
      if (!isObj(raw)) { errors.push(err(at, 'not_an_object')); resolved[kind].push(null); labels[kind].push('?'); return; }
      const e = JSON.parse(JSON.stringify(raw));
      for (const k of Object.keys(e)) if (!FIELDS[kind].includes(k)) errors.push(err(`${at}.${k.slice(0, 40)}`, 'unknown_field'));
      if (kind === 'signals' && e.policy != null) { if (!isObj(e.policy)) errors.push(err(`${at}.policy`, 'not_an_object')); else for (const k of Object.keys(e.policy)) if (!POLICY_FIELDS.includes(k)) errors.push(err(`${at}.policy.${k.slice(0, 40)}`, 'unknown_field')); }
      // the entity's name for the plan, as the bundle writes it (a placeholder stays a placeholder: the plan may be
      // shown and kept where the values may not)
      labels[kind].push(kind === 'signals' ? `${raw.target}/${raw.category}/${raw.metric}${raw.instance ? `/${raw.instance}` : ''}` : kind === 'service_targets' ? `${raw.service_group}/${raw.target}` : String(raw[kind === 'boards' ? 'uid' : 'name']));
      for (const k of Object.keys(e)) walk(kind, `${at}.${k}`, k, e[k], y => { e[k] = y; });
      // types, after the values are in: the comparison with what is stored is strict, so a wrong type is said here
      for (const [k, v] of [...Object.entries(e), ...(isObj(e.policy) ? Object.entries(e.policy).map(([pk, pv]) => [`policy.${pk}`, pv]) : [])]) {
        const f = k.replace(/^policy\./, ''); const want = TYPE[f];
        if (!want || k === 'policy') continue;
        if (v === null ? !NULLABLE.has(f) : want === 'int' ? !Number.isInteger(v) : want === 'object' ? !isObj(v) : typeof v !== want) errors.push(err(`${at}.${k}`, 'wrong_type', v === null ? 'null is not a value here' : want));
      }
      // a named SQL preset stands for its query and its columns (presets.js): written out before the checks
      if (kind === 'sources' && isObj(e.config_json) && 'preset' in e.config_json) {
        const p = DMV[e.config_json.preset];
        if (!p || e.source_type !== 'sql_scan') errors.push(err(`${at}.config_json.preset`, 'unknown_preset', Object.keys(DMV).join(', ')));
        else if (['query', 'values', 'instance_column'].some(k => k in e.config_json)) errors.push(err(`${at}.config_json.preset`, 'preset_with_query'));
        else { const { preset, ...rest } = e.config_json; e.config_json = { ...rest, query: p.query, values: p.values, ...(p.instance_column ? { instance_column: p.instance_column } : {}) }; }
      }
      resolved[kind].push(e);
    });
  }
  for (const k of Object.keys(values)) if (!used.has(k) && !errors.some(e => e.path === `(values).${k}`) && /^[A-Z][A-Z0-9_]{0,63}$/.test(k)) errors.push(err(`(values).${k}`, 'value_not_used'));
  return { ok: !errors.length, errors, resolved, labels, digest: sha(canon(resolved)) };
}

// a validator's message may quote what it was given: any value of the values file in it is written as its name again
function scrub(text, values) {
  let t = String(text);
  for (const [k, v] of Object.entries(values || {}).sort((a, b) => String(b[1]).length - String(a[1]).length)) { const s = String(v); if (s.length >= 3) t = t.split(s).join('${' + k + '}'); }
  return t.slice(0, 300);
}

// strict: types were checked in prepare, and what the database gives back has its column's type
const same = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'object' || typeof b === 'object') return canon(a) === canon(b);
  return a === b;
};

// The import, inside the caller's transaction (admin lock held, actor checked, storage lock taken).
//   ctx: { ENTITIES, txReq, fromRow, actor, Invalid, values, labels }   mode: 'create_only' | 'update'
// Returns { plan, errors, counts, impact }. Nothing is committed here.
// A plan entry: { kind, path, key (as the bundle writes it), action, fields?, notes?, errors? } and, kept out of the answer,
// base: what the entry read (rows and their change times) — part of the fingerprint.
// action: create | same | update | skip_differs (create_only: the row exists and differs — left as it is) | error
async function run(ctx, resolved, { mode = 'create_only' } = {}) {
  const { ENTITIES, txReq, fromRow, actor, Invalid, values = {}, labels = {} } = ctx;
  const plan = [];
  const q = (text, bind = r => r) => bind(txReq()).query(text).then(r => r.recordset);
  const byName = async (table, name) => (typeof name === 'string' && name.length <= 128 ? (await q(`SELECT * FROM ${table} WHERE name = @n`, r => r.input('n', sql.NVarChar(128), name)))[0] || null : null);
  // the platform's own target, as the database compares names (api.js reservedErrors asks the same)
  const ownName = async name => (await q("SELECT CASE WHEN @n = N'platform' THEN 1 ELSE 0 END AS own", r => r.input('n', sql.NVarChar(sql.MAX), String(name))))[0].own === 1;
  // a signal counts as it is in effect: its own switch, its target's and its source's
  const live = () => q(`SELECT s.id, s.config_version, CAST(CASE WHEN s.enabled = 1 AND t.enabled = 1 AND (s.source_id IS NULL OR src.enabled = 1) THEN 1 ELSE 0 END AS bit) AS live
    FROM signal s JOIN target t ON t.id = s.target_id LEFT JOIN source src ON src.id = s.source_id`);
  const versions = new Map((await live()).map(r => [r.id, r]));
  const cats = new Map((await q('SELECT id, code FROM signal_category')).map(r => [r.code, r.id]));
  const stamp = (table, row, k = 'id') => `${table}:${row[k]}:${row.updated_utc ? new Date(row.updated_utc).toISOString() : row.version ?? ''}`;
  const fail = (entry, code, detail) => { entry.action = 'error'; entry.errors = [...(entry.errors || []), { code, ...(detail ? { detail } : {}) }]; };
  // two entries of a bundle for one row — as the database compares names (case, trailing blanks), not as text
  const seen = new Set(); const fresh = new Set(); const origin = new Map();
  const once = (entry, table, row, text) => { const k = row ? `${table}#${row.id ?? row.uid}` : `${table}=${text}`; if (seen.has(k)) { fail(entry, 'duplicate_in_bundle'); return false; } seen.add(k); return true; };
  const start = (kind, i) => { const entry = { kind, path: `${kind}[${i}]`, key: (labels[kind] || [])[i] ?? '?', base: [] }; plan.push(entry); return entry; };
  // one entity through the forms' write. Only fields the bundle names are compared, and only those that differ are
  // written: what the bundle does not say, and the row's identity, stay as they are.
  const put = async (entry, specName, before, body, named, { table }) => {
    const spec = ENTITIES[specName];
    // what the write lets pass but says (a signal that finds no value in its source: Gray here as it is where it came from)
    const notes = []; const noted = () => { if (notes.length) entry.notes = notes.map(m => scrub(m, values)); };
    try {
      if (before) {
        entry.base.push(stamp(table, before, spec.keyName)); origin.set(`${table}#${before[spec.keyName]}`, stamp(table, before, spec.keyName));
        const cur = fromRow(spec, before);
        if (table === 'source' && cur.source_type === 'http_check') cur.config_json = withoutBody(cur.config_json);   // (as the bundle has it: not a difference)
        const diff = named.filter(f => !same(body[f], cur[f]));
        if (!diff.length) { entry.action = 'same'; return before; }
        entry.fields = diff;
        if (mode !== 'update') { entry.action = 'skip_differs'; return before; }
        const w = await spec.writeRow(txReq, { before, body: Object.fromEntries(diff.map(f => [f, body[f]])), actor, notes });
        entry.action = 'update'; noted();
        return w.after;
      }
      const w = await spec.writeRow(txReq, { before: null, body, actor, notes });
      entry.action = 'create'; noted();
      seen.add(`${table}#${table === 'board' ? String(w.after.uid).toLowerCase() : w.after.id}`);
      fresh.add(`${table}#${w.after.id}`);
      return w.after;
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      for (const m of e.errors) fail(entry, e.code || 'invalid', scrub(m, values));
      return null;
    }
  };
  const pick = (e, fields) => Object.fromEntries(fields.filter(f => f in e).map(f => [f, f === 'contact' && e[f] === '' ? null : e[f]]));   // (an empty contact is none: stored so, compared so)
  const others = (e, key) => Object.keys(e).filter(f => f !== key);

  // the row a name of the bundle stands for; what it was when it was read is part of the entry's base
  const refer = async (entry, e, field, table) => {
    const row = await byName(table, e[field]);
    // (a row this import has just made has no state of its own to hold on to: its id and time differ on every run)
    if (!row) fail(entry, 'unresolved_reference', field); else if (!fresh.has(`${table}#${row.id}`)) entry.base.push(origin.get(`${table}#${row.id}`) || stamp(table, row));   // (as it was before this import wrote it)
    return row;
  };

  for (const [i, e] of resolved.service_groups.entries()) {
    const entry = start('service_groups', i); const before = await byName('service_group', e.name);
    if (!once(entry, 'service_group', before, e.name)) continue;
    await put(entry, 'service_groups', before, pick(e, FIELDS.service_groups), others(e, 'name'), { table: 'service_group' });
  }
  for (const [i, e] of resolved.targets.entries()) {
    const entry = start('targets', i); const before = await byName('target', e.name);
    if (!once(entry, 'target', before, e.name)) continue;
    if (await ownName(e.name)) { fail(entry, 'reserved', 'the platform target is the engine\'s own'); continue; }
    await put(entry, 'targets', before, pick(e, FIELDS.targets), others(e, 'name'), { table: 'target' });
  }
  for (const [i, e] of resolved.service_targets.entries()) {
    const entry = start('service_targets', i);
    if (e.target != null && await ownName(e.target)) { fail(entry, 'reserved', 'the platform target is the engine\'s own'); continue; }
    const group = await refer(entry, e, 'service_group', 'service_group'); const target = await refer(entry, e, 'target', 'target');
    if (entry.action === 'error') continue;
    const before = (await q('SELECT * FROM service_target WHERE service_group_id = @g AND target_id = @t', r => r.input('g', sql.Int, group.id).input('t', sql.Int, target.id)))[0] || null;
    if (!once(entry, 'service_target', before, `${group.id}/${target.id}`)) continue;
    const named = Object.keys(e).filter(f => ['role', 'enabled'].includes(f));
    await put(entry, 'service_targets', before, { ...pick(e, named), ...(before ? {} : { service_group_id: group.id, target_id: target.id }) }, named, { table: 'service_target' });
  }
  for (const [i, e] of resolved.sources.entries()) {
    const entry = start('sources', i); const before = await byName('source', e.name);
    if (!once(entry, 'source', before, e.name)) continue;
    const body = pick(e, FIELDS.sources);
    if ((e.source_type ?? (before && before.source_type)) === 'http_check' && 'config_json' in body) body.config_json = withoutBody(body.config_json);
    await put(entry, 'sources', before, body, others(e, 'name'), { table: 'source' });
  }
  for (const [i, e] of resolved.signals.entries()) {
    const entry = start('signals', i);
    if (e.category === 'platform') { fail(entry, 'reserved', 'platform signals are the engine\'s own'); continue; }
    // (before anything is looked up: a signal that sits there already is not the bundle's to repeat either)
    if (e.target != null && await ownName(e.target)) { fail(entry, 'reserved', 'the platform target is the engine\'s own'); continue; }
    if (!/^[A-Za-z0-9_.]{1,64}$/.test(e.metric || '')) { fail(entry, 'invalid', 'metric must be letters, digits, _ or .'); continue; }
    // (a bundle written before there were instances means the metric's one value; normalized as the form does, or the same
    // name written on a Mac would be looked up as another one)
    const instance = (e.instance ?? '').normalize('NFC');
    { const no = instanceError(instance); if (no) { fail(entry, 'invalid', no); continue; } }
    const cat = cats.get(e.category);
    if (cat == null) fail(entry, 'unresolved_reference', 'category');
    const refs = {};
    for (const [field, table] of [['target', 'target'], ['source', 'source'], ['service_group', 'service_group']]) {
      if (e[field] == null) { if (field === 'target') fail(entry, 'unresolved_reference', field); continue; }
      refs[field] = await refer(entry, e, field, table);
    }
    if (entry.action === 'error') continue;
    const before = (await q('SELECT * FROM signal WHERE category_id = @c AND target_id = @t AND metric = @m AND instance = @i', r => r.input('c', sql.Int, cat).input('t', sql.Int, refs.target.id).input('m', sql.NVarChar(64), e.metric).input('i', sql.NVarChar(64), instance)))[0] || null;
    if (!once(entry, 'signal', before, `${refs.target.id}/${cat}/${e.metric}/${instanceKey(instance)}`)) continue;
    // (an existing signal keeps its identity as stored — target, category, metric, instance — whatever the letter case here)
    const body = { ...pick(e, ['name', 'stale_after_s', 'unit', 'enabled', 'required']), ...(before ? {} : { metric: e.metric, instance, category_id: cat, target_id: refs.target.id }) };
    const named = Object.keys(e).filter(f => ['name', 'stale_after_s', 'unit', 'enabled', 'required'].includes(f));
    if ('source' in e) { body.source_id = refs.source ? refs.source.id : null; named.push('source_id'); }
    if ('service_group' in e) { body.service_group_id = refs.service_group ? refs.service_group.id : null; named.push('service_group_id'); }
    const sig = await put(entry, 'signals', before, body, named, { table: 'signal' });
    if (e.policy == null) continue;
    // the policy is its own line of the plan: a signal left alone can still get or change its policy
    const pe = { kind: 'policies', path: `signals[${i}].policy`, key: entry.key, base: [] }; plan.push(pe);
    if (!sig) { fail(pe, 'unresolved_reference', 'signal'); continue; }
    const pol = (await q('SELECT * FROM rag_policy WHERE signal_id = @s', r => r.input('s', sql.Int, sig.id)))[0] || null;
    await put(pe, 'policies', pol, { ...e.policy, signal_id: sig.id }, Object.keys(e.policy), { table: 'rag_policy' });
  }
  // boards before the rotations that show them (a rotation is one by what the bundle says, or by what it is already)
  const boards = [];
  for (const [i, e] of resolved.boards.entries()) {
    const before = typeof e.uid === 'string' && e.uid.length <= 64 ? (await q('SELECT * FROM board WHERE uid = @u', r => r.input('u', sql.NVarChar(64), e.uid)))[0] || null : null;
    boards.push({ i, e, before, rotation: (e.kind ?? (before && before.kind)) === 'rotation' });
  }
  for (const { i, e, before } of [...boards.filter(b => !b.rotation), ...boards.filter(b => b.rotation)]) {
    const entry = start('boards', i);
    if (!once(entry, 'board', before && { id: String(before.uid).toLowerCase() }, String(e.uid).toLowerCase())) continue;
    const body = { ...pick(e, ['uid', 'kind', 'title', 'enabled']), ...('definition' in e ? { definition_json: e.definition } : {}) };
    await put(entry, 'boards', before, body, Object.keys(body).filter(f => f !== 'uid'), { table: 'board' });
  }
  plan.sort((a, b) => KINDS.indexOf(a.kind === 'policies' ? 'signals' : a.kind) - KINDS.indexOf(b.kind === 'policies' ? 'signals' : b.kind));
  // what the change does to a running site: signals whose meaning changed start again as unknown, signals no longer in
  // effect stop, and the open alerts of both close
  const after = await live();
  const reset = after.filter(r => versions.has(r.id) && versions.get(r.id).config_version !== r.config_version).map(r => r.id);
  const off = after.filter(r => versions.has(r.id) && versions.get(r.id).live && !r.live).map(r => r.id);
  const touched = [...new Set([...reset, ...off])];
  const alerts = touched.length ? (await q(`SELECT COUNT(*) AS n FROM alert WHERE status <> 'resolved' AND signal_id IN (${touched.join(',')})`))[0].n : 0;
  const count = a => plan.filter(p => p.action === a).length;
  return { plan, errors: count('error'), counts: { create: count('create'), update: count('update'), same: count('same'), skip_differs: count('skip_differs'), error: count('error') },
    impact: { resets_signals: reset.length, switches_off_signals: off.length, closes_alerts: alerts } };
}

// the plan's fingerprint: what was asked (resolved bundle, mode), what the database held (which database, the rows the
// plan read — its own and the ones it refers to — and when they were last changed), what would be done and what that
// does to the running site. An apply is made only against the same fingerprint.
const fingerprint = (digest, mode, identity, out) => sha(canon({ digest, mode, identity, impact: out.impact, plan: out.plan.map(p => [p.kind, p.path, p.action, p.fields || null, p.base || null]) }));

// Everything configured, as a bundle. It names the site (targets, addresses, queries): it is a site-local file.
async function exportAll({ txReq, fromRow, ENTITIES, presetUids = new Set() }) {
  const q = text => txReq().query(text).then(r => r.recordset);
  const J = v => { if (v == null) return null; try { return JSON.parse(v); } catch { return null; } };
  const groups = await q('SELECT * FROM service_group ORDER BY name');
  const targets = await q("SELECT * FROM target WHERE name <> N'platform' ORDER BY name");
  const links = await q('SELECT * FROM service_target ORDER BY service_group_id, target_id');
  const sources = await q('SELECT * FROM source ORDER BY name');
  const cats = new Map((await q('SELECT id, code FROM signal_category')).map(r => [r.id, r.code]));
  const pols = new Map((await q('SELECT * FROM rag_policy')).map(r => [r.signal_id, r]));
  const gName = new Map(groups.map(g => [g.id, g.name])); const tName = new Map(targets.map(t => [t.id, t.name])); const sName = new Map(sources.map(s => [s.id, s.name]));
  const signals = (await q('SELECT * FROM signal ORDER BY id')).filter(s => cats.get(s.category_id) !== 'platform' && tName.has(s.target_id));
  const boards = (await q('SELECT * FROM board ORDER BY kind, uid')).filter(b => !(b.origin === 'preset' && b.enabled && presetUids.has(String(b.uid).toLowerCase())));
  void fromRow; void ENTITIES;
  const need = v => { if (v === undefined) throw Object.assign(new Error('a reference could not be resolved'), { code: 'export_inconsistent' }); return v; };
  // (an export that uses nothing of a later schema can still be read by an earlier release)
  const later = links.length > 0 || [...groups, ...targets].some(x => x.contact != null) || signals.some(s => s.instance !== '' || !s.required)
    || sources.some(s => (J(s.config_json) || {}).instance_column != null);
  return {
    mmp_bundle: VERSION, ...(later ? { requires_schema: 4 } : {}),
    site_local: 'This file names this site (targets, addresses, queries). Keep it at the site: never commit it, send it or paste it anywhere outside.',
    service_groups: groups.map(g => ({ name: g.name, ...(g.contact != null ? { contact: g.contact } : {}), enabled: !!g.enabled })),
    targets: targets.map(t => ({ name: t.name, kind: t.kind, ...(t.contact != null ? { contact: t.contact } : {}), enabled: !!t.enabled })),
    ...(links.length ? { service_targets: links.filter(l => tName.has(l.target_id)).map(l => ({ service_group: need(gName.get(l.service_group_id)), target: tName.get(l.target_id), role: l.role, enabled: !!l.enabled })) } : {}),
    sources: sources.map(s => ({ name: s.name, source_type: s.source_type, interval_s: s.interval_s, timeout_ms: s.timeout_ms, max_rows: s.max_rows, max_bytes: s.max_bytes, enabled: !!s.enabled, config_json: (s.source_type === 'http_check' ? withoutBody(J(s.config_json)) : J(s.config_json)) || {},
      ...(s.failure_overrides_json ? { failure_overrides_json: J(s.failure_overrides_json) } : {}) })),
    signals: signals.map(s => {
      const p = pols.get(s.id);
      return { name: s.name, category: cats.get(s.category_id), target: tName.get(s.target_id), source: s.source_id == null ? null : need(sName.get(s.source_id)), metric: s.metric, ...(s.instance !== '' ? { instance: s.instance } : {}),
        ...(s.service_group_id != null ? { service_group: need(gName.get(s.service_group_id)) } : {}), stale_after_s: s.stale_after_s, ...(s.unit != null ? { unit: s.unit } : {}), enabled: !!s.enabled, ...(s.required ? {} : { required: false }),
        ...(p ? { policy: { direction: p.direction, amber_on: p.amber_on, red_on: p.red_on, inclusive: !!p.inclusive, enter_n: p.enter_n, exit_n: p.exit_n, target_fail_state: p.target_fail_state, gray_escalate_s: p.gray_escalate_s } } : {}) };
    }),
    boards: boards.map(b => ({ uid: b.uid, kind: b.kind, title: b.title, definition: J(b.definition_json) || {}, enabled: !!b.enabled })),
  };
}

module.exports = { VERSION, KINDS, prepare, run, fingerprint, exportAll, scrub, canon };
