// Local model manager: downloads, starts, stops and tests library models on
// Ollama or llama.cpp (and registers vLLM/SGLang servers), then plugs the running
// model into the Model Manager as an internal model. Cost rules:
//   - nothing is downloaded unless the hardware check says it fits;
//   - only one local model is kept in memory (singleModel);
//   - a model idle for idleMinutes is unloaded; it is started again on demand.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const hardware = require('./hardware');
const { evaluate } = require('./selector');
const { variant } = require('./catalog');
const { runQualityTest } = require('./qualityTest');

const DEFAULTS = { autoStart: true, idleMinutes: 15, singleModel: true, routeByComplexity: true, contextTokens: 16384, defaultVariant: null };

class LocalModels {
  // scan: tests only — replaces the real hardware scan with a given profile.
  constructor({ store, manager, log = () => {}, env = process.env, modelsDir, ollamaUrl, llamaServerBin, hfBase = 'https://huggingface.co', scan = null }) {
    this.scanOverride = scan;
    this.store = store; this.manager = manager; this.log = log; this.env = env;
    this.modelsDir = modelsDir || store.p('models');
    this.ollamaUrl = (ollamaUrl || env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.llamaBin = llamaServerBin || env.LLAMA_SERVER_BIN || 'llama-server';
    this.hfBase = hfBase.replace(/\/+$/, '');
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.file = store.p('local-models.json');
    this.state = { installed: {}, tests: {}, settings: { ...DEFAULTS }, ...store.readJSON(this.file, {}) };
    this.state.settings = { ...DEFAULTS, ...this.state.settings };
    this.downloads = new Map(); // variantId -> {status, done, total, error}
    this.procs = new Map();     // variantId -> {child, port, key, log[]}
    this.running = new Map();   // variantId -> {runtime, since, lastUsed}
    manager.onUse = (id) => { const v = id.startsWith('local-') && this.running.get(id.slice(6)); if (v) v.lastUsed = Date.now(); };
    this.timer = setInterval(() => this.reapIdle().catch(() => {}), 60000); this.timer.unref();
  }
  save() { this.store.writeJSON(this.file, { installed: this.state.installed, tests: this.state.tests, settings: this.state.settings }); }
  settings() { return this.state.settings; }
  updateSettings(p) {
    for (const k of Object.keys(DEFAULTS)) if (p[k] !== undefined) this.state.settings[k] = p[k];
    this.state.settings.idleMinutes = Math.max(1, Math.floor(+this.state.settings.idleMinutes || 15));
    this.save(); return this.state.settings;
  }

  // ---------- inventory ----------
  async hardware(force) { return this.scanOverride ? this.scanOverride() : hardware.scan({ modelsDir: this.modelsDir, ollamaUrl: this.ollamaUrl, llamaServerBin: this.llamaBin, force }); }
  async ollamaJSON(p, body) {
    const r = await fetch(this.ollamaUrl + p, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600000) } : { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`Ollama ${p}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  async refreshInstalled(hw) {
    // Ollama is the source of truth for its own models.
    if (hw.runtimes.ollama.available) {
      try {
        const tags = new Set(((await this.ollamaJSON('/api/tags')).models || []).map((m) => m.name));
        for (const [id, v] of Object.entries(this.state.installed)) if (v.runtime === 'ollama' && !tags.has(v.ref) && !tags.has(v.ref + ':latest')) delete this.state.installed[id];
        for (const vId of require('./catalog').allVariants().map((x) => x.id)) {
          const v = variant(vId); const tag = v.runtimes.ollama && v.runtimes.ollama.tag;
          if (tag && (tags.has(tag) || tags.has(tag + ':latest')) && !this.state.installed[vId]) this.state.installed[vId] = { runtime: 'ollama', ref: tag, at: Date.now() };
        }
        const ps = new Set(((await this.ollamaJSON('/api/ps')).models || []).map((m) => m.name));
        for (const [id, r] of this.running) if (r.runtime === 'ollama' && !ps.has(this.state.installed[id]?.ref) && !ps.has((this.state.installed[id]?.ref || '') + ':latest')) this.unregister(id);
      } catch { /* Ollama went away: leave state as is */ }
    }
    for (const [id, v] of Object.entries(this.state.installed)) if (v.runtime === 'llamacpp' && !(v.files || []).every((f) => fs.existsSync(f))) delete this.state.installed[id];
    this.save();
  }
  remoteEndpoints() {
    // vLLM/SGLang servers configured in models.json with a "variant" field count as installed remotely.
    return new Set([...this.manager.models.values()].filter((e) => !e.cfg.local).map((e) => e.cfg.variant).filter(Boolean));
  }
  async overview(force) {
    const hw = await this.hardware(force);
    await this.refreshInstalled(hw);
    const installed = new Map(Object.entries(this.state.installed));
    const ev = evaluate(hw, { installed, remoteGpuEndpoints: this.remoteEndpoints() });
    const snap = Object.fromEntries(this.manager.snapshot().map((m) => [m.id, m]));
    for (const r of ev.rows) {
      r.download = this.downloads.get(r.id) || null;
      const run = this.running.get(r.id);
      r.running = !!run; r.runningSince = run ? run.since : null; r.lastUsed = run ? run.lastUsed : null;
      const m = snap['local-' + r.id];
      r.metrics = m ? m.metrics : null;
      r.lastTest = this.state.tests[r.id] || null;
      r.isDefault = this.state.settings.defaultVariant === r.id;
      if (this.procs.has(r.id)) r.processLog = this.procs.get(r.id).log.slice(-5);
    }
    return { hardware: hw, settings: this.state.settings, ...ev };
  }

  // ---------- download ----------
  async download(id, { onProgress } = {}) {
    const ov = await this.overview(true);
    const row = ov.rows.find((r) => r.id === id);
    if (!row) throw Object.assign(new Error('unknown model'), { status: 404 });
    if (row.status === 'installed') return { already: true };
    if (row.status !== 'downloadable') throw Object.assign(new Error(`Not downloaded: ${row.blockers.join('; ') || row.status}`), { status: 409, code: 'not_compatible' });
    if (this.downloads.get(id)?.status === 'downloading') throw Object.assign(new Error('already downloading'), { status: 409 });
    const d = { status: 'downloading', done: 0, total: Math.round(row.sizeGB * 1e9), runtime: row.runtime, started: Date.now() };
    this.downloads.set(id, d);
    this.log('model_download_started', { detail: { id, runtime: row.runtime, sizeGB: row.sizeGB } });
    const v = variant(id);
    const job = (row.runtime === 'ollama' ? this.pullOllama(v.runtimes.ollama.tag, d, onProgress) : this.pullGguf(v.runtimes.llamacpp.hf, d, onProgress))
      .then((info) => { this.state.installed[id] = { runtime: row.runtime, at: Date.now(), ...info }; this.save(); d.status = 'done'; this.log('model_downloaded', { detail: { id } }); })
      .catch((e) => { d.status = 'failed'; d.error = e.message; this.log('model_download_failed', { detail: { id, error: e.message } }); });
    return { started: true, promise: job };
  }
  async pullOllama(tag, d, onProgress) {
    const r = await fetch(this.ollamaUrl + '/api/pull', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: tag, stream: true }) });
    if (!r.ok) throw new Error(`Ollama pull HTTP ${r.status}`);
    const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '', last = null;
    for (;;) {
      const x = await rd.read(); if (x.done) break;
      buf += dec.decode(x.value, { stream: true }); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
        const j = JSON.parse(line); last = j;
        if (j.error) throw new Error(j.error);
        if (j.total) { d.total = j.total; d.done = j.completed || 0; }
        d.phase = j.status; onProgress && onProgress(d);
      }
    }
    if (!last || last.status !== 'success') throw new Error('pull did not finish');
    return { ref: tag };
  }
  async pullGguf(hfRef, d, onProgress) {
    // hfRef = "owner/repo:QUANT". List the repo, take the .gguf file(s) of that quantization (may be split).
    const [repo, quant] = hfRef.split(':');
    const tree = await (await fetch(`${this.hfBase}/api/models/${repo}/tree/main`, { signal: AbortSignal.timeout(20000) })).json();
    const files = tree.filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path) && f.path.toLowerCase().includes(quant.toLowerCase())).sort((a, b) => a.path.localeCompare(b.path));
    if (!files.length) throw new Error(`no ${quant} .gguf file found in ${repo}`);
    d.total = files.reduce((a, f) => a + (f.size || 0), 0) || d.total;
    const dir = path.join(this.modelsDir, repo.replace('/', '__')); fs.mkdirSync(dir, { recursive: true });
    const out = [];
    for (const f of files) {
      const dest = path.join(dir, path.basename(f.path)); const part = dest + '.part';
      let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (fs.existsSync(dest) && fs.statSync(dest).size === f.size) { d.done += f.size; out.push(dest); continue; }
      const res = await fetch(`${this.hfBase}/${repo}/resolve/main/${f.path}`, { headers: have ? { range: `bytes=${have}-` } : {} });
      if (!(res.ok || res.status === 206)) throw new Error(`download ${f.path}: HTTP ${res.status}`);
      if (res.status !== 206) have = 0;
      const ws = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
      d.done += have;
      const rd = res.body.getReader();
      for (;;) { const x = await rd.read(); if (x.done) break; ws.write(x.value); d.done += x.value.length; onProgress && onProgress(d); }
      await new Promise((r) => ws.end(r));
      if (f.size && fs.statSync(part).size !== f.size) throw new Error(`size mismatch for ${f.path}`);
      fs.renameSync(part, dest); out.push(dest);
    }
    return { ref: hfRef, files: out };
  }

  // ---------- start / stop ----------
  async start(id, { reason = 'manual' } = {}) {
    const inst = this.state.installed[id];
    if (!inst) throw Object.assign(new Error('model is not installed'), { status: 409 });
    if (this.running.has(id)) return { already: true };
    if (this.state.settings.singleModel) for (const other of [...this.running.keys()]) await this.stop(other, { reason: 'single-model rule' });
    const v = variant(id);
    const hw = await this.hardware();
    let baseUrl, model, key;
    if (inst.runtime === 'ollama') {
      await this.ollamaJSON('/api/generate', { model: inst.ref, prompt: '', keep_alive: `${this.state.settings.idleMinutes}m`, options: { num_ctx: this.state.settings.contextTokens } });
      baseUrl = this.ollamaUrl + '/v1'; model = inst.ref;
    } else if (inst.runtime === 'llamacpp') {
      const port = 18000 + Math.floor(Math.random() * 1000);
      key = crypto.randomBytes(24).toString('hex');
      // --alias makes llama-server report a stable model id (the variant id) on /v1/models.
      const args = ['-m', inst.files[0], '--alias', id, '--host', '127.0.0.1', '--port', String(port), '-c', String(this.state.settings.contextTokens), '--api-key', key, '-ngl', hw.gpu.kind === 'none' ? '0' : '999'];
      const child = spawn(this.llamaBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const rec = { child, port, key, log: [] };
      const keep = (d) => { rec.log.push(...String(d).split('\n').filter(Boolean)); rec.log = rec.log.slice(-50); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      child.on('exit', (code) => { this.procs.delete(id); if (this.running.has(id)) { this.unregister(id); this.log('model_process_exited', { detail: { id, code } }); } });
      this.procs.set(id, rec);
      const deadline = Date.now() + 15 * 60000;
      for (;;) {
        if (!this.procs.has(id)) throw new Error(`llama-server exited: ${rec.log.slice(-3).join(' | ')}`);
        try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }); if (r.ok) break; } catch { /* loading */ }
        if (Date.now() > deadline) { child.kill(); throw new Error('llama-server did not become ready in 15 minutes'); }
        await new Promise((r) => setTimeout(r, 1000));
      }
      baseUrl = `http://127.0.0.1:${port}/v1`; model = id;
    } else throw new Error(`runtime ${inst.runtime} is not managed here`);
    const mid = 'local-' + id;
    if (this.manager.get(mid)) this.manager.models.delete(mid);
    this.manager.add({ id: mid, label: `${v.name} ${v.quant} (${inst.runtime})`, type: 'internal', kind: 'openai', baseUrl, model, apiKey: key, tier: v.tier, variant: id, local: true, license: v.license.name, maxTokens: 8192, timeoutMs: 1800000 }, this.env, false);
    if (!this.manager.settings.fallbackOrder.includes(mid)) this.manager.settings.fallbackOrder.push(mid);
    if (this.state.settings.defaultVariant === id && this.manager.settings.defaultModel !== mid) this.manager.settings.defaultModel = mid;
    this.manager.persistSettings();
    await this.manager.check(mid);
    this.running.set(id, { runtime: inst.runtime, since: Date.now(), lastUsed: Date.now() });
    this.log('model_started', { detail: { id, runtime: inst.runtime, reason } });
    return { started: true, modelId: mid };
  }
  unregister(id) {
    this.running.delete(id);
    const mid = 'local-' + id;
    if (this.manager.get(mid)) this.manager.models.delete(mid);
  }
  async stop(id, { reason = 'manual' } = {}) {
    const inst = this.state.installed[id];
    if (inst && inst.runtime === 'ollama') await this.ollamaJSON('/api/generate', { model: inst.ref, keep_alive: 0 }).catch(() => {});
    const p = this.procs.get(id); if (p) { p.child.kill('SIGTERM'); this.procs.delete(id); }
    const was = this.running.has(id);
    this.unregister(id);
    if (was) this.log('model_stopped', { detail: { id, reason } });
    return { stopped: was };
  }
  async reapIdle() {
    const limit = this.state.settings.idleMinutes * 60000;
    for (const [id, r] of [...this.running]) if (Date.now() - r.lastUsed > limit) await this.stop(id, { reason: `idle for ${this.state.settings.idleMinutes} min` });
  }
  setDefault(id) {
    if (!variant(id)) throw Object.assign(new Error('unknown model'), { status: 404 });
    this.state.settings.defaultVariant = id; this.save();
    if (this.running.has(id)) { this.manager.settings.defaultModel = 'local-' + id; this.manager.persistSettings(); }
    return this.state.settings;
  }

  /** Before a build: make sure a suitable local model is running (start on demand). */
  async ensureForTask(complexity, allowedTypes) {
    if (!this.state.settings.autoStart || (allowedTypes && !allowedTypes.includes('internal'))) return null;
    if ([...this.manager.models.values()].some((e) => e.cfg.type === 'internal' && !e.cfg.local && this.manager.available(e.cfg.id))) return null; // a remote GPU server already serves
    const installed = Object.keys(this.state.installed).map(variant).filter(Boolean).sort((a, b) => a.tier - b.tier || a.sizeGB - b.sizeGB);
    if (!installed.length) return null;
    const def = this.state.settings.defaultVariant && this.state.installed[this.state.settings.defaultVariant] ? variant(this.state.settings.defaultVariant) : null;
    const want = this.state.settings.routeByComplexity ? (complexity === 'simple' ? installed[0] : installed[installed.length - 1]) : (def || installed[0]);
    if (this.running.has(want.id)) return want.id;
    if (this.running.size && this.state.settings.singleModel && !this.state.settings.routeByComplexity) return [...this.running.keys()][0];
    await this.start(want.id, { reason: `on demand (${complexity} task)` });
    return want.id;
  }

  async test(id) {
    if (!this.running.has(id)) throw Object.assign(new Error('start the model before testing it'), { status: 409 });
    const e = this.manager.get('local-' + id);
    const r = await runQualityTest(e.provider);
    this.state.tests[id] = r; this.save();
    this.running.get(id).lastUsed = Date.now();
    this.log('model_quality_test', { detail: { id, score: r.score, tps: r.tokensPerSec } });
    return r;
  }
  async shutdown() { clearInterval(this.timer); for (const id of [...this.running.keys()]) await this.stop(id, { reason: 'server shutdown' }); }
}

module.exports = { LocalModels, DEFAULTS };
