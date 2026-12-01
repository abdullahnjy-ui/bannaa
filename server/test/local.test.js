'use strict';
// Phase 4 tests. The selector tests use hardware PROFILES (plus one run on this machine's real scan).
// The runtime tests use protocol stand-ins for Ollama, Hugging Face and the llama-server binary:
// they prove the download/start/stop/routing mechanics, NOT model quality.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluate } = require('../src/selector');
const hardware = require('../src/hardware');
const { runCode, runQualityTest } = require('../src/qualityTest');
const { complexityOf } = require('../src/buildEngine');
const { LocalModels } = require('../src/localModels');
const { Store } = require('../src/store');
const { ModelManager } = require('../src/modelManager');
const { listen, tmpDir } = require('./helpers');
const { startServer } = require('./client');

const RT_NONE = { ollama: { available: false }, llamacpp: { available: false }, vllm: { available: false }, sglang: { available: false }, docker: { available: false } };
const NET_OK = { huggingface: { ok: true }, ollamaRegistry: { ok: true } };
function profile({ ram, vram = 0, gpus = 0, apple = false, disk = 500, runtimes = { ...RT_NONE, ollama: { available: true } }, network = NET_OK }) {
  const g = apple ? { kind: 'apple', gpus: [{}], totalVramGB: +(ram * 0.7).toFixed(1), maxVramGB: +(ram * 0.7).toFixed(1) }
    : gpus ? { kind: 'nvidia', gpus: Array.from({ length: gpus }, () => ({ memTotalGB: vram / gpus })), totalVramGB: vram, maxVramGB: vram / gpus } : { kind: 'none', gpus: [], totalVramGB: 0, maxVramGB: 0 };
  return { os: {}, cpu: { cores: 8, flags: ['avx2'] }, ram: { totalGB: ram, availableGB: ram - 1 }, gpu: g, disk: { freeGB: disk }, runtimes, network };
}
const ids = (ev, st) => ev.rows.filter((r) => r.status === st).map((r) => r.id);

// ---------------------------------------------------------------- selector
test('selector on THIS machine (real scan): reports what blocks each model, recommends nothing it cannot run', async () => {
  const hw = await hardware.scan({ modelsDir: tmpDir(), force: true });
  const ev = evaluate(hw);
  assert.equal(ev.rows.length, 12) // 9 + 3 small/general models added in the AI Intelligence phase;
  for (const r of ev.rows) if (r.status !== 'downloadable' && r.status !== 'installed') assert.ok(r.blockers.length > 0, `${r.id} explains why`);
  if (hw.ram.totalGB < 8.2 && hw.gpu.kind === 'none') assert.equal(ev.recommendation.startWith, null);
});

test('selector: 16 GB laptop without GPU -> starts with 7B Q4 on CPU, 14B also fits, larger models refused', () => {
  const ev = evaluate(profile({ ram: 16 }));
  assert.equal(ev.recommendation.startWith.id, 'qwen2.5-coder-7b-q4');
  assert.equal(ev.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4').fit.mode, 'cpu');
  assert.ok(ids(ev, 'downloadable').includes('qwen2.5-coder-14b-q4'));
  assert.ok(ids(ev, 'incompatible').includes('qwen3-coder-30b-q4'));
  assert.ok(ids(ev, 'incompatible').includes('qwen3-coder-next-fp8'));
});

test('selector: 24 GB GPU -> 30B-A3B and 32B Q4 run on GPU; FP8 checkpoints refused', () => {
  const ev = evaluate(profile({ ram: 32, vram: 24, gpus: 1 }));
  assert.equal(ev.rows.find((r) => r.id === 'qwen3-coder-30b-q4').fit.mode, 'gpu');
  assert.equal(ev.rows.find((r) => r.id === 'qwen2.5-coder-32b-q4').fit.mode, 'gpu');
  assert.equal(ev.rows.find((r) => r.id === 'qwen3-coder-30b-fp8').status, 'incompatible');
  assert.equal(ev.recommendation.startWith.id, 'qwen2.5-coder-7b-q4', 'cheapest first');
  assert.equal(ev.recommendation.upgrade.family, 'qwen2.5-coder-32b', 'highest tier that fits');
});

test('selector: 2x80 GB -> Qwen3-Coder-Next FP8 fits with tensor parallel 2 (needs vLLM there)', () => {
  const ev = evaluate(profile({ ram: 256, vram: 160, gpus: 2, runtimes: { ...RT_NONE, vllm: { available: true } } }));
  const r = ev.rows.find((x) => x.id === 'qwen3-coder-next-fp8');
  assert.equal(r.status, 'downloadable');
  assert.equal(r.fit.tensorParallel, 2);
});

test('selector: Mac with 64 GB unified memory -> Qwen3-Coder-Next Q4 fits the Apple GPU; vLLM FP8 refused', () => {
  const ev = evaluate(profile({ ram: 96, apple: true }));
  assert.equal(ev.rows.find((r) => r.id === 'qwen3-coder-next-q4').fit.mode, 'apple');
  assert.equal(ev.rows.find((r) => r.id === 'qwen3-coder-next-fp8').status, 'incompatible');
});

test('selector: hardware fits but no runtime / no network / no disk -> "blocked" with the reason, never downloadable', () => {
  let ev = evaluate(profile({ ram: 16, runtimes: RT_NONE }));
  assert.equal(ev.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4').status, 'blocked');
  assert.equal(ev.recommendation.startWith, null);
  assert.equal(ev.recommendation.startWithIfUnblocked.id, 'qwen2.5-coder-7b-q4');
  ev = evaluate(profile({ ram: 16, network: { huggingface: { ok: false, reason: 'x' }, ollamaRegistry: { ok: false, reason: 'ENOTFOUND' } } }));
  assert.match(ev.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4').blockers.join(), /registry\.ollama\.ai unreachable/);
  ev = evaluate(profile({ ram: 16, disk: 3 }));
  assert.match(ev.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4').blockers.join(), /free disk/);
});

test('complexity: fixes and short edits are simple; new apps and long requests are complex', () => {
  assert.equal(complexityOf({ request: 'x', isFix: true, hasBase: true }), 'simple');
  assert.equal(complexityOf({ request: 'غيّر لون الزر', hasBase: true }), 'simple');
  assert.equal(complexityOf({ request: 'تطبيق متجر', hasBase: false }), 'complex');
  assert.equal(complexityOf({ request: 'x'.repeat(400), hasBase: true }), 'complex');
});

// ---------------------------------------------------------------- quality test
test('quality test executes the model\'s code against real test cases (isolated process, time limit)', async () => {
  const good = await runCode('function slugify(t){return t.toLowerCase().trim().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"")}', [['Hello World', 'hello-world'], ['---', '']]);
  assert.equal(good.results.filter((r) => r.ok).length, 2);
  const bad = await runCode('function slugify(t){return t}', [['Hello World', 'hello-world']]);
  assert.equal(bad.results[0].ok, false);
  const loop = await runCode('function slugify(t){while(true){}}', [['a', 'a']]);
  assert.match(loop.results ? loop.results[0].got : loop.error, /timed out|ERROR/i);
  const escape = await runCode('function slugify(t){return typeof process+typeof require}', [['a', 'undefinedundefined']]);
  assert.equal(escape.results[0].ok, true, 'model code has no access to process or require');
});

test('quality test scores a model end to end (stand-in that answers correctly)', async () => {
  const answers = [
    'function slugify(text){return text.toLowerCase().trim().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"")}',
    '{"type":"متجر ورد","features":["عرض الباقات","الطلب","موعد التوصيل","لوحة المتابعة"],"language":"ar"}',
    '<!DOCTYPE html><html lang="ar" dir="rtl"><body><h1>عداد الزوار</h1><button>+</button><script>1</script></body></html>',
  ];
  let i = 0;
  const r = await runQualityTest({ stream: async () => ({ text: answers[i++], timing: { tokensPerSec: 12 } }) });
  assert.equal(r.score, 100);
  assert.equal(r.tokensPerSec, 12);
});

// ---------------------------------------------------------------- runtimes (protocol stand-ins)
async function ollamaStandIn() {
  const st = { models: new Set(), loaded: new Set(), pulls: 0, chats: [] };
  const srv = await listen(async (req, res) => {
    let b = ''; for await (const c of req) b += c; const j = b ? JSON.parse(b) : {};
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return send({ version: 'stand-in' });
    if (req.url === '/api/tags') return send({ models: [...st.models].map((name) => ({ name })) });
    if (req.url === '/api/ps') return send({ models: [...st.loaded].map((name) => ({ name })) });
    if (req.url === '/api/pull') {
      st.pulls++; res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      for (const c of [0, 50, 100]) res.write(JSON.stringify({ status: 'downloading', total: 100, completed: c }) + '\n');
      st.models.add(j.model); res.end(JSON.stringify({ status: 'success' }) + '\n'); return;
    }
    if (req.url === '/api/generate') { if (j.keep_alive === 0) st.loaded.delete(j.model); else st.loaded.add(j.model); return send({ done: true }); }
    if (req.url === '/v1/models') return send({ data: [...st.models].map((id) => ({ id })) });
    if (req.url === '/v1/chat/completions') {
      st.chats.push(j.model); res.writeHead(200, { 'content-type': 'text/event-stream' });
      const t = `Name: ${j.model}\nSummary: built by ${j.model}\n<!DOCTYPE html><html><body>${j.model}</body></html>`;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 9 } })}\n\ndata: [DONE]\n\n`); return res.end();
    }
    res.writeHead(404); res.end();
  });
  return { ...srv, st };
}

function makeLocal(extra = {}) {
  const store = new Store(tmpDir());
  const manager = new ModelManager({ models: [], store, env: {} });
  const events = [];
  const local = new LocalModels({ store, manager, log: (e, o) => events.push({ e, ...o }), ...extra });
  return { store, manager, local, events };
}

test('refuses to download a model the hardware cannot run (real scan of this machine)', async () => {
  const { local } = makeLocal({ ollamaUrl: 'http://127.0.0.1:9' });
  const ov = await local.overview(true);
  const big = ov.rows.find((r) => r.id === 'qwen3-coder-next-fp8');
  await assert.rejects(local.download(big.id), (e) => e.status === 409 && /Not downloaded/.test(e.message));
  await local.shutdown();
});

test('Ollama: download with progress, start on demand, one model in memory, idle unload, routing by complexity', async () => {
  const ol = await ollamaStandIn();
  const { manager, local, events } = makeLocal({ ollamaUrl: ol.url, scan: () => profile({ ram: 32, runtimes: { ...RT_NONE, ollama: { available: true } } }) });
  try {
    const progress = [];
    const d = await local.download('qwen2.5-coder-7b-q4', { onProgress: (p) => progress.push(p.done) });
    await d.promise;
    assert.deepEqual([...new Set(progress)], [0, 50, 100], 'progress reported from 0 to 100%');
    await (await local.download('qwen2.5-coder-14b-q4')).promise;
    let ov = await local.overview();
    assert.equal(ov.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4').status, 'installed');
    // simple task -> smallest model; complex -> largest; only one loaded at a time
    assert.equal(await local.ensureForTask('simple', ['internal', 'external']), 'qwen2.5-coder-7b-q4');
    assert.deepEqual([...ol.st.loaded], ['qwen2.5-coder:7b']);
    assert.equal(manager.candidates(null, 'simple')[0], 'local-qwen2.5-coder-7b-q4');
    ov = await local.overview();
    const r7 = ov.rows.find((r) => r.id === 'qwen2.5-coder-7b-q4');
    assert.equal(r7.status, 'installed', 'a running local model stays "installed", not "remote"');
    assert.equal(r7.running, true);
    assert.equal(await local.ensureForTask('complex', ['internal']), 'qwen2.5-coder-14b-q4');
    assert.deepEqual([...ol.st.loaded], ['qwen2.5-coder:14b'], 'previous model unloaded first');
    assert.equal(manager.get('local-qwen2.5-coder-7b-q4'), undefined);
    // a real call through the provider marks the model as used
    await manager.get('local-qwen2.5-coder-14b-q4').provider.stream([{ role: 'user', content: 'x' }], {});
    // idle unload
    local.updateSettings({ idleMinutes: 1 });
    local.running.get('qwen2.5-coder-14b-q4').lastUsed = Date.now() - 2 * 60000;
    await local.reapIdle();
    assert.equal(ol.st.loaded.size, 0);
    assert.ok(events.some((e) => e.e === 'model_stopped' && /idle/.test(e.detail.reason)));
    // no internal permission -> nothing is started
    assert.equal(await local.ensureForTask('simple', ['external']), null);
  } finally { await local.shutdown(); await ol.close(); }
});

test('llama.cpp: GGUF download (split files, resumable) and a managed llama-server process with its own API key', async () => {
  const files = { 'model-q4_k_m-00001-of-00002.gguf': Buffer.alloc(3000, 1), 'model-q4_k_m-00002-of-00002.gguf': Buffer.alloc(1000, 2), 'model-q8_0.gguf': Buffer.alloc(10, 3) };
  const hf = await listen((req, res) => {
    if (req.url === '/api/models/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/tree/main') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(Object.entries(files).map(([p, b]) => ({ type: 'file', path: p, size: b.length })))); }
    const m = req.url.match(/resolve\/main\/(.+)$/); const buf = m && files[m[1]];
    if (!buf) { res.writeHead(404); return res.end(); }
    const r = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (r) { res.writeHead(206); return res.end(buf.subarray(+r[1])); }
    res.writeHead(200); res.end(buf);
  });
  const bin = path.join(__dirname, 'fixtures', 'fake-llama-server.js');
  const { manager, local, store } = makeLocal({ hfBase: hf.url, llamaServerBin: bin, scan: () => profile({ ram: 32, runtimes: { ...RT_NONE, llamacpp: { available: true } } }) });
  try {
    // simulate an interrupted earlier download of part 1
    const dir = path.join(local.modelsDir, 'Qwen__Qwen2.5-Coder-7B-Instruct-GGUF'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'model-q4_k_m-00001-of-00002.gguf.part'), files['model-q4_k_m-00001-of-00002.gguf'].subarray(0, 1200));
    const d = await local.download('qwen2.5-coder-7b-q4'); await d.promise;
    const inst = local.state.installed['qwen2.5-coder-7b-q4'];
    assert.equal(inst.files.length, 2, 'both split parts, not the Q8 file');
    assert.ok(fs.readFileSync(inst.files[0]).equals(files['model-q4_k_m-00001-of-00002.gguf']), 'resumed download is byte-identical');
    const s = await local.start('qwen2.5-coder-7b-q4');
    const e = manager.get(s.modelId);
    assert.equal(manager.snapshot().find((x) => x.id === s.modelId).status, 'up');
    assert.ok(!JSON.stringify(manager.snapshot()).includes(e.cfg.apiKey), 'per-process key never exposed');
    const r = await e.provider.stream([{ role: 'user', content: 'hi' }], {});
    assert.match(r.text, /fake llama/);
    await local.stop('qwen2.5-coder-7b-q4');
    assert.equal(manager.get(s.modelId), undefined);
    assert.ok(fs.existsSync(store.p('local-models.json')));
  } finally { await local.shutdown(); await hf.close(); }
});

test('HTTP: admin-only Internal AI Models API; download needs confirm; incompatible download refused', async () => {
  const s = await startServer();
  const u = s.client(); await u.signup('nolocal@x.test');
  assert.equal((await u.get('/api/admin/local')).status, 403);
  const a = await s.admin();
  const ov = await a.get('/api/admin/local');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.rows.length, 12) // 9 + 3 small/general models added in the AI Intelligence phase;
  assert.ok(ov.data.hardware.ram.totalGB > 0);
  assert.equal((await a.post('/api/admin/local/qwen3-coder-next-fp8/download', {})).data.code, 'confirm');
  const r = await a.post('/api/admin/local/qwen3-coder-next-fp8/download', { confirm: true });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'not_compatible');
  await s.close();
});

test('a library model on another machine (e.g. office PC with Ollama) can be registered and shows as "remote"', async () => {
  const s = await startServer();
  const a = await s.admin();
  const r = await a.post('/api/admin/models', { id: 'office-pc', type: 'internal', kind: 'openai', baseUrl: s.int.url + '/v1', model: 'qwen', variant: 'qwen2.5-coder-14b-q4' });
  assert.equal(r.status, 200);
  assert.equal(r.data.tier, 2);
  const ov = (await a.get('/api/admin/local')).data;
  assert.equal(ov.rows.find((x) => x.id === 'qwen2.5-coder-14b-q4').status, 'remote');
  assert.equal((await a.post('/api/admin/models', { id: 'bad', type: 'internal', kind: 'openai', baseUrl: 'http://x/v1', model: 'm', variant: 'nope' })).status, 400);
  await s.close();
});
