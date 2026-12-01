#!/usr/bin/env node
// Bannaa GPU agent: runs ON the GPU server and reports real readings (nvidia-smi,
// CPU, RAM, disk) to the Bannaa Control Center. Read-only, token-protected, no dependencies.
//   GPU_AGENT_TOKEN=<long random> node server/gpu-agent/agent.js     (port 9400)
'use strict';
const http = require('node:http');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { gpu } = require('../src/system');

const token = process.env.GPU_AGENT_TOKEN || '';
if (token.length < 16) { console.error('Set GPU_AGENT_TOKEN to a random string of at least 16 characters.'); process.exit(1); }
const port = +(process.env.PORT || 9400);
const host = process.env.HOST || '0.0.0.0';

function disk(path) {
  return new Promise((resolve) => execFile('df', ['-Pk', path], { timeout: 4000 }, (err, out) => {
    if (err) return resolve(null);
    const p = out.trim().split('\n').pop().split(/\s+/);
    resolve({ path, totalGB: Math.round(+p[1] / 1048576), freeGB: Math.round(+p[3] / 1048576) });
  }));
}
function authed(req) {
  const h = String(req.headers.authorization || '');
  const a = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : ''), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
http.createServer(async (req, res) => {
  if (req.url !== '/gpu' || req.method !== 'GET') { res.writeHead(404); return res.end(); }
  if (!authed(req)) { res.writeHead(401); return res.end(); }
  const cpus = os.cpus();
  const body = {
    at: new Date().toISOString(), host: os.hostname(),
    gpu: await gpu(),
    cpu: { cores: cpus.length, model: cpus[0] ? cpus[0].model : null, load1: os.loadavg()[0], load5: os.loadavg()[1] },
    ram: { totalMB: Math.round(os.totalmem() / 1048576), freeMB: Math.round(os.freemem() / 1048576) },
    disk: await disk(process.env.MODEL_DIR || '/'),
  };
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}).listen(port, host, () => console.log(`Bannaa GPU agent on ${host}:${port}`));
