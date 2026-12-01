#!/usr/bin/env node
// Test stand-in for the llama-server BINARY (protocol only, no model): answers /health and /v1/chat/completions.
'use strict';
const http = require('node:http');
const a = process.argv; const arg = (k) => a[a.indexOf(k) + 1];
if (a.includes('--version')) { console.log('version: 0 (fake test binary)'); process.exit(0); }
const fs = require('node:fs'); if (!fs.existsSync(arg('-m'))) { console.error('model file missing'); process.exit(1); }
const key = arg('--api-key');
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); return res.end('{"status":"ok"}'); }
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); return res.end(); }
  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: arg('--alias') || 'unnamed' }] })); }
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text = process.env.FAKE_ANSWER || 'Name: Fake\nSummary: ok.\n<!DOCTYPE html><html><body>fake llama</body></html>';
    for (let i = 0; i < text.length; i += 20) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 20) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`); res.end();
  });
}).listen(+arg('--port'), arg('--host'), () => console.log('fake llama-server listening'));
