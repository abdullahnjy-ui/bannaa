'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startServer } = require('./client');
const { timing } = require('../src/providers');

const open = [];
test.after(async () => { for (const s of open) await s.close().catch(() => {}); });
const start = async (o) => { const s = await startServer(o); open.push(s); return s; };

test('timing: tokens/sec comes from real usage numbers; estimated only when the server gives none', () => {
  const t = timing(1000, 1500, 3500, { input: 10, output: 400 }, 'x'.repeat(1600));
  assert.equal(t.ttftMs, 500);
  assert.equal(t.tokensPerSec, 200);
  assert.equal(t.estimated, false);
  const e = timing(0, 100, 2100, null, 'x'.repeat(800));
  assert.equal(e.estimated, true);
  assert.equal(e.tokensPerSec, 100);
  assert.equal(timing(0, 0, 50, null, '').tokensPerSec, null, 'no speed invented for calls too short to measure');
});

test('speed is recorded per model and per build, and shown in the admin overview', async () => {
  const s = await start({ extMode: { fail: 'billing' }, intMode: { delayMs: 0 } });
  const c = s.client(); await c.signup('speed@x.test');
  const r = await c.post('/api/build', { project: { id: 'sp' }, request: 'x' });
  const done = r.data.find((e) => e.type === 'done');
  assert.ok(done.timing && done.timing.outputTokens === 40, 'timing reported with the build');
  const job = (await c.get(`/api/jobs/${done.jobId}`)).data;
  assert.equal(job.calls[0].model, 'qwen');
  const o = (await (await s.admin()).get('/api/admin/overview')).data;
  const q = o.models.find((m) => m.id === 'qwen');
  assert.ok('avgTokensPerSec' in q.metrics && 'avgTtftMs' in q.metrics);
  assert.ok(q.metrics.lastTtftMs != null);
});

test('permissions: canUseInternal=false keeps a user off the GPU server; no model permission at all refuses the build', async () => {
  const s = await start();
  const u = s.client(); const me = await u.signup('gpu@x.test');
  const a = await s.admin();
  await a.put('/api/admin/settings', { defaultModel: 'qwen', fallbackOrder: ['claude'] }); // internal preferred
  await a.put(`/api/admin/users/${me.id}`, { canUseInternal: false });
  const r = await u.post('/api/build', { project: { id: 'g' }, request: 'x' });
  assert.equal(r.data.find((e) => e.type === 'done').model.id, 'claude');
  assert.equal(s.intMode.calls.length, 0, 'GPU server never called for this account');
  await a.put(`/api/admin/users/${me.id}`, { canUseExternal: false });
  const r2 = await u.post('/api/build', { project: { id: 'g' }, request: 'y' });
  assert.equal(r2.status, 403);
  assert.equal(r2.data.code, 'no_permission');
});

test('GPU agent: refuses without token, reports real readings (or the real reason there are none)', async () => {
  const agent = spawn(process.execPath, [path.join(__dirname, '..', 'gpu-agent', 'agent.js')], { env: { ...process.env, GPU_AGENT_TOKEN: 'agent-token-123456', PORT: '9477', HOST: '127.0.0.1' } });
  try {
    await new Promise((r) => agent.stdout.once('data', r));
    assert.equal((await fetch('http://127.0.0.1:9477/gpu')).status, 401);
    assert.equal((await fetch('http://127.0.0.1:9477/gpu', { headers: { authorization: 'Bearer wrong-token-000000' } })).status, 401);
    const j = await (await fetch('http://127.0.0.1:9477/gpu', { headers: { authorization: 'Bearer agent-token-123456' } })).json();
    assert.ok(j.ram.totalMB > 0 && j.cpu.cores > 0);
    assert.equal(typeof j.gpu.available, 'boolean');
    if (!j.gpu.available) assert.match(j.gpu.reason, /nvidia-smi/, 'says why, never invents GPU numbers');
  } finally { agent.kill(); }
});

test('GPU agent refuses to start with a weak token', async () => {
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'gpu-agent', 'agent.js')], { env: { ...process.env, GPU_AGENT_TOKEN: 'short' } });
  const code = await new Promise((r) => p.on('exit', r));
  assert.equal(code, 1);
});
