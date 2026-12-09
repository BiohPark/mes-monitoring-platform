'use strict';
// Which build is running: stamped by build/build.mjs into the bundle (EMS_BUILD); unbundled (tests, `node src/…`) = dev.
/* global EMS_BUILD */
const stamp = typeof EMS_BUILD !== 'undefined' ? EMS_BUILD : { version: require('../../package.json').version, commit: 'dev', dirty: true, built_utc: null };
module.exports = { build: stamp };
