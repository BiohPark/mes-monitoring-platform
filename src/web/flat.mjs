// A nested answer as one readable line: `files.data.size_mb 72 · files.log.size_mb 8`. The names are the product's own
// and stay as they are (a support text carries the same ones); only the braces and quotes go.
const word = v => (v == null || v === '' ? '—' : String(v));
export function pairsOf(v, path = '') {
  if (v == null || typeof v !== 'object') return [[path, word(v)]];
  if (Array.isArray(v) && v.every(x => x == null || typeof x !== 'object')) return [[path, v.length ? v.map(x => (/,/.test(word(x)) ? JSON.stringify(x) : word(x))).join(', ') : '']];
  const e = Array.isArray(v) ? v.map((x, i) => [String(i + 1), x]) : Object.entries(v).filter(([, x]) => x !== undefined);
  return e.length ? e.flatMap(([k, x]) => pairsOf(x, path ? `${path}.${k}` : k)) : [[path, '']];
}
export const flat = (v, none) => pairsOf(v).map(([k, x]) => [k, x === '' ? none : x].filter(Boolean).join(' ')).join(' · ');
