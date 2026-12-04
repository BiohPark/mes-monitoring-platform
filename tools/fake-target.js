'use strict';
// Synthetic target (pack A): a fake application endpoint whose behaviour can be switched for tests and demos.
// GET /health -> {"status":"UP","queue":n}; POST /__mode {"mode": ok|down500|slow|cond|badjson|big|auth|hang}
const http = require('node:http');

function createFakeTarget() {
  let mode = 'ok'; let queue = 5; let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/__mode' && req.method === 'POST') {
      let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { const j = JSON.parse(b || '{}'); if (j.mode) mode = j.mode; if (j.queue != null) queue = j.queue; res.end('{}'); });
      return;
    }
    hits++;
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    switch (mode) {
      case 'down500': return send(500, '{"status":"DOWN"}');
      case 'cond': return send(200, JSON.stringify({ status: 'DEGRADED', queue }));
      case 'badjson': return send(200, '<html>not json</html>', 'text/html');
      case 'big': return send(200, JSON.stringify({ status: 'UP', queue, pad: 'x'.repeat(2 * 1048576) }));
      case 'auth': return send(401, '{}');
      case 'hang': return undefined;   // never answers
      case 'slow': return setTimeout(() => send(200, JSON.stringify({ status: 'UP', queue })), 3000);
      default: return send(200, JSON.stringify({ status: 'UP', queue }));
    }
  });
  return {
    server, get hits() { return hits; },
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
