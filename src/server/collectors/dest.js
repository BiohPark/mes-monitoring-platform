'use strict';
// Where an HTTP collection may go (S-17). The decision is made on the address that will be connected to, never on a
// name: a setting lists address ranges (http_allow), every address a name resolves to must be inside them, and some
// ranges are refused whatever the setting says. The collector then connects to the very address that was checked.
//   http_allow: comma list of  loopback | private | <IPv4> | <IPv6> | <address>/<prefix>      ('' = nothing is allowed)
const net = require('node:net');

const DEFAULT_ALLOW = 'loopback,private';
const KEYWORDS = {
  loopback: [['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']],
  private: [['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['fc00::', 7, 'ipv6']],
};
// refused always: "this network", unspecified, link-local (cloud metadata lives there), multicast, reserved, broadcast,
// and every IPv6 form that carries an IPv4 address inside it other than the two that are unwrapped below
const ALWAYS = new net.BlockList();
for (const [a, p, f] of [['0.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
  ['fe80::', 10, 'ipv6'], ['fec0::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'], ['64:ff9b:1::', 48, 'ipv6'], ['2002::', 16, 'ipv6'], ['2001::', 32, 'ipv6'],
  ['fd00:ec2::254', 128, 'ipv6'], ['::ffff:0:0:0', 96, 'ipv6']]) ALWAYS.addSubnet(a, p, f);

// an IPv6 address as 8 numbers (handles :: and a dotted IPv4 tail); null when it is not one
function groups(addr) {
  if (!net.isIPv6(addr)) return null;
  let s = addr;
  const dot = s.lastIndexOf(':') >= 0 && s.includes('.') ? s.slice(s.lastIndexOf(':') + 1) : null;
  if (dot) {
    const o = dot.split('.').map(Number);
    s = s.slice(0, s.lastIndexOf(':') + 1) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : []; const t = tail != null && tail !== '' ? tail.split(':') : [];
  const mid = s.includes('::') ? new Array(8 - h.length - t.length).fill('0') : [];
  const g = [...h, ...mid, ...t].map(x => parseInt(x, 16));
  return g.length === 8 && g.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? g : null;
}
const v4of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

// The address as it will be judged: { ip, family } — an IPv4 address inside an IPv4-mapped (::ffff:a.b.c.d) or NAT64
// (64:ff9b::a.b.c.d) IPv6 address is judged as that IPv4 address. null: not an address we judge (a zone id, a form that
// is refused outright).
function normalize(addr) {
  let a = String(addr ?? '').trim();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (!a || a.includes('%')) return null;   // a scoped address is link-local by definition
  if (net.isIPv4(a)) return { ip: a, family: 'ipv4' };
  const g = groups(a);
  if (!g) return null;
  if (g.slice(0, 5).every(n => n === 0) && g[5] === 0xffff) return { ip: v4of(g[6], g[7]), family: 'ipv4' };
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(n => n === 0)) return { ip: v4of(g[6], g[7]), family: 'ipv4' };
  // ISATAP (interface id 0:5efe:a.b.c.d or 200:5efe:a.b.c.d): a tunnel to the IPv4 address inside, whatever the prefix
  if ((g[4] === 0 || g[4] === 0x200) && g[5] === 0x5efe) return null;
  // ::a.b.c.d (IPv4-compatible, deprecated) and anything else in ::/96 except ::1 — and :: itself
  if (g.slice(0, 6).every(n => n === 0) && !(g[6] === 0 && g[7] === 1)) return null;
  return { ip: g.map(n => n.toString(16)).join(':'), family: 'ipv6' };
}

// -> { list: { ipv4, ipv6 } of what is allowed, errors: [..] }. An empty text allows nothing.
// One list per family: a BlockList matches an IPv4 address against IPv6 ranges that cover its mapped form, so an IPv6
// entry such as ::/0 in a shared list would allow every IPv4 address as well.
function parsePolicy(text) {
  const list = { ipv4: new net.BlockList(), ipv6: new net.BlockList() }; const errors = [];
  if (String(text ?? '').trim() === '') return { list, errors };
  for (const raw of String(text).split(',')) {
    const e = raw.trim().toLowerCase();
    if (!e) { errors.push('an empty entry (two commas in a row, or one at an end)'); continue; }
    if (Object.hasOwn(KEYWORDS, e)) { for (const [a, p, f] of KEYWORDS[e]) list[f].addSubnet(a, p, f); continue; }
    const [addr, prefix, more] = e.split('/');
    const fam = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) && !addr.includes('%') ? 'ipv6' : null;
    if (!fam || more !== undefined) { errors.push(`"${raw.trim().slice(0, 60)}" is not loopback, private, an address or address/prefix`); continue; }
    // an IPv4 address written inside IPv6 is judged as that IPv4 address: such an entry would never match anything
    if (fam === 'ipv6' && (normalize(addr) || {}).family === 'ipv4') { errors.push(`"${raw.trim().slice(0, 60)}": write the IPv4 address or range itself`); continue; }
    if (prefix === undefined) { list[fam].addAddress(addr, fam); continue; }
    const p = Number(prefix);
    if (!/^\d{1,3}$/.test(prefix) || p > (fam === 'ipv4' ? 32 : 128)) { errors.push(`"${raw.trim().slice(0, 60)}": the prefix must be 0..${fam === 'ipv4' ? 32 : 128}`); continue; }
    list[fam].addSubnet(addr, p, fam);
  }
  return { list, errors };
}

// null when a collection may connect to this address, otherwise why not: 'refused' (never allowed) | 'not_listed'
function denied(policy, addr) {
  const n = normalize(addr);
  if (!n) return 'refused';
  if (n.ip === '255.255.255.255' || ALWAYS.check(n.ip, n.family)) return 'refused';
  return policy.list[n.family].check(n.ip, n.family) ? null : 'not_listed';
}

module.exports = { DEFAULT_ALLOW, parsePolicy, denied, normalize };
