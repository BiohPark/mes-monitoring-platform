'use strict';
// CI: wait until the test SQL Server accepts the SA login (up to ~2 minutes), then create any empty databases named
// on the command line (e.g. `mmp_ci_smoke` for the bundle smoke start). Uses the platform's own connection code.
const { dbConfig, connect } = require('../../src/server/db');

const env = {
  MMP_DB_SERVER: process.env.MMP_TEST_DB_HOST || '127.0.0.1', MMP_DB_PORT: process.env.MMP_TEST_DB_PORT || '14330',
  MMP_DB_USER: 'sa', MMP_DB_PASSWORD: process.env.MMP_SA_PASSWORD, MMP_DB_TRUST_CERT: '1', MMP_DB_NAME: 'master',
};

(async () => {
  const t0 = Date.now();
  const pool = await connect(dbConfig(env), { retries: 40, waitMs: 3000, log: e => console.log(JSON.stringify(e)) });
  for (const name of process.argv.slice(2)) {
    if (!/^[a-z0-9_]{1,64}$/.test(name)) throw new Error(`bad database name: ${name}`);
    await pool.request().batch(`IF DB_ID('${name}') IS NULL CREATE DATABASE [${name}]`);
  }
  await pool.close();
  console.log(JSON.stringify({ event: 'db_ready', wait_ms: Date.now() - t0, created: process.argv.slice(2) }));
})().catch(e => { console.error(JSON.stringify({ event: 'db_not_ready', code: e.code || e.name })); process.exit(1); });
