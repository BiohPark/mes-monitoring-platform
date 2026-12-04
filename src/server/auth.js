'use strict';
// Password hashing with the runtime's built-in scrypt (no native modules, so it works inside the single executable).
const crypto = require('node:crypto');

const PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

function scrypt(pw, salt) {
  return new Promise((res, rej) => crypto.scrypt(pw, salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
}

// Stored form: scrypt$N$r$p$saltB64$hashB64 — parameters travel with the hash so they can be raised later.
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt);
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const want = Buffer.from(hashB64, 'base64');
  const got = await new Promise((res, rej) => crypto.scrypt(pw, Buffer.from(saltB64, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

module.exports = { hashPassword, verifyPassword };
