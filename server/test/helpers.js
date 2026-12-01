// Protocol stand-ins for tests. These are NOT models: they replay the exact
// HTTP + SSE wire format of the Anthropic Messages API and of an
// OpenAI-compatible server (vLLM), with scripted answers and failures, so the
// router's switching logic can be tested without spending real credit.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP = (name) => `Name: ${name}\nSummary: built it.\n<!DOCTYPE html>\n<html><head><title>${name}</title></head><body><h1>${name}</h1>${'<p>row</p>'.repeat(30)}</body></html>`;

function chunks(s, n = 40) { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; }

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    let closed = false;
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { if (closed) return r(); closed = true; srv.closeAllConnections(); srv.close(() => r()); }) }));
  });
}

function readBody(req) { return new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); }); }

/** mode: { fail: null|'billing'|'overloaded'|'auth'|'down', dieAfter: chars|null, answer: string, calls: [] } */
async function anthropicStub(mode) {
  return listen(async (req, res) => {
    if (mode.fail === 'down') { req.socket.destroy(); return; }
    if (req.url.startsWith('/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"claude-test"}]}'); }
    const body = await readBody(req);
    mode.calls.push(body);
    if (mode.fail === 'billing') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } })); }
    if (mode.fail === 'overloaded') { res.writeHead(529, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); }
    if (mode.fail === 'auth') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const w = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
    w({ type: 'message_start', message: { usage: { input_tokens: 100 } } });
    let sent = 0;
    for (const c of chunks(mode.answer)) {
      if (mode.dieAfter != null && sent >= mode.dieAfter) {
        // Let the bytes already written reach the client, then drop the connection mid-answer.
        await new Promise((r) => setTimeout(r, 50));
        res.destroy();
        return;
      }
      w({ type: 'content_block_delta', delta: { type: 'text_delta', text: c } });
      sent += c.length;
    }
    w({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } });
    w({ type: 'message_stop' });
    res.end();
  });
}

/** mode: { fail: null|'down'|'500', model: 'qwen', answer: string|fn(body), calls: [] } */
async function openaiStub(mode) {
  return listen(async (req, res) => {
    if (mode.fail === 'down') { req.socket.destroy(); return; }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: mode.model }] })); }
    if (req.url === '/metrics') { res.writeHead(200); return res.end('vllm:num_requests_running{model_name="q"} 1.0\nvllm:num_requests_waiting{model_name="q"} 0.0\nvllm:kv_cache_usage_perc{model_name="q"} 0.25\n'); }
    const body = await readBody(req);
    mode.calls.push(body);
    if (mode.fail === '500') { res.writeHead(500); return res.end('{"error":{"message":"CUDA out of memory"}}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ans = typeof mode.answer === 'function' ? mode.answer(body) : mode.answer;
    let sent = 0;
    for (const c of chunks(ans)) {
      if (mode.stallAfter != null && sent >= mode.stallAfter) { mode.stalled = (mode.stalled || 0) + 1; return; } // keep the connection open, send nothing more
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      sent += c.length;
      if (mode.chunkDelayMs) await new Promise((r) => setTimeout(r, mode.chunkDelayMs));
    }
    if (mode.delayMs) await new Promise((r) => setTimeout(r, mode.delayMs));
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 90, completion_tokens: 40 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bannaa-test-')); }

function modelsFor(ext, int) {
  return [
    { id: 'claude', label: 'Claude', type: 'external', kind: 'anthropic', baseUrl: ext.url, model: 'claude-test', apiKeyEnv: 'TEST_KEY', pricePerMTok: { input: 3, output: 15 } },
    { id: 'qwen', label: 'Qwen', type: 'internal', kind: 'openai', baseUrl: `${int.url}/v1`, model: 'qwen' },
  ];
}

module.exports = { APP, anthropicStub, openaiStub, tmpDir, modelsFor, listen };
