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

const DEFAULTS = { autoStart: true, idleMinutes: 15, singleModel: true, routeByComplexity: true, contextTokens: 16384, defaultVariant: null, allowNonCommercial: false, keepPreviousVersions: 2 };
const short = (v) => String(v || '').replace(/^sha256:/, '').slice(0, 12);

class LocalModels {
  // scan: tests only — replaces the real hardware scan with a given profile.
  constructor({ store, manager, log = () => {}, env = process.env, modelsDir, ollamaUrl, llamaServerBin, hfBase = 'https://huggingface.co', ollamaRegistry = 'https://registry.ollama.ai', scan = null }) {
    this.ollamaRegistry = ollamaRegistry.replace(/\/+$/, '');
    this.scanOverride = scan;
    this.store = store; this.manager = manager; this.log = log; this.env = env;
    this.modelsDir = modelsDir || store.p('models');
    this.ollamaUrl = (ollamaUrl || env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.llamaBin = llamaServerBin || env.LLAMA_SERVER_BIN || 'llama-server';
    this.hfBase = hfBase.replace(/\/+$/, '');
    fs.mkdirSync(this.modelsDir, { recursive: true });
    this.file = store.p('local-models.json');
    this.state = { installed: {}, tests: {}, history: {}, updates: {}, settings: { ...DEFAULTS }, ...store.readJSON(this.file, {}) };
    this.state.history = this.state.history || {}; this.state.updates = this.state.updates || {};
    this.state.settings = { ...DEFAULTS, ...this.state.settings };
    this.downloads = new Map(); // variantId -> {status, done, total, error}
    this.procs = new Map();     // variantId -> {child, port, key, log[]}
    this.running = new Map();   // variantId -> {runtime, since, lastUsed}
    manager.onUse = (id) => { const v = id.startsWith('local-') && this.running.get(id.slice(6)); if (v) v.lastUsed = Date.now(); };
    this.timer = setInterval(() => this.reapIdle().catch(() => {}), 60000); this.timer.unref();
  }
  save() { this.store.writeJSON(this.file, { installed: this.state.installed, tests: this.state.tests, history: this.state.history, updates: this.state.updates, settings: this.state.settings }); }
  settings() { return this.state.settings; }
  updateSettings(p) {
    for (const k of Object.keys(DEFAULTS)) if (p[k] !== undefined) this.state.settings[k] = p[k];
    this.state.settings.idleMinutes = Math.max(1, Math.floor(+this.state.settings.idleMinutes || 15));
    this.state.settings.keepPreviousVersions = Math.max(0, Math.min(5, Math.floor(+this.state.settings.keepPreviousVersions || 0)));
    this.state.settings.allowNonCommercial = !!this.state.settings.allowNonCommercial;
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
        const list = (await this.ollamaJSON('/api/tags')).models || [];
        const tags = new Set(list.map((m) => m.name));
        const info = new Map(list.flatMap((m) => [[m.name, m], [m.name.replace(/:latest$/, ''), m]]));
        for (const [id, v] of Object.entries(this.state.installed)) if (v.runtime === 'ollama' && !tags.has(v.ref) && !tags.has(v.ref + ':latest')) delete this.state.installed[id];
        for (const vId of require('./catalog').allVariants().map((x) => x.id)) {
          const v = variant(vId); const tag = v.runtimes.ollama && v.runtimes.ollama.tag;
          if (tag && (tags.has(tag) || tags.has(tag + ':latest')) && !this.state.installed[vId]) this.state.installed[vId] = { runtime: 'ollama', ref: tag, at: Date.now(), adopted: true, ...this.recordMeta(v, 'ollama') };
          const cur = this.state.installed[vId], t = cur && cur.runtime === 'ollama' && info.get(cur.ref);
          if (t) { cur.version = t.digest || cur.version; cur.sizeBytes = t.size || cur.sizeBytes; }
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
      const rec = this.state.installed[r.id];
      r.record = rec ? { version: rec.version || null, source: rec.source || null, license: rec.license || (r.license && r.license.name), commercial: rec.commercial !== undefined ? rec.commercial : !!(r.license && r.license.commercial), installedAt: rec.at, sizeBytes: rec.sizeBytes || null, rolledBackFrom: rec.rolledBackFrom || null } : null;
      r.previousVersions = (this.state.history[r.id] || []).map((x) => ({ version: x.version || null, replacedAt: x.replacedAt }));
      r.update = this.state.updates[r.id] || null;
      r.licenseAllowed = !!(r.license && (r.license.commercial || this.state.settings.allowNonCommercial));
    }
    return { hardware: hw, settings: this.state.settings, storage: this.storage(), memory: await this.memoryUsage(), ...ev };
  }

  // ---------- download ----------
  async download(id, { onProgress } = {}) {
    const ov = await this.overview(true);
    const row = ov.rows.find((r) => r.id === id);
    if (!row) throw Object.assign(new Error('unknown model'), { status: 404 });
    if (row.status === 'installed') return { already: true };
    if (!row.license || (!row.license.commercial && !this.state.settings.allowNonCommercial)) {
      this.log('model_download_refused', { detail: { id, reason: 'license', license: row.license ? row.license.name : 'unknown' } });
      throw Object.assign(new Error(`Not downloaded: the license (${row.license ? row.license.name : 'unknown'}) does not allow commercial use. An administrator can allow non-commercial models in the settings.`), { status: 409, code: 'license' });
    }
    if (row.status !== 'downloadable') throw Object.assign(new Error(`Not downloaded: ${row.blockers.join('; ') || row.status}`), { status: 409, code: 'not_compatible' });
    if (this.downloads.get(id)?.status === 'downloading') throw Object.assign(new Error('already downloading'), { status: 409 });
    const d = { status: 'downloading', done: 0, total: Math.round(row.sizeGB * 1e9), runtime: row.runtime, started: Date.now() };
    this.downloads.set(id, d);
    this.log('model_download_started', { detail: { id, runtime: row.runtime, sizeGB: row.sizeGB } });
    const v = variant(id);
    const job = (row.runtime === 'ollama' ? this.pullOllama(v.runtimes.ollama.tag, d, onProgress) : this.pullGguf(v.runtimes.llamacpp.hf, d, onProgress))
      .then((info) => { this.state.installed[id] = { runtime: row.runtime, at: Date.now(), ...this.recordMeta(v, row.runtime), ...info }; this.save(); d.status = 'done'; this.log('model_downloaded', { detail: { id, version: info.version, sizeBytes: info.sizeBytes } }); })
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
    const t = ((await this.ollamaJSON('/api/tags')).models || []).find((m) => m.name === tag || m.name === tag + ':latest');
    return { ref: tag, version: t ? t.digest : null, sizeBytes: t ? t.size : d.total };
  }
  async hfRevision(repo) {
    const r = await fetch(`${this.hfBase}/api/models/${repo}`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`huggingface.co ${repo}: HTTP ${r.status}`);
    const j = await r.json();
    return j.sha || null;
  }
  async pullGguf(hfRef, d, onProgress, { revision } = {}) {
    // hfRef = "owner/repo:QUANT". List the repo at a fixed revision, take the .gguf file(s) of that quantization (may be split).
    const [repo, quant] = hfRef.split(':');
    const rev = revision || (await this.hfRevision(repo).catch(() => null)) || 'main';
    const tree = await (await fetch(`${this.hfBase}/api/models/${repo}/tree/${rev}`, { signal: AbortSignal.timeout(20000) })).json();
    const files = tree.filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path) && f.path.toLowerCase().includes(quant.toLowerCase())).sort((a, b) => a.path.localeCompare(b.path));
    if (!files.length) throw new Error(`no ${quant} .gguf file found in ${repo}`);
    d.total = files.reduce((a, f) => a + (f.size || 0), 0) || d.total;
    const dir = path.join(this.modelsDir, repo.replace('/', '__'), rev === 'main' ? 'main' : short(rev)); fs.mkdirSync(dir, { recursive: true });
    const out = [];
    for (const f of files) {
      const dest = path.join(dir, path.basename(f.path)); const part = dest + '.part';
      let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (fs.existsSync(dest) && fs.statSync(dest).size === f.size) { d.done += f.size; out.push(dest); continue; }
      const res = await fetch(`${this.hfBase}/${repo}/resolve/${rev}/${f.path}`, { headers: have ? { range: `bytes=${have}-` } : {} });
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
    return { ref: hfRef, files: out, version: rev, sizeBytes: out.reduce((a, f) => a + fs.statSync(f).size, 0) };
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
  // ---------- library records, updates, rollback, removal ----------
  recordMeta(v, runtime) {
    const src = v.runtimes[runtime] || {};
    return {
      source: runtime === 'ollama' ? `${this.ollamaRegistry}/library/${src.tag}` : runtime === 'llamacpp' ? `${this.hfBase}/${String(src.hf || '').split(':')[0]}` : null,
      license: v.license ? v.license.name : 'unknown', commercial: !!(v.license && v.license.commercial), licenseUrl: v.license ? v.license.url : null,
    };
  }
  /** The version the source offers now: the Ollama manifest digest, or the Hugging Face commit. */
  async remoteVersion(id) {
    const inst = this.state.installed[id]; const v = variant(id);
    if (!inst || !v) throw Object.assign(new Error('model is not installed'), { status: 409 });
    if (inst.runtime === 'ollama') {
      const [name, tag = 'latest'] = v.runtimes.ollama.tag.split(':');
      const r = await fetch(`${this.ollamaRegistry}/v2/library/${name}/manifests/${tag}`, { headers: { accept: 'application/vnd.docker.distribution.manifest.v2+json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`registry.ollama.ai: HTTP ${r.status}`);
      return crypto.createHash('sha256').update(Buffer.from(await r.arrayBuffer())).digest('hex');
    }
    if (inst.runtime === 'llamacpp') return this.hfRevision(v.runtimes.llamacpp.hf.split(':')[0]);
    throw new Error(`runtime ${inst.runtime} has no version source`);
  }
  async checkUpdates() {
    const out = {};
    for (const id of Object.keys(this.state.installed)) {
      const cur = this.state.installed[id];
      try {
        const remote = await this.remoteVersion(id);
        out[id] = { checkedAt: Date.now(), current: cur.version || null, remote, available: !!remote && short(remote) !== short(cur.version) };
      } catch (e) { out[id] = { checkedAt: Date.now(), current: cur.version || null, error: e.message }; }
      this.state.updates[id] = out[id];
    }
    this.save();
    this.log('model_updates_checked', { detail: Object.fromEntries(Object.entries(out).map(([k, x]) => [k, x.error ? 'error' : x.available ? 'update' : 'current'])) });
    return out;
  }
  async trimHistory(id) {
    const keep = this.state.settings.keepPreviousVersions;
    const h = this.state.history[id] || [];
    while (h.length > keep) await this.deleteRecord(h.shift());
    this.state.history[id] = h;
  }
  async deleteRecord(rec) {
    if (!rec) return;
    if (rec.runtime === 'ollama') await fetch(this.ollamaUrl + '/api/delete', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: rec.ref }) }).catch(() => {});
    if (rec.runtime === 'llamacpp') for (const f of rec.files || []) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } }
  }
  /** Download the newer version, keeping the current one as a previous version that can be restored. */
  async update(id) {
    const inst = this.state.installed[id]; const v = variant(id);
    if (!inst) throw Object.assign(new Error('model is not installed'), { status: 409 });
    if (!v.license || (!v.license.commercial && !this.state.settings.allowNonCommercial)) throw Object.assign(new Error('license does not allow commercial use'), { status: 409, code: 'license' });
    const remote = await this.remoteVersion(id);
    if (remote && short(remote) === short(inst.version)) return { upToDate: true, version: inst.version };
    const hw = await this.hardware(true);
    if (hw.disk.freeGB != null && hw.disk.freeGB < v.sizeGB * 1.1) throw Object.assign(new Error(`needs ${(v.sizeGB * 1.1).toFixed(1)} GB free disk for the new version; ${hw.disk.freeGB} GB free`), { status: 409, code: 'disk' });
    const wasRunning = this.running.has(id);
    if (wasRunning) await this.stop(id, { reason: 'update' });
    const d = { status: 'downloading', done: 0, total: Math.round(v.sizeGB * 1e9), runtime: inst.runtime, started: Date.now(), update: true };
    this.downloads.set(id, d);
    const prev = { ...inst };
    try {
      let info;
      if (inst.runtime === 'ollama') {
        prev.ref = `bannaa-prev/${id}:${short(inst.version) || 'old'}`;
        await this.ollamaJSON('/api/copy', { source: inst.ref, destination: prev.ref });
        info = await this.pullOllama(v.runtimes.ollama.tag, d);
      } else info = await this.pullGguf(v.runtimes.llamacpp.hf, d, null, { revision: remote });
      this.state.history[id] = [...(this.state.history[id] || []), { ...prev, replacedAt: Date.now() }];
      this.state.installed[id] = { runtime: inst.runtime, at: Date.now(), ...this.recordMeta(v, inst.runtime), ...info };
      await this.trimHistory(id);
      d.status = 'done'; this.save();
      this.log('model_updated', { detail: { id, from: prev.version, to: info.version } });
    } catch (e) { d.status = 'failed'; d.error = e.message; this.log('model_update_failed', { detail: { id, error: e.message } }); throw Object.assign(e, { status: 502 }); }
    if (wasRunning) await this.start(id, { reason: 'after update' });
    return { updated: true, from: prev.version, to: this.state.installed[id].version };
  }
  /** Go back to the previous version kept by update(). The current version is kept as a previous version too. */
  async rollback(id) {
    const inst = this.state.installed[id]; const h = this.state.history[id] || [];
    if (!inst || !h.length) throw Object.assign(new Error('no previous version is kept for this model'), { status: 409, code: 'no_previous' });
    const wasRunning = this.running.has(id);
    if (wasRunning) await this.stop(id, { reason: 'rollback' });
    const prev = h.pop();
    const cur = { ...inst, replacedAt: Date.now() };
    if (inst.runtime === 'ollama') {
      cur.ref = `bannaa-prev/${id}:${short(inst.version) || 'cur'}`;
      await this.ollamaJSON('/api/copy', { source: inst.ref, destination: cur.ref });
      await this.ollamaJSON('/api/copy', { source: prev.ref, destination: inst.ref });
      prev.ref = inst.ref;
    }
    h.push(cur);
    this.state.history[id] = h;
    this.state.installed[id] = { ...prev, at: Date.now(), rolledBackFrom: inst.version };
    delete this.state.installed[id].replacedAt;
    this.save();
    this.log('model_rolled_back', { detail: { id, from: inst.version, to: prev.version } });
    if (wasRunning) await this.start(id, { reason: 'after rollback' });
    return { rolledBack: true, from: inst.version, to: prev.version };
  }
  /** Delete the model's files (current and previous versions). Needs confirmation at the API. */
  async remove(id) {
    const inst = this.state.installed[id];
    if (!inst) throw Object.assign(new Error('model is not installed'), { status: 409 });
    await this.stop(id, { reason: 'removed' });
    await this.deleteRecord(inst);
    for (const r of this.state.history[id] || []) await this.deleteRecord(r);
    delete this.state.installed[id]; delete this.state.history[id]; delete this.state.updates[id];
    if (this.state.settings.defaultVariant === id) this.state.settings.defaultVariant = null;
    this.save();
    this.log('model_removed', { detail: { id } });
    return { removed: true };
  }
  /** Start this exact installed variant (used by the AI Core to give each task its own model). */
  async ensureVariant(id) {
    if (!this.state.installed[id]) return null;
    if (!this.running.has(id)) await this.start(id, { reason: 'AI Core task' });
    return 'local-' + id;
  }
  /** Bytes on disk per model, current + previous versions. */
  storage() {
    const size = (r) => {
      if (!r) return 0;
      if (r.runtime === 'llamacpp') return (r.files || []).reduce((a, f) => { try { return a + fs.statSync(f).size; } catch { return a; } }, 0);
      return r.sizeBytes || 0;
    };
    const per = {};
    for (const [id, r] of Object.entries(this.state.installed)) per[id] = { current: size(r), previous: (this.state.history[id] || []).reduce((a, x) => a + size(x), 0) };
    const total = Object.values(per).reduce((a, x) => a + x.current + x.previous, 0);
    return { totalBytes: total, perModel: per, dir: this.modelsDir };
  }
  /** Memory actually used by running models: Ollama reports it; for llama-server we read the process RSS. */
  async memoryUsage() {
    const out = {};
    if ([...this.running.values()].some((r) => r.runtime === 'ollama')) {
      try {
        const ps = (await this.ollamaJSON('/api/ps')).models || [];
        for (const [id, r] of this.running) if (r.runtime === 'ollama') { const m = ps.find((x) => x.name === this.state.installed[id]?.ref || x.name === this.state.installed[id]?.ref + ':latest'); if (m) out[id] = { totalBytes: m.size || 0, vramBytes: m.size_vram || 0, source: 'ollama /api/ps' }; }
      } catch { /* unreachable */ }
    }
    for (const [id, p] of this.procs) {
      try { const st = fs.readFileSync(`/proc/${p.child.pid}/status`, 'utf8'); const kb = +(st.match(/VmRSS:\s+(\d+)/) || [])[1]; out[id] = { totalBytes: kb * 1024, vramBytes: null, source: 'process RSS' }; } catch { /* not linux */ }
    }
    return out;
  }
  async shutdown() { clearInterval(this.timer); for (const id of [...this.running.keys()]) await this.stop(id, { reason: 'server shutdown' }); }
}

module.exports = { LocalModels, DEFAULTS };
