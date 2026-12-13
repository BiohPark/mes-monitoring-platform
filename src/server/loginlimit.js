'use strict';
// Password attempts remembered in memory (S-16). Counters of "so many failures in a window that starts at the first":
//   pair     account name + source   a source guessing one account is refused; nobody else is, so nobody can lock an
//                                    account's owner out by guessing from another machine
//   source   source, whatever names  a source trying many names
//   spill    attempts whose pair or source could not be remembered because a map was full: one shared allowance
//   account  an account, whatever the sources: never refuses — it tells once per window that many sources are guessing
// An attempt holds a place from when it begins (`pending`: requests sent together cannot all pass); when it ends the
// place becomes a failure (`count`) or is given back. A right password also clears the failures of its pair — the
// attempts of that pair still being checked keep their places. The maps are bounded: swept of ended windows when
// they grow; when one is full the oldest entry that is neither refusing nor holding a place makes room, and when
// there is none the new key is not remembered (its attempt goes to `spill`).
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
  const entry = (kind, key, room = true) => {
    let e = live(kind, key);
    if (!e) {
      sweep(kind);
      if (room && maps[kind].size >= max) {
        let out; for (const [k, x] of maps[kind]) if (!x.refused && x.pending <= 0) { out = k; break; }
        if (out === undefined) return null;
        maps[kind].delete(out);
      }
      e = { count: 0, pending: 0, at: now(), refused: false, told: false, audited: 0 }; maps[kind].set(key, e);
    }
    return e;
  };
  // an entry nothing is held in and nothing failed in is not kept (one that is refusing stays until its window ends)
  const drop = (kind, key, e) => { if (maps[kind].get(key) === e && e.count <= 0 && e.pending <= 0 && !e.refused) maps[kind].delete(key); };

  // who: { name, source }. -> { refused: kind, retryAfterS, first } or { token }.
  // first: this key had not been refused yet in its window (the caller writes one audit row)
  function begin(who) {
    const keys = [['pair', `${who.name}\n${who.source}`], ['source', who.source]];
    for (const [kind, key] of keys) { const e = live(kind, key); if (e && e.count + e.pending >= lim[kind][0]) return refusal(kind, e); }
    const got = keys.map(([kind, key]) => [kind, key, entry(kind, key)]);
    const unkept = got.some(g => !g[2]);
    if (unkept) {
      const e = live('spill', '');
      if (e && e.count + e.pending >= lim.spill[0]) { for (const [kind, key, x] of got) if (x) drop(kind, key, x); return refusal('spill', e); }
      got.push(['spill', '', entry('spill', '', false)]);
    }
    const held = got.filter(g => g[2]);
    for (const [, , e] of held) e.pending++;
    return { token: { who, held, done: false } };
  }
  // the password was wrong: each place becomes a failure. account: the account's id when the name is one.
  // -> { audit: this failure gets a row (the first of its pair in the window, or of its source when the pair could not
  //      be remembered; at most three rows per source and window),
  //      many: the account has just passed its number of failures from all sources (told once a window) }
  function fail(token, account = null) {
    if (token.done) return { audit: false, many: false };
    token.done = true;
    for (const [, , e] of token.held) { e.pending--; e.count++; }
    const of = kind => (token.held.find(h => h[0] === kind) || [])[2];
    const p = of('pair'); const s = of('source');
    let many = false;
    if (account != null) { const e = entry('account', account, false); e.count++; if (e.count >= lim.account[0] && !e.told) { e.told = true; many = true; } }
    // by rows written, not by attempts: failures that end together still leave their one row
    const audit = (p ? p.audited === 0 : !!s && s.audited === 0) && (!s || s.audited < AUDIT_PER_SOURCE);
    if (audit) { if (p) p.audited++; if (s) s.audited++; }
    return { audit, many };
  }
  // not an attempt after all (the storage was away, the line was full): the places are given back
  function release(token) {
    if (token.done) return;
    token.done = true;
    for (const [kind, key, e] of token.held) { e.pending--; drop(kind, key, e); }
  }
  // the password was right: the places are given back and the pair's failures are forgotten
  function ok(token) {
    if (token.done) return;
    const p = token.held.find(h => h[0] === 'pair');
    if (p && maps.pair.get(p[1]) === p[2]) { p[2].count = 0; p[2].refused = false; }   // (audited stays: one failure row per pair and window)
    release(token);
  }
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

// One address in one spelling, whole (no grouping): IPv4 also when mapped into IPv6, IPv6 compressed the standard way.
// For "is this the proxy / this machine" — the limiter's /64 grouping must not make a neighbour the proxy.
function addrKey(addr) {
  const a = String(addr || '').toLowerCase().replace(/%.*$/, '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (m) return m[1];
  if (!a.includes(':')) return a;
  try { return new URL(`http://[${a}]/`).hostname.slice(1, -1); } catch { return a; }
}
const isLoopback = addr => { const a = addrKey(addr); return a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a); };

module.exports = { createLimiter, sourceKey, addrKey, isLoopback, LIMITS };
