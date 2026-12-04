'use strict';
// Registers the synthetic demo target through the admin API only (no code, no restart): 4 signals
// (web/WAS = HTTP, OS = SQL DMV, DB = SQL, app = HTTP body value). Credentials are env var NAMES.
// usage: EMS_URL=http://127.0.0.1:8480 EMS_ADMIN_PASSWORD=… FAKE_URL=http://127.0.0.1:18080 DB_PORT=14330 node tools/demo-setup.js
const { DMV } = require('../src/server/presets');

const base = process.env.EMS_URL || 'http://127.0.0.1:8480';
let cookie = '';
async function call(method, path, body) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(j)}`);
  return j;
}

(async () => {
  await call('POST', '/api/v1/login', { login: 'admin', password: process.env.EMS_ADMIN_PASSWORD });
  const cats = Object.fromEntries((await call('GET', '/api/v1/admin/categories')).map(c => [c.code, c.id]));
  const target = await call('POST', '/api/v1/admin/targets', { name: 'demo-app', kind: 'system' });
  const fake = process.env.FAKE_URL || 'http://127.0.0.1:18080';
  const db = { server: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 1433), database: 'master', user_env: 'EMS_SRC_READER_USER', password_env: 'EMS_SRC_READER_PASSWORD', trust_cert: true };
  const sources = {
    web: await call('POST', '/api/v1/admin/sources', { source_type: 'http_check', name: 'demo-web-health', interval_s: 10, timeout_ms: 2000, config_json: { url: `${fake}/health`, conditions: [{ field: 'status', op: '==', value: 200 }, { field: 'body.status', op: '==', value: 'UP' }], values: { queue: 'body.queue' } } }),
    os: await call('POST', '/api/v1/admin/sources', { source_type: 'sql_scan', name: 'demo-db-os-memory', interval_s: 30, timeout_ms: 5000, config_json: { ...db, query: DMV.os_memory.query, values: DMV.os_memory.values } }),
    db: await call('POST', '/api/v1/admin/sources', { source_type: 'sql_scan', name: 'demo-db-health', interval_s: 10, timeout_ms: 5000, config_json: { ...db, query: DMV.db_health.query, values: DMV.db_health.values } }),
  };
  const sig = async (name, cat, metric, source, policy) => {
    const s = await call('POST', '/api/v1/admin/signals', { name, category_id: cats[cat], target_id: target.id, metric, source_id: source ? source.id : null, stale_after_s: 120 });
    if (policy) await call('POST', '/api/v1/admin/policies', { signal_id: s.id, ...policy });
    return s;
  };
  await sig('Web health', 'web_was', 'up', sources.web, { direction: 'low', red_on: 0, enter_n: 3, exit_n: 2 });
  await sig('Response time', 'web_was', 'response_ms', sources.web, { direction: 'high', amber_on: 300, red_on: 1000 });
  await sig('DB server memory used %', 'os', 'mem_used_pct', sources.os, { direction: 'high', amber_on: 85, red_on: 95 });
  await sig('DB server CPU (not collected by this demo)', 'os', 'cpu_used_pct', null, null);
  await sig('DB databases not online', 'db', 'dbs_not_online', sources.db, { direction: 'high', red_on: 1 });
  await sig('App queue depth', 'app', 'queue', sources.web, { direction: 'high', amber_on: 50, red_on: 200 });
  console.log(JSON.stringify({ event: 'demo_setup_done', target: target.id }));
})().catch(e => { console.error(e.message); process.exit(1); });
