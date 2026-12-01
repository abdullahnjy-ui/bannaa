#!/usr/bin/env node
// LIVE test against the REAL internal model served by vLLM. Run it on the GPU
// server once vLLM is up:   VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-Coder-Next npm run test:live
// It never calls an external API, so it spends no external credit.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { ModelManager } = require('../src/modelManager');
const { ModelRouter } = require('../src/router');
const { BuildEngine } = require('../src/buildEngine');
const system = require('../src/system');

const url = process.env.VLLM_URL;
const model = process.env.VLLM_MODEL;
if (!url || !model) { console.error('Set VLLM_URL (e.g. http://localhost:8000/v1) and VLLM_MODEL (e.g. Qwen/Qwen3-Coder-Next).'); process.exit(2); }

(async () => {
  const report = [];
  const step = (name, ok, info) => { report.push({ name, ok, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bannaa-live-'));
  const store = new Store(dir);
  const manager = new ModelManager({ models: [{ id: 'internal', type: 'internal', kind: 'openai', baseUrl: url, model, maxTokens: 16000 }], store });
  const router = new ModelRouter({ manager, store });
  const engine = new BuildEngine({ router, store });

  const sys = await system.snapshot([{ id: 'internal', baseUrl: url }]);
  step('GPU visible to this machine', sys.gpu.available, sys.gpu.available ? sys.gpu.gpus.map((g) => `${g.name} ${g.memUsedMB}/${g.memTotalMB} MB`).join('; ') : sys.gpu.reason);

  const st = await manager.check('internal');
  step('vLLM reachable and model loaded', st.status === 'up', st.status === 'up' ? `loaded: ${(st.loaded || []).join(', ')}` : st.message);
  if (st.status !== 'up') return finish();

  const t0 = Date.now();
  try {
    const r = await manager.get('internal').provider.stream([{ role: 'user', content: 'Reply with exactly: OK' }], { maxTokens: 16 });
    step('short completion', /ok/i.test(r.text), `${Date.now() - t0} ms, reply: ${JSON.stringify(r.text.slice(0, 40))}`);
  } catch (e) { step('short completion', false, e.message); return finish(); }

  for (const [lang, req] of [['ar', 'تطبيق قائمة مهام بسيط مع إضافة وحذف وتعليم المهمة كمنجزة'], ['en', 'A simple tip calculator with bill amount, tip percentage and number of people']]) {
    const t1 = Date.now(); let chars = 0;
    const r = await engine.start({ project: { id: `live-${lang}`, name: lang, base: req }, request: req, lang }, (e) => { if (e.type === 'text') chars = e.text.length; });
    const ok = r.type === 'done' && /<html/i.test(r.html) && /<\/html>/i.test(r.html);
    const secs = (Date.now() - t1) / 1000;
    step(`full app build (${lang})`, ok, ok ? `${secs.toFixed(1)} s, ${r.html.length} chars, ~${Math.round(chars / secs)} chars/s, saved as version ${r.version}` : `${r.kind}: ${r.message}`);
    if (ok) fs.writeFileSync(path.join(dir, `live-${lang}.html`), r.html);
  }
  finish();

  function finish() {
    const out = path.join(process.cwd(), 'live-test-report.json');
    fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), url, model, report, outputs: dir }, null, 2));
    console.log(`\nReport: ${out}\nGenerated apps (open them in a browser to judge quality): ${dir}`);
    process.exit(report.every((r) => r.ok) ? 0 : 1);
  }
})();
