// A board's definition as the form edits it: pure, so that node can test it. What the form does not know — other keys
// of the definition, of a row, of its options — goes back as it was read; a row that was not touched is the same
// object. A stored definition may hold anything JSON can (it can be written by hand), so nothing here trusts a shape.
export const WIDGET_KINDS = ['category_tiles', 'red_list', 'unknown_gray_list', 'problem_list', 'platform_status', 'signal_table'];
export const WIDTHS = [12, 9, 8, 6, 4, 3];
export const MAX = { min: 1, max: 50, usual: 10 };
export const blankDefinition = kind => (kind === 'rotation' ? { boards: [], interval_s: 30 } : { widgets: [] });

const isObj = x => x != null && typeof x === 'object' && !Array.isArray(x);
export const listOf = v => (Array.isArray(v) ? v : []);
export const isRow = isObj;
// any JSON value as text for a control (an object may carry a `toString` of its own, which is then no function)
export const word = v => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// row i with some keys changed (undefined: the key goes)
export const patchRow = (list, i, patch) => list.map((w, j) => {
  if (j !== i) return w;
  const o = { ...(isObj(w) ? w : {}), ...patch };
  for (const k of Object.keys(patch)) if (patch[k] === undefined) delete o[k];
  return o;
});
export const maxOf = w => (isObj(w) && isObj(w.options) ? w.options.max : undefined);
// a list's own number of rows; none: the usual one, and the key is not written
export function patchMax(list, i, n) {
  const options = { ...(isObj(list[i]) && isObj(list[i].options) ? list[i].options : {}) };
  if (n === undefined) delete options.max; else options.max = n;
  return patchRow(list, i, { options: Object.keys(options).length ? options : undefined });
}
export function move(list, i, by) {
  const j = i + by; if (j < 0 || j >= list.length) return list;
  const o = [...list]; [o[i], o[j]] = [o[j], o[i]]; return o;
}
// an id no other row of this board has
export function newId(list, kind) {
  const taken = new Set(list.map(w => (isObj(w) ? word(w.id).toLowerCase() : '')));
  let n = 1; while (taken.has(`${kind}-${n}`)) n++;
  return `${kind}-${n}`;
}
export const newWidget = (list, kind = 'problem_list') => ({ id: newId(list, kind), kind });
// how many of the 12 columns a row takes on the screen
export const spanOf = w => { const n = isObj(w) ? w.w : null; return Number.isInteger(n) && n >= 1 && n <= 12 ? n : 12; };

// boards a rotation may show: plain boards, not itself
export const candidates = (boards, self) => listOf(boards).filter(b => b.kind === 'board' && String(b.uid).toLowerCase() !== word(self).toLowerCase());
export const nextBoard = (list, cands) => { const has = new Set(list.map(x => word(x).toLowerCase())); const b = cands.find(x => !has.has(String(x.uid).toLowerCase())); return b ? b.uid : ''; };

// what the form itself can say before it asks the server: [{ path, key, n }] (key: strings.js; n: which row, from 1)
export function problems(d) {
  const def = isObj(d && d.definition_json) ? d.definition_json : {}; const out = [];
  if (d && d.kind === 'rotation') listOf(def.boards).forEach((u, i) => { if (u == null || u === '') out.push({ path: `definition_json.boards.${i}`, key: 'board.choose_row', n: i + 1 }); });
  else if (d && d.kind === 'board') listOf(def.widgets).forEach((w, i) => {
    if (!isObj(w) || w.kind !== 'problem_list' || w.options == null) return;
    const n = maxOf(w);
    if (!isObj(w.options) || (n !== undefined && !(Number.isInteger(n) && n >= MAX.min && n <= MAX.max))) out.push({ path: `definition_json.widgets.${i}.options.max`, key: 'board.bad_max', n: i + 1 });
  });
  return out;
}
