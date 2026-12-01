'use strict';
// Agent API (Code Live contract). Models and the external worker are protocol stand-ins.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');
const { listen } = require('./helpers');
const { splitHtml, combineFiles } = require('../src/files');

const APPHTML = (t) => `Name: ${t}\nSummary: built ${t}\n<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${t}</title><style>h1{color:#6d28d9}</style></head><body><h1>${t}</h1><button id="b">+</button><script>document.getElementById("b").onclick=()=>{}</script></body></html>`;

test('files: one HTML file <-> index.html + styles.css + app.js, round trip keeps the app', () => {
  const html = '<!DOCTYPE html><html><head><style>a{b:c}</style></head><body><p>x</p><script>let a=1</script><script>a++</script><script type="application/json">{"k":1}</script></body></html>';
  const f = splitHtml(html);
  assert.equal(f['styles.css'], 'a{b:c}'); assert.match(f['app.js'], /let a=1[\s\S]*a\+\+/);
  assert.match(f['index.html'], /<link rel="stylesheet" href="styles.css">/); assert.match(f['index.html'], /<script src="app.js"><\/script>/);
  assert.match(f['index.html'], /application\/json/, 'data scripts stay in place');
  const back = combineFiles(f);
  assert.match(back, /<style>\na\{b:c\}\n<\/style>/); assert.match(back, /<script>\nlet a=1\n;\na\+\+\n<\/script>/); assert.ok(!/src="app.js"/.test(back));
});

test('agent API: session required, capabilities and policy, build returns verified files + test result, workspace edits are the base, ownership', async () => {
  const prompts = [];
  const s = await startServer({ extMode: { fail: 'billing' }, intMode: { answer: (b) => { prompts.push(b.messages[b.messages.length - 1].content); return APPHTML('متجر'); } } });
  try {
    const anon = s.client();
    assert.equal((await anon.get('/api/agent/capabilities')).status, 401);
    assert.equal((await anon.post('/api/agent/build', { projectId: 'p1', prompt: 'x', files: {} })).status, 401);
    const c = s.client(); await c.signup('agent@x.test');
    const cap = (await c.get('/api/agent/capabilities')).data;
    assert.deepEqual(cap.capabilities, ['files.read', 'files.create', 'files.update', 'build.run', 'tests.run', 'preview.refresh']);
    assert.equal(cap.policy.requireApprovalForProductionDeploy, true); assert.equal(cap.executionReady, true); assert.equal(cap.worker, 'internal');
    // validation
    assert.equal((await c.post('/api/agent/build', { projectId: 'p1', prompt: '', files: {} })).status, 400);
    assert.equal((await c.post('/api/agent/build', { projectId: 'p1', prompt: 'x', files: { '../etc/passwd': 'x' } })).status, 400);
    assert.equal((await c.post('/api/agent/build', { projectId: 'p1', prompt: 'x', files: [] })).status, 400);
    // build
    const r = await c.post('/api/agent/build', { projectId: 'p1', prompt: 'متجر ورد', files: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(Object.keys(r.data.files).sort(), ['app.js', 'index.html', 'styles.css']);
    assert.equal(typeof r.data.testsPassed, 'boolean'); assert.equal(r.data.testsPassed, true);
    assert.equal(r.data.version, 1); assert.equal(r.data.worker, 'internal');
    // the user edits styles.css in the workspace and asks for a change: the edit becomes the base
    const files = { ...r.data.files, 'styles.css': 'h1{color:#16a34a}' };
    const r2 = await c.post('/api/agent/build', { projectId: 'p1', prompt: 'أضف تذييل', files });
    assert.equal(r2.status, 200);
    assert.match(prompts[prompts.length - 1], /#16a34a/, 'the model got the edited CSS');
    const pr = (await c.get('/api/projects/p1')).data;
    assert.equal(pr.versions, 3, 'v1 build, v2 workspace edit, v3 change');
    // another user using the same project id works in their own space; the first user's project is untouched
    const d = s.client(); await d.signup('other@x.test');
    const r3 = await d.post('/api/agent/build', { projectId: 'p1', prompt: 'شيء آخر', files: {} });
    assert.equal(r3.data.version, 1);
    assert.equal((await c.get("/api/projects/p1")).data.versions, 3);
    // audit log
    const ev = s.app.auth.security(50).map((e) => e.event);
    assert.ok(ev.includes('agent_build_started') && ev.includes('agent_build_done'));
  } finally { await s.close(); }
});

test('agent API: no model can run -> an error, never a success', async () => {
  const s = await startServer({ extMode: { fail: 'billing' }, intMode: { fail: '500' } });
  try {
    const c = s.client(); await c.signup('down@x.test');
    const r = await c.post('/api/agent/build', { projectId: 'p9', prompt: 'متجر', files: {} });
    assert.ok(r.status >= 500, String(r.status)); assert.match(r.data.error, /لم يتم تنفيذ البناء فعلياً/);
    assert.equal(r.data.files, undefined); assert.equal(r.data.testsPassed, undefined);
    assert.ok(s.app.auth.security(20).some((e) => e.event === 'agent_build_failed'));
  } finally { await s.close(); }
});

test('agent API: external worker at AGENT_WORKER_URL gets the package contract (token, capabilities, policy); invalid answers are refused', async () => {
  const seen = []; let mode = 'ok';
  const w = await listen(async (req, res) => {
    let b = ''; for await (const x of req) b += x; const j = JSON.parse(b); seen.push({ auth: req.headers.authorization, url: req.url, body: j });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mode === 'ok' ? { message: 'تم من العامل', testsPassed: true, files: { 'index.html': '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>عامل</h1></body></html>', 'styles.css': 'h1{color:red}' } } : { message: 'done' }));
  });
  const s = await startServer({});
  try {
    s.app.agent.env = { AGENT_WORKER_URL: w.url, AGENT_WORKER_TOKEN: 'secret-token' };
    const c = s.client(); await c.signup('w@x.test');
    assert.equal((await c.get('/api/agent/capabilities')).data.worker, 'external');
    const r = await c.post('/api/agent/build', { projectId: 'pw', prompt: 'ابنِ', files: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(seen[0].url, '/v1/build'); assert.equal(seen[0].auth, 'Bearer secret-token');
    assert.equal(seen[0].body.policy.noSecretExposure, true); assert.ok(seen[0].body.capabilities.includes('tests.run'));
    assert.ok(!JSON.stringify(r.data).includes('secret-token'), 'the token never reaches the browser');
    assert.equal(r.data.testsPassed, true); assert.equal(r.data.version, 1);
    const v = (await c.get('/api/projects/pw/versions/1')).data;
    assert.match(v, /<style>\nh1\{color:red\}\n<\/style>/, 'snapshot stored as one HTML file');
    mode = 'bad';
    const bad = await c.post('/api/agent/build', { projectId: 'pw', prompt: 'مرة أخرى', files: r.data.files });
    assert.equal(bad.status, 502); assert.match(bad.data.error, /نتيجة تحقق صالحة/);
  } finally { await s.close(); await w.close(); }
});
