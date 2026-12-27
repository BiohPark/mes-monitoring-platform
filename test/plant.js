'use strict';
// A small synthetic plant for the tests of the screens people work from (t-overview, t-overview-web): services, the systems
// they run on, and signals whose state is written by the test (no engine is running, so nothing changes by itself).
const { freshDb, startApp, client, catIds, sql } = require('./helpers');

const A = '/api/v1/admin'; const MIN = 60e3;

// Two services on one database system, an application of the first, a system nobody watches, one no service uses.
async function plant(name, over) {
  const pool = await freshDb(name); let queries = []; let around = (text, run) => run();
  const counted = new Proxy(pool, { get: (p, k) => { if (k === 'request') return (...a) => { const r = p.request(...a); const q = r.query.bind(r); r.query = text => { queries.push(String(text)); return around(String(text), () => q(text)); }; return r; };
    const v = p[k]; return typeof v === 'function' ? v.bind(p) : v; } });
  const app = await startApp(pool, { ...over, api: { pool: counted } }); const c = await client(app.base); const cats = await catIds(c);
  const src = (await c.post(`${A}/sources`, { source_type: 'http_check', name: 'src1', interval_s: 60, timeout_ms: 500, config_json: { url: 'http://127.0.0.1:9/x', values: { v: 'body.v' } } })).id;
  const src2 = (await c.post(`${A}/sources`, { source_type: 'http_check', name: 'src2', interval_s: 60, timeout_ms: 500, config_json: { url: 'http://127.0.0.1:9/y', values: { v: 'body.v' } } })).id;
  const id = {}; const T0 = Date.now(); let n = 0;
  const svc = async (key, contact) => { id[key] = (await c.post(`${A}/service_groups`, { name: key, contact })).id; };
  const sys = async (key, contact, ...links) => { id[key] = (await c.post(`${A}/targets`, { name: key, contact })).id; for (const [s, role] of links) await c.post(`${A}/service_targets`, { service_group_id: id[s], target_id: id[key], role }); };
  // a signal and what it is: written straight into its state, as the engine does (the engine is not running here)
  const put = async (key, st) => { const x = { state: 'green', kind: null, reason: null, quality: 'ok', value: 10, mins: 5, hold: null, window: null, raw: null, ...st };
    await pool.request().input('id', sql.Int, id[key]).input('t', sql.DateTime2(3), new Date(T0 - x.mins * MIN)).input('v', sql.Float, x.value).input('w', sql.Int, x.window).input('l', sql.DateTime2(3), new Date(T0 - 1000))
      .input('s', sql.NVarChar(8), x.state).input('g', sql.NVarChar(8), x.kind).input('r', sql.NVarChar(64), x.reason).input('q', sql.NVarChar(16), x.quality).input('h', sql.NVarChar(12), x.hold).input('raw', sql.NVarChar(8), x.raw || x.state)
      .query(`DELETE FROM signal_state WHERE signal_id = @id; INSERT signal_state (signal_id, state, gray_kind, since_utc, last_quality, last_reason_code, last_value, last_sample_utc, last_ok_utc, eval_key, raw_state, raw_since_utc, hold_kind, hold_window_id)
        SELECT s.id, @s, @g, @t, @q, @r, @v, @l, CASE WHEN @v IS NOT NULL THEN @l END, CONCAT(s.id, ':', s.target_id, ':', s.metric, '#v', s.config_version), @raw, @t, @h, @w FROM signal s WHERE s.id = @id`); };
  const sig = async (key, target, st = {}, o = {}) => { id[key] = (await c.post(`${A}/signals`, { name: key, category_id: cats.app, target_id: id[target], metric: `m${++n}`, source_id: src, ...o })).id; if (st) await put(key, st); };
  await svc('Production', 'desk 100'); await svc('Transport'); await svc('Quality', 'desk 300');
  await sys('app1', 'infra 200', ['Production', 'app']); await sys('db1', 'dba 300', ['Production', 'db'], ['Transport', 'db']); await sys('web1', null, ['Quality', 'web']); await sys('lone1', null);
  await sig('screen', 'app1'); await sig('queue', 'app1', { state: 'amber', value: 75 }, { required: false }); await sig('disk', 'db1');
  await sig('moves', 'db1', { state: 'red', value: 95, mins: 30 }, { service_group_id: id.Transport }); await sig('paper', 'lone1', { state: 'red', value: 99 });
  const overview = async () => { const s = await c.get('/api/v1/summary'); return Object.fromEntries(s.services.map(g => [g.name, g])); };
  return { pool, app, c, id, sig, svc, sys, put, cats, src, src2, overview, service: k => c.get(`/api/v1/services/${id[k]}`), system: k => c.get(`/api/v1/systems/${id[k]}`), asked: () => { const q = queries; queries = []; return q; }, around: f => { around = f; }, close: async () => { await app.close(); await pool.close(); } };
}
module.exports = { plant, A, MIN };
