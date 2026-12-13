'use strict';
// Password attempts remembered in memory (S-16). Counters of "so many failures in a window that starts at the first":
//   pair     account name + source   a source guessing one account is refused; nobody else is, so nobody can lock an
//                                    account's owner out by guessing from another machine
//   source   source, whatever names  a source trying many names
//   spill    attempts whose pair or source could not be remembered because a map was full: one shared allowance
//   account  an account, whatever the sources: never refuses — it tells once per window that many sources are guessing
// An attempt is counted when it begins (requests sent together cannot all pass) and the count is taken back when the
// password was right. The maps are bounded: swept of ended windows when they grow, and when one is full a new key is
// not remembered (a key that is being refused is never pushed out).
const AUDIT_PER_SOURCE = 3;   // failure rows a source can cause in its window, whatever the number of names it tries
const LIMITS = { pair: [5, 60e3], source: [30, 60e3], spill: [60, 60e3], account: [50, 600e3] };

function createLimiter({ now = Date.now, limits = {}, max = 5000, sweepAt = 500 } = {}) {
  const lim = { ...LIMITS, ...limits };
  const maps = { pair: new Map(), source: new Map(), spill: new Map(), account: new Map() };
  const live = (kind, key) => {
    const m = maps[kind]; const e = m.get(key);
    if (e && now() - e.at >= lim[kind][1]) { m.delete(key); return null; }
    return e || null;
  };
  const sweep = kind => { const m = maps[kind]; if (m.size > sweepAt) { const t = now(); for (const [k, e] of m) if (t - e.at >= lim[kind][1]) m.delete(k); } };
  const refusal = (kind, e) => { const first = !e.refused; e.refused = true; return { refused: kind, retryAfterS: Math.max(1, Math.ceil((e.at + lim[kind][1] - now()) / 1000)), first }; };
  const take = (kind, key, held, room = true) => {
    let e = live(kind, key);
    if (!e) {
      sweep(kind);
      if (room && maps[kind].size >= max) return false;
      e = { count: 0, at: now(), refused: false, told: false }; maps[kind].set(key, e);
    }
    e.count++; held.push([kind, key, e]);
    return true;
  };

  // who: { name, source }. -> { refused: kind, retryAfterS, first } or { token }.
  // first: this key had not been refused yet in its window (the caller writes one audit row)
  function begin(who) {
    const keys = [['pair', `${who.name}\n${who.source}`], ['source', who.source]];
    for (const [kind, key] of keys) { const e = live(kind, key); if (e && e.count >= lim[kind][0]) return refusal(kind, e); }
    const unkept = keys.some(([kind, key]) => !maps[kind].has(key) && (sweep(kind), maps[kind].size >= max));
    if (unkept) { const e = live('spill', ''); if (e && e.count >= lim.spill[0]) return refusal('spill', e); }
    const held = [];
    for (const [kind, key] of keys) take(kind, key, held);
    if (unkept) take('spill', '', held, false);
    return { token: { who, held } };
  }
  // the password was wrong: the counts stay. account: the account's id when the name is one.
  // -> { audit: this failure gets a row (the first of its pair in the window, or of its source when the pair could not
  //      be remembered; at most three rows per source and window), many: the account has just passed its number of failures from all sources (told once a window) }
  function fail(token, account = null) {
    const of = kind => (token.held.find(h => h[0] === kind) || [])[2];
    const p = of('pair'); const s = of('source');
    let many = false;
    if (account != null) { const h = []; take('account', account, h, false); const e = h[0][2]; if (e.count >= lim.account[0] && !e.told) { e.told = true; many = true; } }
    return { audit: (p ? p.count === 1 : !!s && s.count === 1) && (!s || s.count <= AUDIT_PER_SOURCE), many };
  }
  // not an attempt after all (the storage was away, the line was full): the counts are taken back
  function release(token) { for (const [kind, key, e] of token.held) if (maps[kind].get(key) === e) { e.count--; if (e.count <= 0 && !e.refused) maps[kind].delete(key); } }
  // the password was right: taken back, and the pair starts clean
  function ok(token) { release(token); maps.pair.delete(`${token.who.name}\n${token.who.source}`); }
  return { begin, fail, ok, release, sizes: () => ({ pair: maps.pair.size, source: maps.source.size, account: maps.account.size }), clear: () => { for (const m of Object.values(maps)) m.clear(); } };
}

// The address a request came from, as one key: IPv4 (also when mapped into IPv6) as it is, IPv6 by its /64.
function sourceKey(addr) {
  const a = String(addr || '').toLowerCase().replace(/%.*$/, '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (m) return m[1];
  if (!a.includes(':')) return a || 'unknown';
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : []; const t = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

module.exports = { createLimiter, sourceKey, LIMITS };
