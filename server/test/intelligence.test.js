'use strict';
// Bannaa AI Intelligence tests: model library (licenses, versions, update, rollback, removal),
// experience memory, AI Core pipeline, self-development sandbox.
// Models, Ollama, the Ollama registry and Hugging Face are PROTOCOL STAND-INS here: these tests prove
// the mechanics (routing, storage, safety rules), not the quality of any real model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { evaluate } = require('../src/selector');
const { MODELS, allVariants } = require('../src/catalog');
const { LocalModels } = require('../src/localModels');
const { Store } = require('../src/store');
const { ModelManager } = require('../src/modelManager');
const { Auth } = require('../src/auth');
const { Memory, normalize } = require('../src/memory');
const { reviewHtml, analyzeHeuristic } = require('../src/core');
const { SelfDev } = require('../src/selfDev');
const { createApp } = require('../src/app');
const { listen, tmpDir, anthropicStub, openaiStub, APP } = require('./helpers');
const { Client, ADMIN } = require('./client');

const RT_NONE = { ollama: { available: false }, llamacpp: { available: false }, vllm: { available: false }, sglang: { available: false }, docker: { available: false } };
const hw = ({ ram, runtimes = { ...RT_NONE, ollama: { available: true } }, disk = 500 }) => ({ os: {}, cpu: { cores: 4, flags: ['avx2'] }, ram: { totalGB: ram, availableGB: ram - 1 }, gpu: { kind: 'none', gpus: [], totalVramGB: 0, maxVramGB: 0 }, disk: { freeGB: disk }, runtimes, network: { huggingface: { ok: true }, ollamaRegistry: { ok: true } } });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------- library
test('library: every model has a commercial-use license and task roles; small models cover low-memory machines', () => {
  for (const v of allVariants()) {
    assert.ok(v.license && v.license.name && v.license.url, `${v.id} records its license`);
    assert.equal(v.license.commercial, true, `${v.id} allows commercial use`);
    assert.ok(v.roles.length > 0, `${v.id} has roles`);
  }
  const ev8 = evaluate(hw({ ram: 8 }));
  assert.equal(ev8.rows.find((r) => r.id === 'qwen2.5-coder-1.5b-q4').status, 'downloadable', '1.5B fits an 8 GB CPU machine');
  assert.equal(ev8.recommendation.startWith.id, 'qwen2.5-coder-1.5b-q4', 'on 8 GB the small coder is the start');
  assert.equal(evaluate(hw({ ram: 16 })).recommendation.startWith.id, 'qwen2.5-coder-7b-q4', 'light models are not recommended when a bigger one fits');
  const roles = new Set(allVariants().flatMap((v) => v.roles));
  for (const r of ['requirements', 'ui', 'db', 'code', 'fix', 'docs']) assert.ok(roles.has(r), `some model covers ${r}`);
});

/** Ollama + its registry, enough to test versions: each pull installs the manifest the registry serves now. */
async function ollamaWithRegistry() {
  const st = { models: new Map(), loaded: new Set(), pulls: 0, manifest: 'manifest-v1', copies: [], deletes: [] };
  const srv = await listen(async (req, res) => {
    let b = ''; for await (const c of req) b += c; const j = b ? JSON.parse(b) : {};
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/v2/library/')) { res.writeHead(200); return res.end(st.manifest); }
    if (req.url === '/api/version') return send({ version: 'stand-in' });
    if (req.url === '/api/tags') return send({ models: [...st.models].map(([name, m]) => ({ name, digest: m.digest, size: m.size })) });
    if (req.url === '/api/ps') return send({ models: [...st.loaded].map((name) => ({ name, size: 2e9, size_vram: 0 })) });
    if (req.url === '/api/pull') {
      st.pulls++; res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ status: 'downloading', total: 100, completed: 100 }) + '\n');
      st.models.set(j.model, { digest: sha(st.manifest), size: 986e6 }); res.end(JSON.stringify({ status: 'success' }) + '\n'); return;
    }
    if (req.url === '/api/copy') { st.copies.push(j); st.models.set(j.destination, { ...st.models.get(j.source) }); return send({}); }
    if (req.url === '/api/delete') { st.deletes.push(j.model); st.models.delete(j.model); return send({}); }
    if (req.url === '/api/generate') { if (j.keep_alive === 0) st.loaded.delete(j.model); else st.loaded.add(j.model); return send({ done: true }); }
    if (req.url === '/v1/models') return send({ data: [...st.models.keys()].map((id) => ({ id })) });
    res.writeHead(404); res.end();
  });
  return { ...srv, st };
}
function makeLocal(extra) {
  const store = new Store(tmpDir());
  const manager = new ModelManager({ models: [], store, env: {} });
  const events = [];
  const local = new LocalModels({ store, manager, log: (e, o) => events.push({ e, ...o }), ...extra });
  return { store, manager, local, events };
}

test('library (Ollama): records version, source and license; restart from saved files without downloading; update keeps the old version; rollback; remove', async () => {
  const ol = await ollamaWithRegistry();
  const { local, events } = makeLocal({ ollamaUrl: ol.url, ollamaRegistry: ol.url, scan: () => hw({ ram: 8 }) });
  const id = 'qwen2.5-coder-1.5b-q4';
  try {
    await (await local.download(id)).promise;
    let row = (await local.overview()).rows.find((r) => r.id === id);
    assert.equal(row.status, 'installed');
    assert.equal(row.record.version, sha('manifest-v1'));
    assert.equal(row.record.license, 'Apache-2.0');
    assert.equal(row.record.commercial, true);
    assert.match(row.record.source, /library\/qwen2\.5-coder:1\.5b$/);
    assert.equal(local.storage().perModel[id].current, 986e6);
    // stop, then start again: no second download
    await local.start(id); await local.stop(id); await local.start(id);
    assert.equal(ol.st.pulls, 1, 'started again from the saved model, no new download');
    // check for updates: same version -> nothing to do
    assert.equal((await local.checkUpdates())[id].available, false);
    assert.equal((await local.update(id)).upToDate, true);
    // the registry publishes a new version
    ol.st.manifest = 'manifest-v2';
    assert.equal((await local.checkUpdates())[id].available, true);
    const up = await local.update(id);
    assert.equal(up.to, sha('manifest-v2'));
    assert.equal(ol.st.pulls, 2);
    assert.ok(ol.st.models.has(`bannaa-prev/${id}:${sha('manifest-v1').slice(0, 12)}`), 'old version kept under a backup tag');
    assert.ok(local.running.has(id), 'a running model is restarted after the update');
    row = (await local.overview()).rows.find((r) => r.id === id);
    assert.equal(row.previousVersions.length, 1);
    // rollback to v1
    const rb = await local.rollback(id);
    assert.equal(rb.to, sha('manifest-v1'));
    assert.equal(ol.st.models.get('qwen2.5-coder:1.5b').digest, sha('manifest-v1'), 'the main tag points at the old version again');
    assert.equal(local.state.history[id][0].version, sha('manifest-v2'), 'the newer version is kept, so the rollback can be undone');
    // remove deletes current and previous versions
    await local.remove(id);
    assert.equal(local.state.installed[id], undefined);
    assert.ok(ol.st.deletes.includes('qwen2.5-coder:1.5b'));
    assert.ok(events.some((e) => e.e === 'model_removed'));
  } finally { await local.shutdown(); await ol.close(); }
});

test('library (Hugging Face GGUF): pinned revisions in separate folders; update and rollback switch files; remove deletes them', async () => {
  const repo = 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF';
  const st = { sha: 'aaaa1111bbbb2222', content: { aaaa1111bbbb2222: 'GGUF-v1', cccc3333dddd4444: 'GGUF-v2-bigger' } };
  const hf = await listen((req, res) => {
    if (req.url === `/api/models/${repo}`) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ sha: st.sha })); }
    const t = req.url.match(/\/api\/models\/.+\/tree\/(\w+)$/);
    if (t) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify([{ type: 'file', path: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', size: st.content[t[1]].length }])); }
    const r = req.url.match(/\/resolve\/(\w+)\//);
    if (r) { res.writeHead(200); return res.end(st.content[r[1]]); }
    res.writeHead(404); res.end();
  });
  const { local } = makeLocal({ hfBase: hf.url, scan: () => hw({ ram: 8, runtimes: { ...RT_NONE, llamacpp: { available: true } } }) });
  const id = 'qwen2.5-coder-1.5b-q4';
  try {
    await (await local.download(id)).promise;
    const v1 = local.state.installed[id];
    assert.equal(v1.version, 'aaaa1111bbbb2222');
    assert.equal(fs.readFileSync(v1.files[0], 'utf8'), 'GGUF-v1');
    assert.match(v1.files[0], /aaaa1111bbbb/, 'folder per revision');
    st.sha = 'cccc3333dddd4444';
    await local.update(id);
    const v2 = local.state.installed[id];
    assert.equal(fs.readFileSync(v2.files[0], 'utf8'), 'GGUF-v2-bigger');
    assert.ok(fs.existsSync(v1.files[0]), 'previous version files are kept');
    await local.rollback(id);
    assert.equal(local.state.installed[id].files[0], v1.files[0]);
    await local.remove(id);
    assert.ok(!fs.existsSync(v1.files[0]) && !fs.existsSync(v2.files[0]), 'all versions deleted');
  } finally { await local.shutdown(); await hf.close(); }
});

test('library: a model whose license does not allow commercial use is not downloaded unless the admin allows it', async () => {
  const fam = MODELS.find((m) => m.family === 'qwen2.5-coder-1.5b');
  const saved = fam.license;
  fam.license = { name: 'Research-only', commercial: false, url: 'https://example.invalid' };
  const ol = await ollamaWithRegistry();
  const { local } = makeLocal({ ollamaUrl: ol.url, ollamaRegistry: ol.url, scan: () => hw({ ram: 8 }) });
  try {
    await assert.rejects(local.download('qwen2.5-coder-1.5b-q4'), (e) => e.code === 'license');
    assert.equal(ol.st.pulls, 0);
    local.updateSettings({ allowNonCommercial: true });
    await (await local.download('qwen2.5-coder-1.5b-q4')).promise;
    assert.equal(ol.st.pulls, 1);
  } finally { fam.license = saved; await local.shutdown(); await ol.close(); }
});

// ---------------------------------------------------------------- memory
test('memory: Arabic-aware search, private to its owner (only platform items can be shared), duplicates stored once, model performance', () => {
  const auth = new Auth(tmpDir());
  const mem = new Memory({ db: auth.db });
  assert.equal(normalize('المتجرُ الجميلُ'), normalize('متجر جميل'));
  const a = mem.add({ kind: 'template', ownerId: 'u1', title: 'متجر ورد', content: '<html><body><h1>متجر الورود</h1></body></html>', searchText: 'متجر ورد مع سلة وطلبات' });
  assert.equal(mem.add({ kind: 'template', ownerId: 'u1', title: 'متجر ورد', content: '<html><body><h1>متجر الورود</h1></body></html>' }), a, 'same content stored once');
  mem.add({ kind: 'component', ownerId: 'u2', title: 'form: حجز', content: '<form>حجز موعد</form>' });
  assert.equal(mem.search('أريد متجرًا للورود', { ownerId: 'u1' })[0].id, a, 'found despite different word forms');
  assert.equal(mem.search('أريد متجرًا للورود', { ownerId: 'u2' }).length, 0, 'another user cannot see it');
  assert.equal(mem.setShared(a, true), false, "a subscriber's item cannot be shared");
  assert.equal(mem.search('متجر ورد', { ownerId: 'u2' }).length, 0, 'still private');
  const pl = mem.add({ kind: 'template', ownerId: null, title: 'متجر ورد جاهز', content: '<p>platform</p>', shared: true });
  assert.equal(mem.search('متجر ورد', { ownerId: 'u2' })[0].id, pl, 'platform items are visible to all');
  for (let i = 0; i < 4; i++) { mem.recordPerf('code', 'good', { ok: true, score: 0.9, ms: 100 }); mem.recordPerf('code', 'bad', { ok: i === 0, score: 0.3, ms: 50 }); }
  assert.equal(mem.bestFor('code', ['good', 'bad']).modelId, 'good');
  assert.equal(mem.bestFor('code', ['bad']), null, 'a model that keeps failing is not "proven"');
  auth.db.close();
});

// ---------------------------------------------------------------- review
test('review: catches what breaks an app (cut file, missing RTL, syntax errors, storage, external URLs) and passes a clean one', () => {
  const good = '<!DOCTYPE html><html lang="ar" dir="rtl"><body><h1>عداد</h1><button id="b">+</button><script>document.getElementById("b").addEventListener("click",()=>{});</script></body></html>';
  assert.equal(reviewHtml(good).ok, true);
  const bad = '<!DOCTYPE html><html><head><script src="https://cdn.x/y.js"></script></head><body><h1>عداد</h1><script>localStorage.x=1; function(</script></body>';
  const codes = reviewHtml(bad).issues.map((i) => i.code);
  for (const c of ['incomplete', 'rtl', 'syntax', 'storage', 'external']) assert.ok(codes.includes(c), c);
  assert.equal(analyzeHeuristic('أريد متجر ورد مع سلة مشتريات').type, 'store');
});

// ---------------------------------------------------------------- AI Core end to end
function coreStub(name, log) {
  let builds = 0;
  return openaiStub({
    calls: [], model: name,
    answer: (body) => {
      const p = body.messages[body.messages.length - 1].content;
      log.push({ model: name, kind: /requirements analyst/.test(p) ? 'requirements' : /UI designer/.test(p) ? 'ui' : /runtime errors appeared/.test(p) ? 'fix' : /user guide/.test(p) ? 'docs' : 'build', prompt: p });
      if (/requirements analyst/.test(p)) return '{"type":"متجر","summary":"متجر ورد","features":["عرض الباقات","سلة المشتريات","الطلب","لوحة الطلبات"],"screens":["الرئيسية","السلة"],"entities":[{"name":"Order","fields":["id","bouquet","date"]}],"language":"ar"}';
      if (/UI designer/.test(p)) return '{"style":"ناعم","layout":"بطاقات","palette":{"primary":"#c2185b","accent":"#ffb300","background":"#fff8f0","text":"#222222"}}';
      if (/user guide/.test(p)) return '- افتح المتجر\n- اختر باقة';
      if (/runtime errors appeared/.test(p)) return 'Name: متجر الورد\nSummary: أصلحت الاتجاه والتخزين.\n<!DOCTYPE html><html lang="ar" dir="rtl"><body><section id="shop"><h2>الباقات</h2>' + '<p>باقة جميلة من الورد الأحمر</p>'.repeat(10) + '</section><button id="buy">اطلب</button><script>let cart=[];document.getElementById("buy").addEventListener("click",()=>cart.push(1));</script></body></html>';
      builds++;
      // first build: broken on purpose (no RTL, uses localStorage); later builds are clean
      return builds === 1
        ? 'Name: متجر الورد\nSummary: متجر.\n<!DOCTYPE html><html lang="ar"><body><h1>متجر الورد</h1><button id="buy">اطلب</button><script>localStorage.cart="[]";</script></body></html>'
        : 'Name: متجر الزهور\nSummary: متجر.\n<!DOCTYPE html><html lang="ar" dir="rtl"><body><h1>متجر الزهور</h1><button id="b">اطلب</button><script>let c=0;document.getElementById("b").onclick=()=>c++;</script></body></html>';
    },
  });
}

test('AI Core: plans, gives each task its own internal model, reviews, fixes, learns, and reuses memory next time; external never used', async () => {
  const log = [];
  const extMode = { calls: [], answer: APP('Ext') };
  const ext = await anthropicStub(extMode);
  const an = await coreStub('analyst', log);
  const co = await coreStub('coder', log);
  const dataDir = tmpDir();
  const app = createApp({ emailVerification: 'off',
    models: [
      { id: 'claude', label: 'Claude', type: 'external', kind: 'anthropic', baseUrl: ext.url, model: 'claude-test', apiKeyEnv: 'TEST_KEY' },
      { id: 'analyst', label: 'Analyst 1.5B', type: 'internal', kind: 'openai', baseUrl: `${an.url}/v1`, model: 'analyst', variant: 'qwen2.5-1.5b-q4', tier: 0 },
      { id: 'coder', label: 'Coder 7B', type: 'internal', kind: 'openai', baseUrl: `${co.url}/v1`, model: 'coder', variant: 'qwen2.5-coder-7b-q4', tier: 1 },
    ],
    dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: { TEST_KEY: 'k' }, healthLoop: false,
    bootstrapAdmin: { ...ADMIN, name: 'Admin' }, intelligence: { coreEnabled: true, preferInternal: true },
  });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const c = new Client(base); await c.post('/api/auth/login', ADMIN);
    const r = await c.post('/api/build', { project: { id: 'flowers', name: 'ورد', base: '' }, request: 'أريد متجر ورد يعرض الباقات مع سلة مشتريات وطلب', lang: 'ar' });
    const done = r.data.find((e) => e.type === 'done');
    assert.ok(done, JSON.stringify(r.data.filter((e) => e.type === 'error')));
    assert.equal(r.data.filter((e) => e.type === 'done').length, 1, 'one final result');
    const plan = Object.fromEntries(done.core.plan.map((t) => [t.title, t]));
    const by = (role) => done.core.plan.find((t) => t.role === role);
    assert.equal(by('requirements').model, 'analyst', 'requirements -> general model');
    assert.equal(by('code').model, 'coder', 'code -> coder model');
    assert.equal(by('ui').status, 'done');
    assert.ok(Object.keys(plan).length >= 6);
    assert.equal(done.core.review.ok, true, 'review passes after the automatic fix');
    assert.equal(by('fix').status, 'done');
    assert.ok(/dir="rtl"/.test(done.html) && !/localStorage/.test(done.html), 'final app is the fixed one');
    assert.equal(done.version, 2, 'v1 = first build, v2 = fix; both kept');
    // the code model got the plan and the design
    const buildPrompt = log.find((l) => l.kind === 'build').prompt;
    assert.match(buildPrompt, /AI Core plan/); assert.match(buildPrompt, /#c2185b/); assert.match(buildPrompt, /Order\(id, bouquet, date\)/);
    assert.equal(extMode.calls.length, 0, 'no external credit used');
    // learned
    const st = app.memory.stats();
    assert.ok(st.byKind.template && st.byKind.component && st.byKind.fix && st.byKind.test && st.byKind.settings, JSON.stringify(st));
    assert.ok(app.memory.perf().some((p) => p.role === 'code' && p.modelId === 'coder'));
    // second, similar request: memory is searched first and the earlier app is offered as a reference
    const r2 = await c.post('/api/build', { project: { id: 'flowers2', name: 'ورد ٢', base: '' }, request: 'متجر ورود بسلة مشتريات', lang: 'ar' });
    const d2 = r2.data.find((e) => e.type === 'done');
    assert.ok(d2.core.memoryHits.length > 0, 'found earlier work');
    assert.match(log.filter((l) => l.kind === 'build').pop().prompt, /<reference kind="template"/);
    assert.equal(d2.core.review.ok, true);
    // the runs are recorded for the dashboard
    const intel = await c.get('/api/admin/intel');
    assert.equal(intel.status, 200);
    assert.equal(intel.data.runs.length, 2);
    assert.equal(intel.data.roles.code.modelId, 'coder');
    // internal-only switch: with external disabled the router never offers it
    await c.put('/api/admin/intel/settings', { routing: { externalEnabled: false } });
    assert.ok(!app.manager.candidates(null, null).includes('claude'));
    // a normal user cannot read the intelligence panel
    const u = new Client(base); await u.signup('user@x.test');
    assert.equal((await u.get('/api/admin/intel')).status, 403);
    assert.equal((await u.post('/api/admin/selfdev/analyze')).status, 403);
  } finally { await app.close(); await ext.close(); await an.close(); await co.close(); }
});

// ---------------------------------------------------------------- self-development
function fakeRoot() {
  const root = tmpDir();
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
  w('server/src/promptRules.json', '{\n  "rules": []\n}\n');
  w('server/src/math.js', "module.exports = { add: (a, b) => a + b };\n");
  w('server/src/auth.js', "module.exports = { role: 'user' };\n");
  w('server/test/math.test.js', "const test = require('node:test'); const assert = require('node:assert'); const { add } = require('../src/math');\ntest('adds', () => assert.equal(add(2, 3), 5));\ntest('rules file is valid JSON', () => JSON.parse(require('fs').readFileSync(__dirname + '/../src/promptRules.json', 'utf8')));\n");
  w('web/index.html', '<!DOCTYPE html><title>x</title>');
  return root;
}

test('self-development: sandbox test, approval, apply, instant rollback; failing or unapproved changes never reach the live code', async () => {
  const root = fakeRoot();
  const auth = new Auth(tmpDir());
  const sd = new SelfDev({ db: auth.db, root, dataDir: tmpDir(), testTimeoutMs: 60000 });
  const live = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  try {
    // 1. a good change: passes the sandbox, then approval, then apply, then rollback
    const p = sd.create({ title: 'add rule', changes: [{ path: 'server/src/promptRules.json', op: 'write', content: '{"rules":["Always use dir=rtl"]}\n' }], by: 'admin' });
    assert.equal(p.sensitive, false);
    assert.throws(() => sd.apply(p.id, 'admin'), /tested and approved/, 'cannot apply untested');
    assert.throws(() => sd.approve(p.id, 'admin'), /passed the sandbox/, 'cannot approve untested');
    const t = sd.test(p.id); const tested = await t.wait;
    assert.equal(tested.status, 'tested', JSON.stringify(tested.result));
    assert.equal(tested.result.candidate.pass, 2); assert.equal(tested.result.baseline.pass, 2);
    assert.equal(live('server/src/promptRules.json'), '{\n  "rules": []\n}\n', 'sandbox did not touch the live code');
    sd.approve(p.id, 'admin');
    const ap = sd.apply(p.id, 'admin');
    assert.match(live('server/src/promptRules.json'), /Always use dir=rtl/);
    assert.equal(ap.needsRestart, false, 'rules file takes effect without restart');
    sd.rollback(ap.releaseId, 'admin');
    assert.equal(live('server/src/promptRules.json'), '{\n  "rules": []\n}\n', 'rolled back');
    assert.equal(sd.get(p.id).status, 'rolled_back');
    // 2. a breaking change fails in the sandbox and cannot be approved
    const bad = sd.create({ title: 'break add', changes: [{ path: 'server/src/math.js', find: 'a + b', replace: 'a - b' }] });
    const badRes = await sd.test(bad.id).wait;
    assert.equal(badRes.status, 'failed');
    assert.ok(badRes.result.newFailures.some((f) => /adds/.test(f)));
    assert.throws(() => sd.approve(bad.id, 'admin'), /passed the sandbox/);
    assert.match(live('server/src/math.js'), /a \+ b/);
    // 3. sensitive change (accounts/permissions) needs an explicit second confirmation
    const sens = sd.create({ title: 'role', changes: [{ path: 'server/src/auth.js', find: "role: 'user'", replace: "role: 'admin'" }] });
    assert.equal(sens.sensitive, true);
    assert.ok(sens.sensitiveReasons.some((r) => /accounts/.test(r)) && sens.sensitiveReasons.some((r) => /permissions/.test(r)));
    await sd.test(sens.id).wait;
    assert.throws(() => sd.approve(sens.id, 'admin'), (e) => e.code === 'confirm_sensitive');
    sd.approve(sens.id, 'admin', { confirmSensitive: true });
    // ...and if the file changes before apply, the tested proposal is stale and refused
    fs.appendFileSync(path.join(root, 'server/src/auth.js'), '// edited by hand\n');
    assert.throws(() => sd.apply(sens.id, 'admin'), (e) => e.code === 'stale');
    // 4. forbidden paths and test removal
    for (const bp of ['server/data/bannaa.db', 'deploy/.env', '../etc/passwd', 'server/node_modules/x.js']) assert.throws(() => sd.create({ title: 'x', changes: [{ path: bp, op: 'write', content: 'x' }] }), /not allowed/);
    const drop = sd.create({ title: 'drop test', changes: [{ path: 'server/test/math.test.js', find: "test('adds', () => assert.equal(add(2, 3), 5));\n", replace: '' }] });
    assert.ok(drop.sensitiveReasons.includes('removes tests'));
    const dropRes = await sd.test(drop.id).wait;
    assert.equal(dropRes.status, 'failed', 'fewer tests than the current code is not a pass');
    assert.equal(dropRes.result.fewerTests, true);
  } finally { auth.db.close(); }
});

test('self-development: analysis turns repeated review problems into a concrete, testable proposal', () => {
  const root = fakeRoot();
  const auth = new Auth(tmpDir());
  const mem = new Memory({ db: auth.db });
  // core_runs table comes from the AI Core
  new (require('../src/core').AICore)({ db: auth.db, memory: mem, manager: {}, router: {}, engine: {}, local: null, auth });
  const ins = auth.db.prepare("INSERT INTO core_runs(id,status,plan,review,created,updated) VALUES(?, 'done', '[]', ?, ?, ?)");
  for (let i = 0; i < 6; i++) ins.run('c' + i, JSON.stringify({ issues: i < 4 ? [{ code: 'storage' }] : [] }), Date.now(), Date.now());
  const sd = new SelfDev({ db: auth.db, root, dataDir: tmpDir(), memory: mem });
  const a = sd.analyze();
  const f = a.findings.find((x) => x.id === 'review:storage');
  assert.ok(f && f.proposal, JSON.stringify(a));
  const p = sd.create({ ...f.proposal, source: 'analysis' });
  assert.match(p.changes[0].content, /localStorage/);
  auth.db.close();
});
