'use strict';
// I1: configuration bundles. A bundle is JSON that names what to monitor by natural keys (no database ids): service
// groups, targets, sources, signals with their policy, boards. It is written here (or anywhere) with placeholders, and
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
const { secretKey } = require('./redact');
const { DMV } = require('./presets');

const VERSION = 1;
const KINDS = ['service_groups', 'targets', 'sources', 'signals', 'boards'];
const TOP = new Set(['mmp_bundle', 'name', 'site_local', 'requires_schema', ...KINDS]);
const FIELDS = {
  service_groups: ['name', 'enabled'],
  targets: ['name', 'kind', 'enabled'],
  sources: ['name', 'source_type', 'interval_s', 'timeout_ms', 'max_rows', 'max_bytes', 'enabled', 'config_json', 'failure_overrides_json'],
  signals: ['name', 'category', 'target', 'source', 'metric', 'service_group', 'stale_after_s', 'unit', 'enabled', 'policy'],
  boards: ['uid', 'kind', 'title', 'definition', 'enabled'],
};
const POLICY_FIELDS = ['direction', 'amber_on', 'red_on', 'inclusive', 'enter_n', 'exit_n', 'target_fail_state', 'gray_escalate_s'];
// where a placeholder may stand (the whole value, nowhere else): names and addresses — never a query, a request body,
// a variable name or a key
const PLACE = {
  service_groups: /^name$/, targets: /^name$/,
  sources: /^(name|config_json\.(server|port|database|url))$/,
  signals: /^(name|target|source|service_group)$/,
  boards: /^title$/,
};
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
    else if (secretKey(k)) errors.push(err(`(values).${k}`, 'value_looks_like_secret', 'a values file holds names and addresses; secrets are variables on the machine (MMP_SRC_…)'));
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
      } else if (v.includes('${')) errors.push(err(at, 'placeholder_inside_text', 'a placeholder is the whole value'));
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(kind, `${at}[${i}]`, `${rel}[${i}]`, x, y => { v[i] = y; })); return; }
    if (isObj(v)) for (const k of Object.keys(v)) {
      if (k.includes('${')) { errors.push(err(`${at}.${k.slice(0, 40)}`, 'placeholder_in_key')); continue; }
      walk(kind, at ? `${at}.${k}` : k, rel ? `${rel}.${k}` : k, v[k], y => { v[k] = y; });
    }
  };
  const resolved = { name: bundle.name || null };
  for (const kind of KINDS) {
    const list = bundle[kind] == null ? [] : bundle[kind];
    if (!Array.isArray(list)) { errors.push(err(kind, 'not_a_list')); resolved[kind] = []; continue; }
    if (list.length > 2000) errors.push(err(kind, 'too_many', 'at most 2000'));
    resolved[kind] = [];
    list.slice(0, 2000).forEach((raw, i) => {
      const at = `${kind}[${i}]`;
      if (!isObj(raw)) { errors.push(err(at, 'not_an_object')); return; }
      const e = JSON.parse(JSON.stringify(raw));
      for (const k of Object.keys(e)) if (!FIELDS[kind].includes(k)) errors.push(err(`${at}.${k.slice(0, 40)}`, 'unknown_field'));
      if (kind === 'signals' && e.policy != null) { if (!isObj(e.policy)) errors.push(err(`${at}.policy`, 'not_an_object')); else for (const k of Object.keys(e.policy)) if (!POLICY_FIELDS.includes(k)) errors.push(err(`${at}.policy.${k.slice(0, 40)}`, 'unknown_field')); }
      for (const k of Object.keys(e)) walk(kind, `${at}.${k}`, k, e[k], y => { e[k] = y; });
      // a named SQL preset stands for its query and its columns (presets.js): written out before the checks
      if (kind === 'sources' && isObj(e.config_json) && 'preset' in e.config_json) {
        const p = DMV[e.config_json.preset];
        if (!p || e.source_type !== 'sql_scan') errors.push(err(`${at}.config_json.preset`, 'unknown_preset', Object.keys(DMV).join(', ')));
        else if ('query' in e.config_json || 'values' in e.config_json) errors.push(err(`${at}.config_json.preset`, 'preset_with_query'));
        else { const { preset, ...rest } = e.config_json; e.config_json = { ...rest, query: p.query, values: p.values }; }
      }
      resolved[kind].push(e);
    });
  }
  for (const k of Object.keys(values)) if (!used.has(k) && !errors.some(e => e.path === `(values).${k}`) && /^[A-Z][A-Z0-9_]{0,63}$/.test(k)) errors.push(err(`(values).${k}`, 'value_not_used'));
  return { ok: !errors.length, errors, resolved, digest: sha(canon(resolved)) };
}

// a validator's message may quote what it was given: any value of the values file in it is written as its name again
function scrub(text, values) {
  let t = String(text);
  for (const [k, v] of Object.entries(values || {}).sort((a, b) => String(b[1]).length - String(a[1]).length)) { const s = String(v); if (s.length >= 3) t = t.split(s).join('${' + k + '}'); }
  return t.slice(0, 300);
}

const same = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'object' || typeof b === 'object') return canon(a) === canon(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return !!a === !!b;
  return String(a) === String(b);   // 7 and "7" are the same port
};

// The import, inside the caller's transaction (admin lock held, actor checked, storage lock taken).
//   ctx: { ENTITIES, txReq, fromRow, actor, Invalid, values }   mode: 'create_only' | 'update'
// Returns { plan: [{ kind, key, action, fields?, errors? }], errors: n, impact }. Nothing is committed here.
// action: create | same | update | skip_differs (create_only: the row exists and differs — left as it is) | error
async function run(ctx, resolved, { mode = 'create_only' } = {}) {
  const { ENTITIES, txReq, fromRow, actor, Invalid, values = {} } = ctx;
  const plan = [];
  const q = (text, bind = r => r) => bind(txReq()).query(text).then(r => r.recordset);
  const byName = async (table, name) => (typeof name === 'string' && name.length <= 128 ? (await q(`SELECT * FROM ${table} WHERE name = @n`, r => r.input('n', sql.NVarChar(128), name)))[0] || null : null);
  const versions = new Map((await q('SELECT id, config_version, enabled FROM signal')).map(r => [r.id, r]));
  const cats = new Map((await q('SELECT id, code FROM signal_category')).map(r => [r.code, r.id]));
  const seen = new Set();
  const once = (kind, key, entry) => { const k = `${kind}\u0000${String(key).toLowerCase()}`; if (seen.has(k)) { entry.action = 'error'; entry.errors = [{ code: 'duplicate_in_bundle' }]; return false; } seen.add(k); return true; };
  // one entity through the forms' write: what the bundle names is compared with the row; what it does not name stays
  const put = async (entry, specName, before, body, named) => {
    const spec = ENTITIES[specName];
    try {
      if (before) {
        const cur = fromRow(spec, before);
        const diff = named.filter(f => !same(body[f], cur[f]));
        entry.before_updated = before.updated_utc ? new Date(before.updated_utc).toISOString() : null;
        if (!diff.length) { entry.action = entry.action || 'same'; return { id: before[spec.keyName], row: before }; }
        entry.fields = [...(entry.fields || []), ...diff.map(f => (specName === 'policies' ? `policy.${f}` : f))];
        if (mode !== 'update') { entry.action = 'skip_differs'; return { id: before[spec.keyName], row: before }; }
        const w = await spec.writeRow(txReq, { before, body, actor });
        entry.action = 'update';
        return { id: w.id, row: w.after };
      }
      const w = await spec.writeRow(txReq, { before: null, body, actor });
      if (entry.action !== 'update' && entry.action !== 'skip_differs') entry.action = 'create';
      return { id: w.id, row: w.after };
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      entry.action = 'error';
      entry.errors = [...(entry.errors || []), ...e.errors.map(m => ({ code: 'invalid', detail: scrub(specName === 'policies' ? `policy: ${m}` : m, values) }))];
      return null;
    }
  };
  const ref = (entry, field, row) => { if (!row) { entry.action = 'error'; entry.errors = [...(entry.errors || []), { code: 'unresolved_reference', detail: field }]; } return row; };
  const pick = (e, fields) => Object.fromEntries(fields.filter(f => f in e).map(f => [f, e[f]]));

  for (const e of resolved.service_groups) {
    const entry = { kind: 'service_groups', key: String(e.name) }; plan.push(entry);
    if (!once('service_groups', e.name, entry)) continue;
    await put(entry, 'service_groups', await byName('service_group', e.name), pick(e, ['name', 'enabled']), Object.keys(e).filter(f => f !== 'name'));
  }
  for (const e of resolved.targets) {
    const entry = { kind: 'targets', key: String(e.name) }; plan.push(entry);
    if (!once('targets', e.name, entry)) continue;
    if (String(e.name).toLowerCase() === 'platform') { entry.action = 'error'; entry.errors = [{ code: 'reserved', detail: 'the platform target is the engine\'s own' }]; continue; }
    await put(entry, 'targets', await byName('target', e.name), pick(e, ['name', 'kind', 'enabled']), Object.keys(e).filter(f => f !== 'name'));
  }
  for (const e of resolved.sources) {
    const entry = { kind: 'sources', key: String(e.name) }; plan.push(entry);
    if (!once('sources', e.name, entry)) continue;
    await put(entry, 'sources', await byName('source', e.name), pick(e, FIELDS.sources), Object.keys(e).filter(f => f !== 'name'));
  }
  for (const e of resolved.signals) {
    const entry = { kind: 'signals', key: `${e.target}/${e.category}/${e.metric}` }; plan.push(entry);
    if (!once('signals', entry.key, entry)) continue;
    if (e.category === 'platform') { entry.action = 'error'; entry.errors = [{ code: 'reserved', detail: 'platform signals are the engine\'s own' }]; continue; }
    const cat = cats.get(e.category);
    if (cat == null) { entry.action = 'error'; entry.errors = [{ code: 'unresolved_reference', detail: 'category' }]; }
    const target = ref(entry, 'target', await byName('target', e.target));
    const source = e.source == null ? null : ref(entry, 'source', await byName('source', e.source));
    const group = e.service_group == null ? null : ref(entry, 'service_group', await byName('service_group', e.service_group));
    if (entry.action === 'error') continue;
    const body = { ...pick(e, ['name', 'metric', 'stale_after_s', 'unit', 'enabled']), category_id: cat, target_id: target.id };
    const named = Object.keys(e).filter(f => ['name', 'stale_after_s', 'unit', 'enabled'].includes(f));
    if ('source' in e) { body.source_id = source ? source.id : null; named.push('source_id'); }
    if ('service_group' in e) { body.service_group_id = group ? group.id : null; named.push('service_group_id'); }
    const before = typeof e.metric === 'string' ? (await q('SELECT * FROM signal WHERE category_id = @c AND target_id = @t AND metric = @m', r => r.input('c', sql.Int, cat).input('t', sql.Int, target.id).input('m', sql.NVarChar(64), e.metric.slice(0, 64))))[0] || null : null;
    const sig = await put(entry, 'signals', before, body, named);
    if (!sig || e.policy == null) continue;
    const pol = (await q('SELECT * FROM rag_policy WHERE signal_id = @s', r => r.input('s', sql.Int, sig.id)))[0] || null;
    const first = entry.action;
    const done = await put(entry, 'policies', pol, { ...e.policy, signal_id: sig.id }, Object.keys(e.policy));
    // the signal's own outcome stays when the policy's was the lesser one (a new signal with its policy is a create)
    if (done && first === 'create') entry.action = 'create';
    else if (done && first === 'update' && entry.action === 'same') entry.action = 'update';
  }
  // boards before the rotations that show them
  for (const e of [...resolved.boards.filter(b => b.kind !== 'rotation'), ...resolved.boards.filter(b => b.kind === 'rotation')]) {
    const entry = { kind: 'boards', key: String(e.uid) }; plan.push(entry);
    if (!once('boards', e.uid, entry)) continue;
    const before = typeof e.uid === 'string' && e.uid.length <= 64 ? (await q('SELECT * FROM board WHERE uid = @u', r => r.input('u', sql.NVarChar(64), e.uid)))[0] || null : null;
    const body = { ...pick(e, ['uid', 'kind', 'title', 'enabled']), ...('definition' in e ? { definition_json: e.definition } : {}) };
    await put(entry, 'boards', before, body, Object.keys(body).filter(f => f !== 'uid'));
  }
  // what the change does to a running site: signals whose meaning changed start again as unknown and their open alerts close
  const after = await q('SELECT id, config_version, enabled FROM signal');
  const reset = after.filter(r => versions.has(r.id) && versions.get(r.id).config_version !== r.config_version).map(r => r.id);
  const off = after.filter(r => versions.has(r.id) && versions.get(r.id).enabled && !r.enabled).map(r => r.id);
  const touched = [...new Set([...reset, ...off])];
  const alerts = touched.length ? (await q(`SELECT COUNT(*) AS n FROM alert WHERE status <> 'resolved' AND signal_id IN (${touched.join(',')})`))[0].n : 0;
  const count = a => plan.filter(p => p.action === a).length;
  return { plan, errors: count('error'), counts: { create: count('create'), update: count('update'), same: count('same'), skip_differs: count('skip_differs'), error: count('error') },
    impact: { resets_signals: reset.length, switches_off_signals: off.length, closes_alerts: alerts } };
}

// the plan's fingerprint: what was asked (resolved bundle, mode), what the database held (which database, the rows the
// plan read and when they were last changed) and what would be done. An apply is made only against the same fingerprint.
const fingerprint = (digest, mode, identity, plan) => sha(canon({ digest, mode, identity, plan: plan.map(p => [p.kind, p.key, p.action, p.fields || null, p.before_updated || null]) }));

// Everything configured, as a bundle. It names the site (targets, addresses, queries): it is a site-local file.
async function exportAll({ txReq, fromRow, ENTITIES, presetUids = new Set() }) {
  const q = text => txReq().query(text).then(r => r.recordset);
  const J = v => { if (v == null) return null; try { return JSON.parse(v); } catch { return null; } };
  const groups = await q('SELECT * FROM service_group ORDER BY name');
  const targets = (await q('SELECT * FROM target ORDER BY name')).filter(t => t.name !== 'platform');
  const sources = await q('SELECT * FROM source ORDER BY name');
  const cats = new Map((await q('SELECT id, code FROM signal_category')).map(r => [r.id, r.code]));
  const pols = new Map((await q('SELECT * FROM rag_policy')).map(r => [r.signal_id, r]));
  const gName = new Map(groups.map(g => [g.id, g.name])); const tName = new Map(targets.map(t => [t.id, t.name])); const sName = new Map(sources.map(s => [s.id, s.name]));
  const signals = (await q('SELECT * FROM signal ORDER BY id')).filter(s => cats.get(s.category_id) !== 'platform' && tName.has(s.target_id));
  const boards = (await q('SELECT * FROM board ORDER BY kind, uid')).filter(b => !(b.origin === 'preset' && presetUids.has(String(b.uid).toLowerCase())));
  void fromRow; void ENTITIES;
  return {
    mmp_bundle: VERSION,
    site_local: 'This file names this site (targets, addresses, queries). Keep it at the site: never commit it, send it or paste it anywhere outside.',
    service_groups: groups.map(g => ({ name: g.name, enabled: !!g.enabled })),
    targets: targets.map(t => ({ name: t.name, kind: t.kind, enabled: !!t.enabled })),
    sources: sources.map(s => ({ name: s.name, source_type: s.source_type, interval_s: s.interval_s, timeout_ms: s.timeout_ms, max_rows: s.max_rows, max_bytes: s.max_bytes, enabled: !!s.enabled, config_json: J(s.config_json) || {},
      ...(s.failure_overrides_json ? { failure_overrides_json: J(s.failure_overrides_json) } : {}) })),
    signals: signals.map(s => {
      const p = pols.get(s.id);
      return { name: s.name, category: cats.get(s.category_id), target: tName.get(s.target_id), source: s.source_id == null ? null : sName.get(s.source_id), metric: s.metric,
        ...(s.service_group_id != null ? { service_group: gName.get(s.service_group_id) } : {}), stale_after_s: s.stale_after_s, ...(s.unit != null ? { unit: s.unit } : {}), enabled: !!s.enabled,
        ...(p ? { policy: { direction: p.direction, amber_on: p.amber_on, red_on: p.red_on, inclusive: !!p.inclusive, enter_n: p.enter_n, exit_n: p.exit_n, target_fail_state: p.target_fail_state, gray_escalate_s: p.gray_escalate_s } } : {}) };
    }),
    boards: boards.map(b => ({ uid: b.uid, kind: b.kind, title: b.title, definition: J(b.definition_json) || {}, enabled: !!b.enabled })),
  };
}

module.exports = { VERSION, KINDS, prepare, run, fingerprint, exportAll, scrub, canon };
