'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');
const { APP, openaiStub } = require('./helpers');

test('POST /api/build streams model, switch and done events for a signed-in user', async () => {
  const s = await startServer({ extMode: { fail: 'billing' } });
  const c = s.client(); await c.signup('a@x.test');
  const r = await c.post('/api/build', { project: { id: 'web1', name: 'W', base: 'x' }, request: 'make an app', lang: 'en' });
  const types = r.data.map((e) => e.type);
  assert.ok(types.includes('job') && types.includes('switch') && types.includes('text'));
  const done = r.data.find((e) => e.type === 'done');
  assert.equal(done.model.id, 'qwen');
  assert.equal(done.version, 1);
  const v = await c.get('/api/projects/web1/versions/1');
  assert.match(v.data, /<h1>Int<\/h1>/);
  await s.close();
});

test('model events keep type "model" and carry the model type separately', async () => {
  const s = await startServer();
  const c = s.client(); await c.signup('m@x.test');
  const r = await c.post('/api/build', { project: { id: 'w9' }, request: 'x' });
  const m = r.data.find((e) => e.id === 'claude' && e.label);
  assert.equal(m.type, 'model');
  assert.equal(m.modelType, 'external');
  await s.close();
});

test('admin API: token still works, overview reports real state', async () => {
  const s = await startServer();
  assert.equal((await fetch(`${s.base}/api/admin/overview`)).status, 401);
  const res = await fetch(`${s.base}/api/admin/overview`, { headers: { authorization: 'Bearer secret' } });
  assert.equal(res.status, 200);
  const o = await res.json();
  assert.equal(o.models.length, 2);
  assert.ok(o.system.ram.totalMB > 0);
  if (!o.system.gpu.available) assert.ok(o.system.gpu.reason);
  assert.equal(o.system.inference[0].kvCacheUsage, 0.25);
  await s.close();
});

test('external model test refuses to spend credit without consent; internal test runs', async () => {
  const s = await startServer();
  const a = await s.admin();
  assert.equal((await a.post('/api/admin/models/claude/test', {})).status, 400);
  assert.equal((await a.post('/api/admin/models/qwen/test', {})).data.ok, true);
  await s.close();
});

test('routing settings: change default model and resume policy', async () => {
  const s = await startServer();
  const a = await s.admin();
  const r = await a.put('/api/admin/settings', { defaultModel: 'qwen', fallbackOrder: ['claude'], resumeExternal: 'manual' });
  assert.equal(r.data.defaultModel, 'qwen');
  const c = s.client(); await c.signup('r@x.test');
  const b = await c.post('/api/build', { project: { id: 'w2' }, request: 'x' });
  assert.equal(b.data.find((e) => e.type === 'done').model.id, 'qwen');
  assert.equal((await a.put('/api/admin/settings', { defaultModel: 'nope' })).status, 400);
  await s.close();
});

test('add and remove a model from the Control Center', async () => {
  const s = await startServer();
  const extra = await openaiStub({ calls: [], model: 'tiny', answer: APP('Tiny') });
  const a = await s.admin();
  const r = await a.post('/api/admin/models', { id: 'tiny', type: 'internal', kind: 'openai', baseUrl: `${extra.url}/v1`, model: 'tiny' });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'up');
  assert.equal((await a.post('/api/admin/models/tiny/remove')).status, 200);
  assert.equal((await a.post('/api/admin/models/claude/remove')).status, 400);
  await extra.close();
  await s.close();
});

test('static files are served with security headers; path traversal is blocked', async () => {
  const s = await startServer();
  const r = await fetch(`${s.base}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Bannaa/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.notEqual((await fetch(`${s.base}/..%2f..%2fpackage.json`)).status, 200);
  await s.close();
});
