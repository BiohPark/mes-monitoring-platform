// What differs between the "before" and "after" of an audit row, for the screen (U3b). Pure (tested in Node).
// Fields the server keeps for itself (identity, counters, who and when) are not changes somebody made. A field that
// holds an object (a JSON column) is compared one level down: "config_json.url".
export const TABS = { target: 'targets', source: 'sources', signal: 'signals', rag_policy: 'policies', service_group: 'service_groups', service_target: 'service_targets', maintenance_window: 'maintenance', channel: 'channels', board: 'boards', app_user: 'users' };
export const ENTITY_OF = Object.fromEntries(Object.entries(TABS).map(([e, tab]) => [tab, e]));
const SKIP = new Set(['id', 'uid', 'version', 'config_version', 'updated_utc', 'updated_by', 'created_utc', 'created_by', 'origin', 'reverted_to']);
export const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// a row written with its JSON columns as text (an older build, a script): opened, so they compare as the others do
const opened = o => (isObj(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => { if (typeof v === 'string' && /_json$/.test(k)) { try { const x = JSON.parse(v); if (isObj(x)) return [k, x]; } catch { /* stays text */ } } return [k, v]; })) : {});
// -> [{ path, before, after }] in the order the fields appear (after's first)
export function diff(before, after) {
  const b = opened(before); const a = opened(after);
  const out = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (SKIP.has(k) || same(b[k], a[k])) continue;
    const deep = (isObj(b[k]) || isObj(a[k])) && (b[k] == null || isObj(b[k])) && (a[k] == null || isObj(a[k]));
    if (!deep) { out.push({ path: k, before: b[k] ?? null, after: a[k] ?? null }); continue; }
    const x = b[k] || {}; const y = a[k] || {};
    for (const s of new Set([...Object.keys(y), ...Object.keys(x)])) if (!same(x[s], y[s])) out.push({ path: `${k}.${s}`, before: x[s] ?? null, after: y[s] ?? null });
  }
  return out;
}
// a stored JSON text as the list gives it -> the value, or null
export function parse(text) { if (text == null) return null; try { return JSON.parse(text); } catch { return null; } }
// a value as one line of text (null stays null: the screen has its own word for "nothing")
export const text = v => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));
export const clip = (s, n = 120) => (s != null && s.length > n ? `${s.slice(0, n - 1)}…` : s);
// what the thing is called, out of the row itself
// ('' : nothing to name. A sign-in or a password is the account's own, already said as who did it; an outage of the store and
// a whole configuration have an identifier, not a name)
const OWN = new Set(['login', 'login_failed', 'login_many_failures', 'login_throttled', 'password_change', 'password_change_failed']);
export function nameOf(row, before, after) {
  if (OWN.has(row.action) || row.entity === 'engine') return '';
  for (const o of [after, before]) if (isObj(o)) for (const k of ['name', 'title', 'login']) if (typeof o[k] === 'string' && o[k]) return o[k];
  if (row.entity_name) return row.entity_name;
  return row.entity_id == null || row.entity_id === '-' ? '' : String(row.entity_id);
}
// whether an audit row of a board holds a whole version (what the server asks of one before it goes back to it)
export const isVersion = after => isObj(after) && typeof after.title === 'string' && ['board', 'rotation'].includes(after.kind) && isObj(after.definition_json);
