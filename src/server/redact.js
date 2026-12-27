'use strict';
// What must not be repeated out of stored JSON. Secret-looking keys are refused when configuration is saved; this is
// for what reads stored rows back (the audit trail): a row an older build or a script wrote is masked all the same.
const SECRETISH = /(pass(word)?|pwd|secret|token|api[_-]?key|credential)$/i;
// For reading back, wider than the rule for saving: plurals, hyphenated and prefixed forms, headers, hashes, key material.
// ("<name>_env" holds a variable's name, not a value.)
const WIDE = /(pass(word|wd|phrase)?s?|pwd|(^|[_-])pw|secrets?|tokens?|credentials?|authorization|cookie|pw_(hash|mark)|(api|private|secret|access|signing|auth|master|client)[_-]?key)$/i;
const secretKey = k => !/_env$/i.test(String(k)) && WIDE.test(String(k));

// An address inside a text: what stands before its "@", and the values of secret-looking parameters. (Saving a source refuses
// both; a row from before that rule, or one a script wrote, is read back here.) Only for reading back: it would rather take
// too much, so it does not decide whether a value may be saved. A text that is one address is taken to its end, blanks
// included; in a longer text a web address ends at the next blank.
const plainKey = k => { try { return decodeURIComponent(k.replace(/\+/g, ' ')).trim(); } catch { return k; } };
// "a=1;token=x" -> "a=1;token=***": from the first secret-looking name to the end of the piece (the value may hold the separator)
function maskPiece(piece) {
  for (const m of piece.matchAll(/(?:^|[;?])([^;?=]*)=(?=.)/gs)) if (secretKey(plainKey(m[1]))) return `${piece.slice(0, m.index + m[0].length)}***`;
  return piece;
}
function maskUrl(u) {
  const q = u.search(/[?#]/); const head = q < 0 ? u : u.slice(0, q);
  return head.replace(/;([^=;/]*)=([^;]+)/g, (all, k) => (secretKey(plainKey(k)) ? `;${k}=***` : all))   // parameters of the path
    + (q < 0 ? '' : u.slice(q).replace(/[^&#]+/g, maskPiece));
}
// a driver's address (jdbc:…://host;user=u;password={a?b;c};…) quotes its values in ways of its own: nothing after a secret-looking name is kept
function maskDriver(u) {
  for (const m of u.matchAll(/[;?&#]([^;?&#=]*)=(?=.)/gs)) if (secretKey(plainKey(m[1]))) return `${u.slice(0, m.index + m[0].length)}***`;
  return u;
}
function maskUrls(s) {
  if (!s.includes('://')) return s;
  const u = s.replace(/^\s*[a-z][a-z0-9+.:-]{0,60}:\/\//i.test(s) ? /:\/\/[^/?#]*@/g : /:\/\/[^/?#\s]*@/g, '://***@');
  // (a web address in front goes to its end or to the next address, which is masked by its own rule)
  let out = ''; let rest = u;
  while (/^\s*https?:\/\//i.test(rest)) {
    const at = rest.indexOf('://') + 3; const i = rest.slice(at).search(/\s[a-z][a-z0-9+.:-]{0,60}:\/\//i);
    if (i < 0) return out + maskUrl(rest);
    out += maskUrl(rest.slice(0, at + i)); rest = rest.slice(at + i);
  }
  return out + rest.replace(/https?:\/\/[^ \t\r\n]+|:\/\/.*/gis, x => (x[0] === ':' ? maskDriver(x) : maskUrl(x)));
}

// values under secret-looking keys become "***"; a text value that is itself JSON (a row stored with its JSON columns
// as text) is opened, masked and closed again
function maskDeep(v, key = '') {
  if (Array.isArray(v)) return v.map(x => maskDeep(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, secretKey(k) && x != null ? '***' : maskDeep(x, k)]));
  if (typeof v === 'string' && (/_json$/i.test(key) || /^\s*[{[]/.test(v))) {
    try { const inner = JSON.parse(v); return inner && typeof inner === 'object' ? JSON.stringify(maskDeep(inner)) : maskUrls(v); } catch { return /_json$/i.test(key) ? '(unreadable)' : maskUrls(v); }
  }
  return typeof v === 'string' ? maskUrls(v) : v;
}
// whether something would be masked: a value under a secret-looking key, anywhere in it (also inside a text that is JSON)
function hasSecret(v) {
  if (Array.isArray(v)) return v.some(hasSecret);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => (secretKey(k) && x != null) || hasSecret(x));
  if (typeof v === 'string' && /^\s*[{[]/.test(v)) { try { const inner = JSON.parse(v); return !!inner && typeof inner === 'object' && hasSecret(inner); } catch { return false; } }
  return false;
}
// a stored JSON text -> the value with secrets masked; text that is not JSON is not passed on as it is
function maskText(text) {
  if (text == null) return null;
  try { return maskDeep(JSON.parse(text)); } catch { return '(unreadable)'; }
}

// a stored text that is shown as it is (a name): an address in it without what stands before its "@"
const maskPlain = v => (typeof v === 'string' ? maskUrls(v) : v);

// For a copy that leaves the site: which fields differ, by name only — and only names this product gives its fields
// (a configuration object's own keys can be anything a person typed).
function changedKeys(before, after, known) {
  const a = before && typeof before === 'object' && !Array.isArray(before) ? before : {}; const b = after && typeof after === 'object' && !Array.isArray(after) ? after : {};
  const out = new Set();
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.add(known.has(k) ? k : 'other');
  return [...out].sort();
}

// One CSV cell: a spreadsheet must not run it (a leading = + - @, also behind blanks or control characters, gets a
// quote in front), then quoted as CSV.
function csvCell(v) {
  let s = v == null ? '' : typeof v === 'string' ? v : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(s) || /^[\t\r\n]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

module.exports = { SECRETISH, secretKey, hasSecret, maskDeep, maskText, maskPlain, changedKeys, csvCell };
