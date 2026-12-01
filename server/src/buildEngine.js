// Build Engine: turns a user request into a working app through the Model
// Router. Every stage is saved to disk: the job, its partial output
// (checkpoints), and each finished version. A failed or interrupted build
// never touches existing versions and can be resumed from its last checkpoint.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Extra build rules that the self-development system may add (after sandbox tests and admin approval).
// Read on every build, so an applied or rolled-back rule takes effect without a restart.
const RULES_FILE = path.join(__dirname, 'promptRules.json');
function extraRules() {
  try { return (JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')).rules || []).filter((x) => typeof x === 'string' && x.trim()).map((x) => `- ${x.trim()}`).join('\n'); } catch { return ''; }
}

const RULES = `You are a senior web app engineer inside the "Bannaa" app-builder platform. You build complete, working, launch-ready apps.
Answer format (mandatory):
Line 1: "Name: " then a short catchy app name (2-3 words).
Line 2: "Summary: " then one or two sentences describing what you built or changed.
Then immediately ONE complete HTML document starting with <!DOCTYPE html>. No markdown fences, nothing after it.
Build rules:
- All CSS and JavaScript inline. No external resources at all (no CDNs, web fonts or image URLs). Use inline SVG or CSS for images and icons.
- Modern, professional design like a real shipped product, fully responsive, colours that fit the subject, system-ui font, realistic sample data.
- Multi-screen apps use in-page navigation (tabs or a menu) in the same file.
- Real interactivity: every button works, input validation, empty states, in-page success messages.
- State in JavaScript variables only; no localStorage or cookies. Never use alert, confirm or prompt; build in-page dialogs.
- Clean, error-free code; insert user text with textContent.`;

const LANG = {
  ar: ['Default app language: Arabic, right-to-left (dir="rtl"), unless the request is written in another language; then use that language.', 'Write the Name and Summary lines in Arabic.'],
  en: ['Default app language: English, left-to-right, unless the request is written in another language; then use that language.', 'Write the Name and Summary lines in English.'],
};

// Uploaded images live with the project. The model only ever sees a short reference
// (src="bannaa-asset:ID"); the real image is put back after every build.
const ASSET_ID = /^[a-z0-9]{3,24}$/;
const ASSET_RE = /bannaa-asset:([a-z0-9]{3,24})/g;
function expandAssets(html, assets) { return assets ? String(html).replace(ASSET_RE, (m, id) => assets[id] || m) : html; }
function shrinkAssets(html, assets) {
  if (!assets || !html) return html;
  let out = String(html);
  for (const [id, data] of Object.entries(assets)) if (data && out.includes(data)) out = out.split(data).join(`bannaa-asset:${id}`);
  return out;
}
/** Validate uploaded images: {id: "data:image/...;base64,..."}; at most 8 and 2.5 MB together. */
function cleanAssets(a) {
  if (!a || typeof a !== 'object') return null;
  const out = {}; let total = 0;
  for (const [id, v] of Object.entries(a).slice(0, 8)) {
    if (!ASSET_ID.test(id) || typeof v !== 'string' || !/^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(v)) continue;
    total += v.length; if (total > 2.5e6) break;
    out[id] = v;
  }
  return Object.keys(out).length ? out : null;
}

function buildPrompt({ request, isFix, base, history = [], currentHtml, lang = 'ar' }) {
  const L = LANG[lang] || LANG.ar;
  const extra = extraRules();
  const R = `${RULES}\n- ${L[0]}\n- ${L[1]}${extra ? `\n${extra}` : ''}`;
  if (!currentHtml) return `${R}\n\nBuild this app:\n${request}`;
  const hist = history.slice(-5).map((h) => `- ${h}`).join('\n');
  return `${R}\n\nOriginal app idea: ${base || ''}${hist ? `\nEarlier requests already done:\n${hist}` : ''}\n\nCurrent code:\n${currentHtml}\n\n` +
    (isFix ? `These runtime errors appeared. Fix their causes without changing the look or features, and return the full file:\n${request}`
      : `Change the app as requested below, keep everything that works, and return the full file:\n${request}`);
}

/** simple = a fix or a short change to an existing app; complex = a new app or a long request. */
function complexityOf({ request, isFix, hasBase }) {
  if (isFix) return 'simple';
  if (hasBase && String(request || '').length < 300) return 'simple';
  return 'complex';
}

function parseOutput(s) {
  s = String(s || '').replace(/```(?:html)?/gi, '');
  const i = s.search(/<!DOCTYPE html|<html/i);
  if (i < 0) return null;
  const head = s.slice(0, i);
  let html = s.slice(i).trim();
  const e = html.toLowerCase().lastIndexOf('</html>');
  const complete = e > 0;
  if (complete) html = html.slice(0, e + 7);
  const nm = (head.match(/(?:Name|اسم)\s*[:：]\s*(.+)/i) || [])[1];
  const sm = (head.match(/(?:Summary|ملخص)\s*[:：]\s*([\s\S]+)/i) || [])[1];
  return { html, complete, name: nm ? nm.trim().slice(0, 40) : null, summary: sm ? sm.trim() : null };
}

class BuildEngine {
  /**
   * onUsage(job, modelInfo, usage): called after every successful model call (accounting per user).
   */
  constructor({ router, store, onUsage = () => {} }) {
    this.router = router;
    this.jobRouters = new Map(); // jobId -> router holding only a subscriber's own key (in memory)
    this.store = store;
    this.onUsage = onUsage;
    this.running = new Map(); // jobId -> { ctl, ownerId }
    // Any job left "running" by a crash or restart is marked interrupted, ready to resume.
    for (const j of store.listJobs((x) => x.status === 'running')) {
      j.status = 'interrupted'; j.stage = 'interrupted by server restart'; j.updated = Date.now();
      store.saveJob(j);
      store.append('tasks', { event: 'interrupted', jobId: j.id, keptChars: (j.partial || '').length });
    }
  }

  runningFor(ownerId) { let n = 0; for (const r of this.running.values()) if (r.ownerId === ownerId) n++; return n; }
  runningTotal() { return this.running.size; }

  /** Make sure the project exists for this owner; import the client's current version if the server has none. */
  ensureProject({ id, name, base }, currentHtml, ownerId = 'local') {
    let pr = this.store.getProject(ownerId, id);
    if (!pr) {
      pr = { id, ownerId, name: name || 'Untitled', base: base || '', created: Date.now(), updated: Date.now(), versions: [], cur: 0, history: [], msgs: [] };
      this.store.saveProject(pr);
      if (currentHtml) this.store.addVersion(ownerId, id, { html: currentHtml, note: 'imported from browser', model: null });
      pr = this.store.getProject(ownerId, id);
    }
    return pr;
  }

  addMsg(ownerId, projectId, m) {
    const pr = this.store.getProject(ownerId, projectId); if (!pr) return;
    pr.msgs = [...(pr.msgs || []), { ...m, at: Date.now() }].slice(-300);
    this.store.saveProject(pr);
  }

  /**
   * Start a build. opts: { project:{id,name,base}, request, isFix, lang, currentHtml, rebuild, confirmRebuild, ownerId, allowedTypes }
   */
  async start(opts, onEvent = () => {}) {
    const ownerId = opts.ownerId || 'local';
    const pr = this.ensureProject(opts.project, opts.currentHtml, ownerId);
    if (pr.archived) { const e = new Error('This project is archived.'); e.code = 'archived'; throw e; }
    const latest = pr.cur ? this.store.getVersion(ownerId, pr.id, pr.cur) : null;
    if (opts.rebuild && pr.versions.length && !opts.confirmRebuild) {
      const err = new Error('This project already has versions. Rebuilding from scratch needs explicit confirmation (confirmRebuild: true). Existing versions are kept either way.');
      err.code = 'confirm_rebuild'; throw err;
    }
    const job = {
      id: `j${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`,
      ownerId, projectId: pr.id, request: opts.request, isFix: !!opts.isFix, lang: opts.lang || 'ar',
      allowedTypes: opts.allowedTypes || null, prefer: opts.prefer || null, core: opts.core || null, engine: opts.engine || null, call: opts.call || null, byok: !!opts.router,
      complexity: opts.complexity || complexityOf({ request: opts.request, isFix: opts.isFix, hasBase: !opts.rebuild && !!pr.cur }),
      baseVersion: opts.rebuild ? null : (pr.cur || null),
      status: 'running', stage: 'queued', created: Date.now(), updated: Date.now(),
      partial: '', models: [], switches: [], error: null, version: null,
    };
    const newAssets = cleanAssets(opts.assets);
    if (newAssets) { const p0 = this.store.getProject(ownerId, pr.id); p0.assets = { ...(p0.assets || {}), ...newAssets }; this.store.saveProject(p0); pr.assets = p0.assets; }
    job.prompt = buildPrompt({ request: job.request, isFix: job.isFix, base: pr.base, history: pr.history, currentHtml: job.baseVersion ? shrinkAssets(latest, pr.assets) : null, lang: job.lang });
    // The AI Core adds its plan (requirements, design, data model) and reusable parts from memory.
    if (opts.context) job.prompt += `\n\n${opts.context}`;
    if (opts.router) this.jobRouters.set(job.id, opts.router);
    this.store.saveJob(job);
    if (opts.displayRequest) job.display = String(opts.displayRequest).slice(0, 4000);
    if (!job.isFix) this.addMsg(ownerId, pr.id, { r: 'user', t: job.display || job.request });
    this.store.append('tasks', { event: 'job_created', jobId: job.id, projectId: pr.id, ownerId });
    return this.run(job, onEvent);
  }

  /** Resume an interrupted or failed job from its last checkpoint. Only its owner (or an admin) may resume it. */
  async resume(jobId, onEvent = () => {}, { ownerId = null, isAdmin = false, allowedTypes, router = null } = {}) {
    const job = this.store.getJob(jobId);
    if (!job || (!isAdmin && ownerId && job.ownerId !== ownerId)) throw Object.assign(new Error('job not found'), { code: 'not_found' });
    if (job.status === 'done') throw Object.assign(new Error('job already finished'), { code: 'done' });
    if (this.running.has(jobId)) throw Object.assign(new Error('job is already running'), { code: 'running' });
    if (allowedTypes !== undefined) job.allowedTypes = allowedTypes;
    // a job started on the subscriber's own key continues only on it
    if (job.byok) { if (!router) throw Object.assign(new Error('This build used your own AI key, which is no longer saved. Add it again to continue.'), { code: 'own_key_missing' }); this.jobRouters.set(jobId, router); }
    job.status = 'running'; job.error = null; job.updated = Date.now();
    this.store.saveJob(job);
    this.store.append('tasks', { event: 'job_resumed', jobId, fromChars: (job.partial || '').length });
    return this.run(job, onEvent);
  }

  cancel(jobId, { ownerId = null, isAdmin = false } = {}) {
    const r = this.running.get(jobId);
    if (!r || (!isAdmin && ownerId && r.ownerId !== ownerId)) return false;
    r.ctl.abort(); return true;
  }

  async run(job, onEvent) {
    const ctl = new AbortController();
    const ownerId = job.ownerId || 'local';
    this.running.set(job.id, { ctl, ownerId });
    const save = () => { job.updated = Date.now(); this.store.saveJob(job); };
    onEvent({ type: 'job', jobId: job.id, resumedFrom: (job.partial || '').length });
    const messages = [{ role: 'user', content: job.prompt }];
    const hooks = {
      signal: ctl.signal, task: job.isFix ? 'fix' : 'build', jobId: job.id, allowedTypes: job.allowedTypes || null, complexity: job.complexity || null, prefer: job.prefer || null, call: job.call || null,
      onModel: (m) => { job.models.push(m.id); job.stage = `generating with ${m.id}`; save(); onEvent({ ...m, modelType: m.type, type: 'model' }); },
      onSwitch: (s) => { job.switches.push({ ...s, at: Date.now() }); save(); this.addMsg(ownerId, job.projectId, { r: 'sys', k: 'switch', from: s.fromLabel || s.from, to: s.toLabel || s.to, reason: s.reason }); onEvent({ ...s, type: 'switch' }); },
      onText: (t) => onEvent({ type: 'text', text: t }),
      onCheckpoint: (t) => { job.partial = t; save(); },
    };
    const account = (r) => {
      job.calls = [...(job.calls || []), { model: r.model.id, type: r.model.type, usage: r.usage, timing: r.timing || null }];
      try { this.onUsage(job, r.model, r.usage); } catch { /* accounting must never break a build */ }
    };
    try {
      const router = this.jobRouters.get(job.id) || this.router;
      let r = await router.generate(messages, { ...hooks, initialPartial: job.partial || '' });
      account(r);
      job.partial = r.text; save();
      let p = parseOutput(r.text);
      // Output stopped at the token limit before </html>: continue once from where it stopped.
      if (p && !p.complete) {
        job.stage = 'continuing truncated output'; save();
        onEvent({ type: 'stage', stage: 'continue' });
        r = await router.generate(messages, { ...hooks, initialPartial: r.text });
        account(r);
        job.partial = r.text; save();
        p = parseOutput(r.text);
      }
      if (!p || !p.complete) {
        throw Object.assign(new Error(p ? 'The model stopped before finishing the HTML file.' : 'The model did not return an HTML document.'), { kind: 'invalid_output' });
      }
      const pr = this.store.getProject(ownerId, job.projectId);
      if (pr && pr.assets) p.html = expandAssets(p.html, pr.assets);
      const n = this.store.addVersion(ownerId, job.projectId, { html: p.html, note: job.isFix ? 'error fix' : job.request.slice(0, 120), model: (job.engine && job.engine.label) || r.model.label || r.model.id, backend: r.model.id });
      const pr2 = this.store.getProject(ownerId, job.projectId);
      if (!job.isFix) pr2.history = [...(pr.history || []), job.display || job.request].slice(-20);
      if (p.name && pr.versions.length === 0) pr2.name = p.name;
      pr2.msgs = [...(pr2.msgs || []), { r: 'ai', t: p.summary || '', v: n, model: (job.engine && job.engine.label) || r.model.label || r.model.id, at: Date.now() }].slice(-300);
      this.store.saveProject(pr2);
      Object.assign(job, { status: 'done', stage: 'done', version: n, partial: '', error: null });
      save();
      this.store.append('tasks', { event: 'job_done', jobId: job.id, projectId: job.projectId, ownerId, version: n, model: r.model.id });
      const done = { type: 'done', jobId: job.id, projectId: job.projectId, ownerId, version: n, html: p.html, name: pr2.name, summary: p.summary, model: r.model, switches: job.switches, truncated: !!r.truncated, timing: r.timing || null };
      onEvent(done);
      return done;
    } catch (err) {
      const aborted = err.kind === 'aborted';
      if (err.partial && err.partial.length > (job.partial || '').length) job.partial = err.partial;
      Object.assign(job, { status: aborted ? 'interrupted' : 'failed', stage: aborted ? 'stopped by user' : 'failed', error: { kind: err.kind || 'error', message: String(err.message).slice(0, 500) } });
      save();
      this.addMsg(ownerId, job.projectId, { r: 'sys', k: 'error', kind: job.error.kind, t: job.error.message, jobId: job.id, keptChars: (job.partial || '').length });
      this.store.append('errors', { jobId: job.id, projectId: job.projectId, ownerId, kind: err.kind || 'error', message: String(err.message).slice(0, 500), keptChars: (job.partial || '').length });
      const ev = { type: 'error', jobId: job.id, kind: job.error.kind, message: job.error.message, resumable: true, keptChars: (job.partial || '').length };
      onEvent(ev);
      return ev;
    } finally {
      this.running.delete(job.id); this.jobRouters.delete(job.id);
    }
  }
}

module.exports = { BuildEngine, buildPrompt, parseOutput, RULES, complexityOf, expandAssets, shrinkAssets, cleanAssets };
