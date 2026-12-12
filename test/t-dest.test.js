'use strict';
// S-17: the destination policy is decided on addresses. The table below is the contract.
const test = require('node:test');
const assert = require('node:assert');
const { parsePolicy, denied, normalize, DEFAULT_ALLOW } = require('../src/server/collectors/dest');

const check = (policy, rows) => { const p = parsePolicy(policy); assert.deepStrictEqual(p.errors, [], policy); for (const [addr, want] of rows) assert.strictEqual(denied(p, addr), want, `${addr} under "${policy}"`); };

test('destination policy: loopback and private by default; public, link-local and odd forms are not', () => {
  check(DEFAULT_ALLOW, [
    ['127.0.0.1', null], ['127.255.255.254', null], ['::1', null], ['[::1]', null],
    ['10.0.0.1', null], ['10.255.255.255', null], ['172.16.0.1', null], ['172.31.255.255', null], ['192.168.1.20', null], ['fd12:3456::1', null],
    ['172.32.0.1', 'not_listed'], ['172.15.255.255', 'not_listed'], ['11.0.0.1', 'not_listed'], ['8.8.8.8', 'not_listed'], ['100.64.0.1', 'not_listed'], ['2001:db8::1', 'not_listed'],
    // refused whatever the list says
    ['0.0.0.0', 'refused'], ['0.1.2.3', 'refused'], ['::', 'refused'], ['169.254.169.254', 'refused'], ['fe80::1', 'refused'], ['fe80::1%12', 'refused'],
    ['224.0.0.1', 'refused'], ['239.255.255.250', 'refused'], ['ff02::1', 'refused'], ['255.255.255.255', 'refused'], ['240.0.0.1', 'refused'], ['fd00:ec2::254', 'refused'],
    // an IPv4 address inside IPv6 is judged as that IPv4 address
    ['::ffff:10.0.0.1', null], ['::ffff:a00:1', null], ['::ffff:8.8.8.8', 'not_listed'], ['::ffff:169.254.169.254', 'refused'], ['::ffff:a9fe:a9fe', 'refused'],
    ['64:ff9b::10.0.0.1', null], ['64:ff9b::a9fe:a9fe', 'refused'], ['64:ff9b::808:808', 'not_listed'],
    ['::169.254.169.254', 'refused'], ['::10.0.0.1', 'refused'], ['2002:a00:1::1', 'refused'], ['2001:0:a00:1::1', 'refused'], ['64:ff9b:1::a00:1', 'refused'], ['fec0::1', 'refused'],
    ['not-an-address', 'refused'], ['', 'refused'], [null, 'refused'], ['1.2.3', 'refused'],
  ]);
});

test('destination policy: addresses and ranges; empty allows nothing; always-refused stays refused; bad entries are named', () => {
  check('', [['127.0.0.1', 'not_listed'], ['10.0.0.1', 'not_listed'], ['::1', 'not_listed']]);
  check('203.0.113.7, 198.51.100.0/24 ,2001:db8:1::/48', [
    ['203.0.113.7', null], ['203.0.113.8', 'not_listed'], ['198.51.100.255', null], ['198.51.101.0', 'not_listed'], ['2001:db8:1:ffff::9', null], ['2001:db8:2::1', 'not_listed'],
    ['127.0.0.1', 'not_listed'], ['::ffff:203.0.113.7', null],
  ]);
  check('0.0.0.0/0,::/0', [['8.8.8.8', null], ['2001:db8::1', null], ['169.254.169.254', 'refused'], ['::ffff:169.254.169.254', 'refused'], ['64:ff9b::a9fe:a9fe', 'refused'], ['fe80::1', 'refused'], ['::', 'refused'], ['224.0.0.1', 'refused']]);
  check('LOOPBACK, Private', [['127.0.0.1', null], ['10.1.1.1', null]]);
  // an IPv6 range never lets an IPv4 address in (and the other way round), whatever form the address is written in
  check('::/0', [['2001:db8::1', null], ['8.8.8.8', 'not_listed'], ['10.0.0.1', 'not_listed'], ['::ffff:8.8.8.8', 'not_listed'], ['64:ff9b::808:808', 'not_listed'], ['::ffff:0:169.254.169.254', 'refused'], ['::ffff:0:10.0.0.1', 'refused']]);
  check('0.0.0.0/0', [['8.8.8.8', null], ['::ffff:8.8.8.8', null], ['2001:db8::1', 'not_listed'], ['::1', 'not_listed']]);
  check('  ', [['127.0.0.1', 'not_listed']]);
  for (const bad of [',', 'loopback,,private', 'loopback,', 'example.com', '*.lan', '10.0.0.0/33', '10.0.0.0/8/1', 'fe80::1%eth0', '::1/129', '10.0.0', 'loopback private', '10.0.0.0/-1', '10.0.0.0/x', '::ffff:10.0.0.1', '::ffff:0:0/96', '64:ff9b::/96']) assert.ok(parsePolicy(bad).errors.length >= 1, bad);
  assert.deepStrictEqual(normalize('::ffff:1.2.3.4'), { ip: '1.2.3.4', family: 'ipv4' });
  assert.deepStrictEqual(normalize('[2001:db8::1]'), { ip: '2001:db8:0:0:0:0:0:1', family: 'ipv6' });
});

test('destination: an ISATAP address (an IPv4 tunnel endpoint inside a private IPv6 prefix) is refused', () => {
  const p = parsePolicy('loopback,private,::/0');
  for (const a of ['fd00::5efe:8.8.8.8', 'fd00::200:5efe:1.2.3.4', 'fd12:3456::0:5efe:10.0.0.1']) assert.strictEqual(denied(p, a), 'refused', a);
  assert.strictEqual(denied(p, 'fd00::5eff:1'), null);
});
