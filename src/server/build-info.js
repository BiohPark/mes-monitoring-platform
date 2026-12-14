'use strict';
// Which build is running: stamped by build/build.mjs into the bundle (MMP_BUILD); unbundled (tests, `node src/…`) = dev.
/* global MMP_BUILD */
const stamp = typeof MMP_BUILD !== 'undefined' ? MMP_BUILD : { version: require('../../package.json').version, commit: 'dev', dirty: true, built_utc: null };
module.exports = { build: stamp };
