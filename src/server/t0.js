'use strict';
// T0 feasibility entry: Fastify + mssql(tedious) + embedded React assets + scrypt in one executable.
const t0 = process.hrtime.bigint();
const Fastify = require('fastify');
const sql = require('mssql');
const { readAsset, typeOf, inSea } = require('./assets');
const { hashPassword, verifyPassword } = require('./auth');

const env = k => process.env[k];
const port = Number(env('EMS_PORT') || 8480);

async function dbCheck() {
  if (!env('EMS_DB_SERVER')) return { ok: false, skipped: 'EMS_DB_SERVER not set' };
  const pool = new sql.ConnectionPool({
    server: env('EMS_DB_SERVER'), port: Number(env('EMS_DB_PORT') || 1433), database: env('EMS_DB_NAME') || 'master',
    user: env('EMS_DB_USER'), password: env('EMS_DB_PASSWORD'),
    options: { encrypt: true, trustServerCertificate: env('EMS_DB_TRUST_CERT') === '1' }, connectionTimeout: 8000, requestTimeout: 8000,
  });
  const started = Date.now();
  try {
    await pool.connect();
    const r = await pool.request().query('SELECT CAST(SERVERPROPERTY(\'ProductVersion\') AS nvarchar(64)) AS version, SYSUTCDATETIME() AS now_utc');
    return { ok: true, ms: Date.now() - started, version: r.recordset[0].version, now_utc: r.recordset[0].now_utc };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e.code || e.name };   // no message text: it may echo connection details
  } finally { pool.close().catch(() => {}); }
}

async function main() {
  const app = Fastify({ logger: false });
  app.get('/api/v1/t0', async () => {
    const h = await hashPassword('t0-self-test');
    return {
      sea: inSea, node: process.version, platform: `${process.platform}-${process.arch}`,
      scrypt: { ok: (await verifyPassword('t0-self-test', h)) && !(await verifyPassword('wrong', h)), format: h.split('$').slice(0, 4).join('$') },
      db: await dbCheck(),
      rss_mb: Math.round(process.memoryUsage().rss / 1048576),
    };
  });
  app.get('/*', async (req, reply) => {
    let name = req.params['*'] || 'index.html';
    let buf = readAsset(name);
    if (!buf) { name = 'index.html'; buf = readAsset(name); }
    if (!buf) return reply.code(404).send('not found');
    return reply.type(typeOf(name)).send(buf);
  });
  await app.listen({ port, host: env('EMS_HOST') || '127.0.0.1' });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(JSON.stringify({ event: 'ready', port, sea: inSea, startup_ms: Math.round(ms), process_uptime_ms: Math.round(process.uptime() * 1000) }));
}

main().catch(e => { console.error(JSON.stringify({ event: 'fatal', error: e.code || e.name })); process.exit(1); });
