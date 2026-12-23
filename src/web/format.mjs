// How a measured value is written on the screen (U5). Pure, so the rules are tested without a browser.
// Whole numbers as they are; from 1 up two decimals; below 1 three significant digits — never an exponent, never
// trailing zeros. The value as it was stored stays in the title of the cell.
export function fmtNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (n === 0) return '0';
  if (Number.isInteger(n)) return n.toLocaleString('en-US', { useGrouping: false });
  const a = Math.abs(n);
  const s = n.toFixed(a >= 1 ? 2 : Math.min(100, 2 - Math.floor(Math.log10(a)))).replace(/\.?0+$/, '');
  return Number(s) === 0 ? String(n) : s;   // (smaller than a hundred decimals can say: as stored — what is not zero never reads as 0)
}
export function fmtVal(v, unit) {
  const s = fmtNum(v);
  return s == null ? null : unit ? `${s} ${unit}` : s;
}
