'use strict';
// Synthetic target (pack A): a fake application endpoint whose behaviour can be switched for tests and demos.
// GET /health -> {"status":"UP","queue":n}; POST /__mode {"mode": ok|down500|big500|slow|slow500|cond|badjson|big|nullval|textval|auth|hang|
//   gzip|br|deflate|oddenc|gzipbig|truncated|slowbody|nocontent|redirect|echo}
const http = require('node:http');
const zlib = require('node:zlib');

function createFakeTarget() {
  let mode = 'ok'; let queue = 5; let hits = 0; let lastHeaders = {}; let lastBody = ''; let lastMethod = ''; let lastUrl = ''; let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/__mode' && req.method === 'POST') {
      let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { const j = JSON.parse(b || '{}'); if (j.mode) mode = j.mode; if (j.queue != null) queue = j.queue; res.end('{}'); });
      return;
    }
    hits++; lastHeaders = { ...req.headers }; lastMethod = req.method; lastUrl = req.url;
    if (mode === 'echo') { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { lastBody = b; res.writeHead(200, { 'content-type': 'application/json', 'content-length': 2 }); res.end(req.method === 'HEAD' ? undefined : '{}'); }); return undefined; }
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    switch (mode) {
      case 'down500': return send(500, '{"status":"DOWN"}');
      case 'big500': return send(500, JSON.stringify({ status: 'DOWN', trace: 'x'.repeat(2 * 1048576) }));
      case 'nullval': return send(200, JSON.stringify({ status: 'UP', queue: null }));
      case 'textval': return send(200, JSON.stringify({ status: 'UP', queue: 'n/a' }));
      case 'cond': return send(200, JSON.stringify({ status: 'DEGRADED', queue }));
      case 'badjson': return send(200, '<html>not json</html>', 'text/html');
      case 'big': return send(200, JSON.stringify({ status: 'UP', queue, pad: 'x'.repeat(2 * 1048576) }));
      case 'auth': return send(401, '{}');
      case 'hang': return undefined;   // never answers
      case 'gzip': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'GZip' }); return res.end(zlib.gzipSync(JSON.stringify({ status: 'UP', queue })));
      case 'br': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' }); return res.end(zlib.brotliCompressSync(JSON.stringify({ status: 'UP', queue })));
      case 'deflate': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' }); return res.end(zlib.deflateSync(JSON.stringify({ status: 'UP', queue })));
      case 'oddenc': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'none' }); return res.end(JSON.stringify({ status: 'UP', queue }));   // an encoding nobody knows: the body is as it is
      case 'gzipbig': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); return res.end(zlib.gzipSync(JSON.stringify({ status: 'UP', pad: '0'.repeat(4 * 1048576) })));   // a few kB on the wire
      case 'truncated': res.writeHead(200, { 'content-type': 'application/json', 'content-length': 1000 }); res.write('{"status":"UP"'); return setTimeout(() => res.destroy(), 50);
      case 'slowbody': res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); return setTimeout(() => res.end('"UP"}'), 3000);
      case 'rawdeflate': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' }); return res.end(zlib.deflateRawSync(JSON.stringify({ status: 'UP', queue })));   // a bare deflate stream, as some servers send
      case 'badgzip': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); res.write('{"status":"UP",'); return setTimeout(() => res.end('"queue":5}'), 30);   // says gzip, is not; in two packets
      case 'gzipfit': res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); return res.end(zlib.gzipSync(JSON.stringify({ status: 'UP', pad: require('node:crypto').randomBytes(495).toString('hex') }), { level: 0 }));   // ~1 000 bytes decoded, more on the wire
      case 'nocontent': res.writeHead(204); return res.end();
      case 'redirect': if (req.url === '/moved') return send(200, '{"status":"MOVED"}'); res.writeHead(302, { location: '/moved' }); return res.end();
      case 'slow500': return setTimeout(() => send(500, '{"status":"DOWN"}'), 400);
      case 'slow': return setTimeout(() => send(200, JSON.stringify({ status: 'UP', queue })), 3000);
      default: return send(200, JSON.stringify({ status: 'UP', queue }));
    }
  });
  server.on('connection', () => { connections++; });
  return {
    server, get hits() { return hits; }, get lastHeaders() { return lastHeaders; }, get lastBody() { return lastBody; }, get lastMethod() { return lastMethod; }, get lastUrl() { return lastUrl; }, get connections() { return connections; },
    open: () => new Promise(r => server.getConnections((e, n) => r(n))),
    setMode: (m, q) => { mode = m; if (q != null) queue = q; },
    listen: (port = 0) => new Promise(r => server.listen(port, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

if (require.main === module) {
  const t = createFakeTarget();
  t.listen(Number(process.argv[2] || 18080)).then(p => console.log(JSON.stringify({ event: 'fake_target', port: p })));
}
module.exports = { createFakeTarget };
