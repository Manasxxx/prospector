#!/usr/bin/env node
'use strict';
// Mock of the Prospector backend: runs the REAL apps-script.gs in a Node vm against in-memory sheets seeded from
// test/fixtures/tracker.json and pipeline.json (synthetic data, dates relative to today in Asia/Kolkata). Nothing
// here talks to Google.
//
// CLI:   node test/mock-backend.js [--port N]      (N = 0 or omitted: random port)
//        prints "MOCK_BACKEND http://127.0.0.1:PORT". Token: test-token.
// Code:  const mb = await require('./mock-backend').start({ port: 0 }); ... mb.url ... await mb.close();
//        start() also accepts { tracker, pipeline } fixture objects (same format as the JSON files) and { tz }.
// HTTP:  POST <any path>    the web app (body = {token, action, ...}, same as the /exec URL)
//        GET  /__state      {tracker, pipeline: {id, sheet, gid, lastRow, headers, rows: [{_row, header: shown value}]},
//                            writes: [{id, sheet, op, range, values|format, locked}], opens: [spreadsheet ids]}
//        POST /__reset      re-seed from the fixtures (optional JSON body {tracker, pipeline} to seed other data)
const http = require('http');
const { createBackend } = require('./fakes');

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, CORS));
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function start({ port = 0, host = '127.0.0.1', tracker, pipeline, tz } = {}) {
  const backend = createBackend({ tracker, pipeline, tz });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (req.method === 'GET' && url.pathname === '/__state') return send(res, 200, backend.state());
      const body = req.method === 'POST' ? await readBody(req) : '';
      if (req.method === 'POST' && url.pathname === '/__reset') {
        let seed = {};
        try { seed = body.trim() ? JSON.parse(body) : {}; } catch (e) { return send(res, 400, { ok: false, error: 'Bad JSON' }); }
        backend.reset({ tracker: seed.tracker, pipeline: seed.pipeline });
        return send(res, 200, { ok: true });
      }
      if (req.method !== 'POST') return send(res, 200, 'Script function not found: doGet', 'text/html; charset=utf-8'); // like Apps Script
      return send(res, 200, backend.call(body));
    } catch (e) {
      return send(res, 500, { ok: false, error: 'Mock backend error: ' + e.message });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const url = 'http://' + host + ':' + server.address().port;
  return {
    url, server, backend,
    state: () => backend.state(),
    reset: seed => backend.reset(seed),
    close: () => new Promise(resolve => { server.close(() => resolve()); if (server.closeAllConnections) server.closeAllConnections(); })
  };
}

if (require.main === module) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) || 0 : 0;
  start({ port }).then(m => console.log('MOCK_BACKEND ' + m.url), e => { console.error(e.message); process.exit(1); });
}

module.exports = { start };
