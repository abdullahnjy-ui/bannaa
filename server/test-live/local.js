#!/usr/bin/env node
// REAL end-to-end proof on the machine you run it on:
//   1. scans the hardware and picks the cheapest compatible model (nothing is downloaded yet);
//   2. with PULL=1 only: downloads that model through Ollama or llama.cpp;
//   3. starts it, runs the quality test (code executed against test cases, Arabic JSON, HTML);
//   4. runs the phase-3 build suite (Arabic app, English site, fix, modify, resume, switch, outage)
//      against that local model, with no external credit.
// Reports go to reports/local-<timestamp>/.
//
//   node test-live/local.js                 # scan + recommendation only
//   PULL=1 node test-live/local.js          # also download, run and test the recommended model
//   MODEL=qwen2.5-coder-14b-q4 PULL=1 ...   # choose a specific compatible variant instead
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Store } = require('../src/store');
const { ModelManager } = require('../src/modelManager');
const { LocalModels } = require('../src/localModels');

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(process.env.REPORT_DIR || path.join(__dirname, '..', 'reports'), `local-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });
const save = (name, obj) => fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj, null, 2));

(async () => {
  const dataDir = process.env.BANNAA_DATA || path.join(__dirname, '..', 'data');
  const store = new Store(dataDir);
  const manager = new ModelManager({ models: [], store: new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'bannaa-local-'))) });
  const local = new LocalModels({ store, manager, log: (e, o) => console.log(`  [${e}]`, JSON.stringify(o.detail || {})) });
  const ov = await local.overview(true);
  save('hardware.json', ov.hardware);
  save('selector.json', { recommendation: ov.recommendation, rows: ov.rows.map(({ id, status, needGB, fit, blockers, runtime }) => ({ id, status, needGB, fit, blockers, runtime })) });
  const h = ov.hardware;
  console.log(`\nHost: ${h.host} | ${h.os.distro || h.os.platform} ${h.os.arch} | CPU ${h.cpu.cores} cores ${h.cpu.flags.join(',')} | RAM ${h.ram.totalGB} GB | GPU ${h.gpu.kind === 'none' ? 'none' : h.gpu.totalVramGB + ' GB'} | disk free ${h.disk.freeGB} GB`);
  console.log(`Runtimes: ${Object.entries(h.runtimes).map(([k, v]) => `${k}=${v.available ? 'yes' : 'no'}`).join(' ')} | network: HF=${h.network.huggingface.ok} Ollama=${h.network.ollamaRegistry.ok}\n`);
  for (const r of ov.rows) console.log(`  ${r.status.padEnd(12)} ${r.id.padEnd(24)} need ≈${String(r.needGB).padStart(4)} GB  ${r.fit.fits ? r.fit.mode + '/' + r.fit.speed : ''} ${r.blockers.join(' | ')}`);
  console.log(`\n${ov.recommendation.summary}`);

  const pick = process.env.MODEL ? ov.rows.find((r) => r.id === process.env.MODEL) : ov.recommendation.startWith;
  if (!pick) {
    const u = ov.recommendation.startWithIfUnblocked;
    console.log(u ? `Cheapest model this hardware allows: ${u.id}. Blocked by: ${u.blockers.join('; ')}` : 'No library model fits this machine. Use a bigger machine or a GPU server (see deploy/LOCAL-MODELS.md).');
    save('result.json', { proved: false, reason: u ? 'blocked' : 'no compatible model', blockers: u ? u.blockers : [] });
    return finish(false);
  }
  if (!['installed', 'downloadable'].includes(pick.status)) { console.log(`${pick.id} is ${pick.status}: ${pick.blockers.join('; ')}`); save('result.json', { proved: false, reason: pick.status }); return finish(false); }
  if (pick.status === 'downloadable') {
    if (process.env.PULL !== '1') { console.log(`\nRecommended: ${pick.id} (${pick.sizeGB} GB via ${pick.runtime}). Re-run with PULL=1 to download and test it.`); save('result.json', { proved: false, reason: 'download not authorised (set PULL=1)', recommended: pick.id }); return finish(false); }
    console.log(`\nDownloading ${pick.id} (${pick.sizeGB} GB) via ${pick.runtime}...`);
    let last = 0;
    const d = await local.download(pick.id, { onProgress: (p) => { const pc = p.total ? Math.floor((p.done / p.total) * 100) : 0; if (pc >= last + 5) { last = pc; process.stdout.write(` ${pc}%`); } } });
    await d.promise;
    if (local.downloads.get(pick.id)?.status !== 'done') { console.log(`\nDownload failed: ${local.downloads.get(pick.id)?.error}`); save('result.json', { proved: false, reason: 'download failed' }); return finish(false); }
    console.log(' done');
  }
  console.log(`Starting ${pick.id}...`);
  const t0 = Date.now();
  const started = await local.start(pick.id, { reason: 'live test' });
  console.log(`  ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const cfg = manager.get(started.modelId).cfg;
  console.log('Quality test...');
  const q = await local.test(pick.id);
  save('quality.json', q);
  console.log(`  score ${q.score}/100, ${q.tokensPerSec} tok/s: ${q.results.map((r) => `${r.id}=${Math.round(r.score * 100)}`).join(' ')}`);

  console.log('\nBuild suite (phase 3) on this local model...');
  const env = { ...process.env, VLLM_URL: cfg.baseUrl, VLLM_MODEL: cfg.model, REPORT_DIR: OUT, MAX_TOKENS: process.env.MAX_TOKENS || '8192' };
  if (cfg.apiKey) env.VLLM_API_KEY = cfg.apiKey;
  const r = spawnSync(process.execPath, [path.join(__dirname, 'phase3.js')], { env, stdio: 'inherit' });
  await local.stop(pick.id, { reason: 'live test finished' });
  const proved = r.status === 0;
  save('result.json', { proved, model: pick.id, runtime: pick.runtime, quality: q.score, tokensPerSec: q.tokensPerSec, buildSuitePassed: proved });
  finish(proved);

  function finish(ok) {
    console.log(`\nReport folder: ${OUT}\n${ok ? 'PROVED: a real app was built on a real internal model with no external credit.' : 'NOT proved yet.'}`);
    local.shutdown().finally(() => process.exit(ok ? 0 : 1));
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
