'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createApp } = require('../src/app');
const { APP, anthropicStub, openaiStub, tmpDir, modelsFor } = require('./helpers');

async function start(extMode = {}, intMode = {}) {
  const ext = await anthropicStub({ calls: [], answer: APP('Ext'), ...extMode });
  const int = await openaiStub({ calls: [], model: 'qwen', answer: APP('Int'), ...intMode });
  const app = createApp({ models: modelsFor(ext, int), dataDir: tmpDir(), webDir: path.resolve(__dirname, '..', '..', 'web'), adminToken: 'secret', env: { TEST_KEY: 'k' }, healthLoop: false });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, close: async () => { await app.close(); await ext.close(); await int.close(); } };
}

async function sse(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const txt = await res.text();
  return txt.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)));
}

test('POST /api/build streams model, switch and done events over SSE', async () => {
  const s = await start({ fail: 'billing' });
  const ev = await sse(`${s.base}/api/build`, { project: { id: 'web1', name: 'W', base: 'x' }, request: 'make an app', lang: 'en' });
  const types = ev.map((e) => e.type);
  assert.ok(types.includes('job'));
  assert.ok(types.includes('switch'));
  assert.ok(types.includes('text'));
  const done = ev.find((e) => e.type === 'done');
  assert.equal(done.model.id, 'qwen');
  assert.equal(done.version, 1);
  const v = await (await fetch(`${s.base}/api/projects/web1/versions/1`)).text();
  assert.match(v, /<h1>Int<\/h1>/);
  await s.close();
});

test('admin endpoints require the token; overview reports real state', async () => {
  const s = await start();
  assert.equal((await fetch(`${s.base}/api/admin/overview`)).status, 401);
  const res = await fetch(`${s.base}/api/admin/overview`, { headers: { authorization: 'Bearer secret' } });
  assert.equal(res.status, 200);
  const o = await res.json();
  assert.equal(o.models.length, 2);
  assert.ok(o.system.ram.totalMB > 0);
  assert.equal(typeof o.system.gpu.available, 'boolean');
  if (!o.system.gpu.available) assert.ok(o.system.gpu.reason, 'explains why GPU data is missing');
  assert.equal(o.system.inference[0].available, true, 'reads vLLM /metrics');
  assert.equal(o.system.inference[0].kvCacheUsage, 0.25);
  await s.close();
});

test('external model test refuses to spend credit without consent; internal test runs', async () => {
  const s = await start();
  const h = { authorization: 'Bearer secret', 'content-type': 'application/json' };
  let r = await fetch(`${s.base}/api/admin/models/claude/test`, { method: 'POST', headers: h, body: '{}' });
  assert.equal(r.status, 400);
  r = await (await fetch(`${s.base}/api/admin/models/qwen/test`, { method: 'POST', headers: h, body: '{}' })).json();
  assert.equal(r.ok, true);
  await s.close();
});

test('settings: change default model and resume policy', async () => {
  const s = await start();
  const h = { authorization: 'Bearer secret', 'content-type': 'application/json' };
  const r = await (await fetch(`${s.base}/api/admin/settings`, { method: 'PUT', headers: h, body: JSON.stringify({ defaultModel: 'qwen', fallbackOrder: ['claude'], resumeExternal: 'manual' }) })).json();
  assert.equal(r.defaultModel, 'qwen');
  const ev = await sse(`${s.base}/api/build`, { project: { id: 'w2' }, request: 'x' });
  assert.equal(ev.find((e) => e.type === 'done').model.id, 'qwen', 'default model honoured');
  const bad = await fetch(`${s.base}/api/admin/settings`, { method: 'PUT', headers: h, body: JSON.stringify({ defaultModel: 'nope' }) });
  assert.equal(bad.status, 400);
  await s.close();
});

test('add and remove a model from the Control Center', async () => {
  const s = await start();
  const extra = await openaiStub({ calls: [], model: 'tiny', answer: APP('Tiny') });
  const h = { authorization: 'Bearer secret', 'content-type': 'application/json' };
  let r = await fetch(`${s.base}/api/admin/models`, { method: 'POST', headers: h, body: JSON.stringify({ id: 'tiny', type: 'internal', kind: 'openai', baseUrl: `${extra.url}/v1`, model: 'tiny' }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'up');
  r = await fetch(`${s.base}/api/admin/models/tiny/remove`, { method: 'POST', headers: h });
  assert.equal(r.status, 200);
  r = await fetch(`${s.base}/api/admin/models/claude/remove`, { method: 'POST', headers: h });
  assert.equal(r.status, 400, 'config models cannot be removed from the UI');
  await extra.close();
  await s.close();
});

test('static files are served and path traversal is blocked', async () => {
  const s = await start();
  const r = await fetch(`${s.base}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Bannaa/);
  const t = await fetch(`${s.base}/..%2f..%2fpackage.json`);
  assert.notEqual(t.status, 200);
  await s.close();
});

test('model events keep type "model" and carry the model type separately', async () => {
  const s = await start();
  const ev = await sse(`${s.base}/api/build`, { project: { id: 'w9' }, request: 'x' });
  const m = ev.find((e) => e.id === 'claude' && e.label);
  assert.equal(m.type, 'model');
  assert.equal(m.modelType, 'external');
  await s.close();
});
