'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Store } = require('../src/store');
const { ModelManager } = require('../src/modelManager');
const { ModelRouter, joinContinuation } = require('../src/router');
const { BuildEngine, parseOutput } = require('../src/buildEngine');
const { APP, anthropicStub, openaiStub, tmpDir, modelsFor } = require('./helpers');

const env = { TEST_KEY: 'sk-test' };

const open = [];
test.after(async () => { for (const s of open) await s.close(); });

async function setup(extMode, intMode, { now, settings } = {}) {
  // Keep the caller's objects (tests mutate them to simulate outages and recovery).
  const ext = await anthropicStub(Object.assign(extMode, { calls: [], answer: extMode.answer || APP('External App') }));
  const int = await openaiStub(Object.assign(intMode, { calls: [], model: intMode.model || 'qwen', answer: intMode.answer || APP('Internal App') }));
  open.push(ext, int);
  const dir = tmpDir();
  const store = new Store(dir);
  if (settings) store.saveSettings(settings);
  const manager = new ModelManager({ models: modelsFor(ext, int), store, env, now });
  const router = new ModelRouter({ manager, store });
  const engine = new BuildEngine({ router, store });
  return { ext, int, dir, store, manager, router, engine, close: async () => { await ext.close(); await int.close(); } };
}

const project = { id: 'p1', name: 'Test', base: 'a test app' };

test('uses the external model while it has credit', async () => {
  const extMode = {}, intMode = {};
  const s = await setup(extMode, intMode);
  const r = await s.engine.start({ project, request: 'build it' });
  assert.equal(r.type, 'done');
  assert.equal(r.model.id, 'claude');
  assert.equal(extMode.calls.length, 1);
  assert.equal(intMode.calls.length, 0, 'internal model not touched while external works');
  await s.close();
});

test('credit exhausted on external -> switches to internal and still delivers a version', async () => {
  const extMode = { fail: 'billing' };
  const s = await setup(extMode, {});
  const events = [];
  const r = await s.engine.start({ project, request: 'build a shop' }, (e) => events.push(e));
  assert.equal(r.type, 'done');
  assert.equal(r.model.id, 'qwen');
  assert.match(r.html, /Internal App/);
  const sw = events.find((e) => e.type === 'switch');
  assert.ok(sw, 'a switch event is emitted');
  assert.equal(sw.from, 'claude');
  assert.equal(sw.to, 'qwen');
  assert.equal(sw.reason, 'billing');
  // logged for the Control Center
  assert.equal(s.store.tail('switches')[0].reason, 'billing');
  // external parked for the billing cooldown, so the next build goes straight to internal
  const st = s.manager.snapshot().find((m) => m.id === 'claude');
  assert.equal(st.usable, false);
  assert.equal(st.reason, 'billing');
  await s.engine.start({ project, request: 'add a cart' });
  assert.equal(extMode.calls.length, 1, 'second build did not waste a call on the exhausted external model');
  assert.equal(s.store.getProject('local', 'p1').versions.length, 2);
  assert.equal(s.store.getProject('local', 'p1').versions[1].model, 'Qwen');
  await s.close();
});

test('external dies mid-stream -> internal continues from the exact point, nothing lost', async () => {
  const answer = APP('Long External App');
  const s = await setup({ answer, dieAfter: 200 }, {
    answer: (body) => {
      // The internal model receives the partial text and must continue it.
      const msg = body.messages[body.messages.length - 1].content;
      const m = msg.match(/<partial>\n([\s\S]*)\n<\/partial>/);
      assert.ok(m, 'continuation prompt includes the partial text');
      return answer.slice(m[1].length); // perfect continuation
    },
  });
  const events = [];
  const r = await s.engine.start({ project, request: 'build' }, (e) => events.push(e));
  assert.equal(r.type, 'done');
  assert.equal(r.model.id, 'qwen');
  assert.equal(r.html, parseOutput(answer).html, 'joined output equals the full original answer');
  const sw = events.find((e) => e.type === 'switch');
  assert.ok(sw.keptChars >= 200, 'switch kept the partial text');
  await s.close();
});

test('joinContinuation never drops legitimately repeated markup', () => {
  const partial = '<ul>' + '<li>row</li>'.repeat(10);
  const cont = '<li>row</li>'.repeat(10) + '</ul>';
  assert.equal(joinContinuation(partial, cont), '<ul>' + '<li>row</li>'.repeat(20) + '</ul>');
  assert.equal(joinContinuation('<p>a', '```html\n</p>'), '<p>a</p>', 'strips a stray code fence');
});

test('auto resume: external is used again after the cooldown', async () => {
  let t = Date.UTC(2026, 10, 30, 10);
  const extMode = { fail: 'billing' };
  const s = await setup(extMode, {}, { now: () => t, settings: { resumeExternal: 'auto', billingCooldownMinutes: 60 } });
  let r = await s.engine.start({ project, request: 'one' });
  assert.equal(r.model.id, 'qwen');
  extMode.fail = null; // credit topped up
  t += 30 * 60000;
  r = await s.engine.start({ project, request: 'two' });
  assert.equal(r.model.id, 'qwen', 'still cooling after 30 min');
  t += 31 * 60000;
  r = await s.engine.start({ project, request: 'three' });
  assert.equal(r.model.id, 'claude', 'back on external after the cooldown');
  await s.close();
});

test('manual resume: external stays parked until the admin resumes it', async () => {
  let t = Date.UTC(2026, 10, 30, 10);
  const extMode = { fail: 'billing' };
  const s = await setup(extMode, {}, { now: () => t, settings: { resumeExternal: 'manual', billingCooldownMinutes: 60 } });
  await s.engine.start({ project, request: 'one' });
  extMode.fail = null;
  t += 3 * 3600000;
  let r = await s.engine.start({ project, request: 'two' });
  assert.equal(r.model.id, 'qwen', 'manual mode ignores the cooldown');
  assert.equal(s.manager.snapshot().find((m) => m.id === 'claude').needsManualResume, true);
  s.manager.resume('claude');
  r = await s.engine.start({ project, request: 'three' });
  assert.equal(r.model.id, 'claude');
  await s.close();
});

test('every model down -> job fails safely, versions untouched, partial kept, resume finishes it', async () => {
  const answer = APP('Resumable App');
  const extMode = { answer, dieAfter: 160 };
  const intMode = { fail: 'down' };
  const s = await setup(extMode, intMode);
  // seed one existing version
  s.engine.ensureProject(project, '<!DOCTYPE html><html><body>v1</body></html>');
  const r = await s.engine.start({ project, request: 'big change' });
  assert.equal(r.type, 'error');
  assert.equal(r.resumable, true);
  assert.ok(r.keptChars >= 160, 'partial output kept');
  const pr = s.store.getProject('local', 'p1');
  assert.equal(pr.versions.length, 1, 'existing version not touched');
  assert.equal(s.store.getVersion('local', 'p1', 1), '<!DOCTYPE html><html><body>v1</body></html>');
  const job = s.store.getJob(r.jobId);
  assert.equal(job.status, 'failed');
  // service comes back: internal model up, continues from the checkpoint
  intMode.fail = null;
  intMode.answer = (body) => {
    const m = body.messages[body.messages.length - 1].content.match(/<partial>\n([\s\S]*)\n<\/partial>/);
    return answer.slice(m[1].length);
  };
  s.manager.get('qwen').state.cooldownUntil = 0;
  const r2 = await s.engine.resume(r.jobId);
  assert.equal(r2.type, 'done');
  assert.equal(r2.version, 2);
  assert.equal(r2.html, parseOutput(answer).html);
  await s.close();
});

test('rebuilding from scratch needs explicit confirmation', async () => {
  const s = await setup({}, {});
  await s.engine.start({ project, request: 'v1' });
  await assert.rejects(s.engine.start({ project, request: 'start over', rebuild: true }), /confirmation/);
  const r = await s.engine.start({ project, request: 'start over', rebuild: true, confirmRebuild: true });
  assert.equal(r.type, 'done');
  assert.equal(s.store.getProject('local', 'p1').versions.length, 2, 'old version kept after rebuild');
  await s.close();
});

test('server restart marks running jobs as interrupted and resumable', async () => {
  const s = await setup({}, {});
  s.store.saveJob({ id: 'jcrash', projectId: 'p1', status: 'running', partial: 'Name: X\n<!DOCTYPE html><html>', prompt: 'p', models: [], switches: [], created: Date.now() });
  new BuildEngine({ router: s.router, store: s.store });
  assert.equal(s.store.getJob('jcrash').status, 'interrupted');
  await s.close();
});

test('health check: detects internal server down, up, and wrong model loaded', async () => {
  const intMode = { fail: 'down' };
  const s = await setup({}, intMode);
  let st = await s.manager.check('qwen');
  assert.equal(st.status, 'down');
  intMode.fail = null;
  st = await s.manager.check('qwen');
  assert.equal(st.status, 'up');
  intMode.model = 'some-other-model';
  st = await s.manager.check('qwen');
  assert.equal(st.status, 'down');
  assert.match(st.message, /not loaded/);
  await s.close();
});

test('cost estimate and metrics are recorded per model', async () => {
  const s = await setup({}, {});
  await s.engine.start({ project, request: 'x' });
  const m = s.manager.snapshot().find((x) => x.id === 'claude').metrics;
  assert.equal(m.tasks, 1);
  assert.equal(m.costUSD, +((100 * 3 + 50 * 15) / 1e6).toFixed(4));
  assert.ok(fs.existsSync(s.store.p('metrics.json')));
  await s.close();
});
