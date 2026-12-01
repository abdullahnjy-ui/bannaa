// Bannaa AI Core: the platform's central "brain" for a build.
//   1. understand the request (requirements model -> JSON spec; rules if no model can do it)
//   2. split it into tasks (requirements, design, data model, code, review, fix, docs)
//   3. pick a model for each task (admin pin > proven best for the role > library role > router default)
//   4. run the tasks, each on its model (local models are started on demand, one at a time)
//   5. review the result mechanically (no model judges another) and fix errors with the fix model
//   6. learn: save the app, its components, the review, fixes and model results to memory,
//      and look in memory first next time.
// Every model call goes through the Model Router, so failover and account permissions still apply.
'use strict';
const { ownerColumnToUserId } = require('./dbutil');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { variant, ROLES } = require('./catalog');
const { extractComponents } = require('./memory');

const DEFAULTS = {
  enabled: true, analysisStep: true, designStep: true, reviewStep: true, autoFix: true, maxFixRounds: 1,
  docsStep: false, useMemory: true, learn: true, roleModels: {},
};

const stripFences = (s) => String(s || '').replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '').trim();
function parseJSON(text) {
  const m = stripFences(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
const arr = (x, n = 12) => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).filter(Boolean).map((v) => v.slice(0, 160)).slice(0, n) : []);

// ---------------------------------------------------------------- understanding
const TYPES = [
  ['store', /متجر|بيع|منتج|سله|سلة|shop|store|e-?commerce|cart/i],
  ['booking', /حجز|مواعيد|موعد|booking|appointment|reserv/i],
  ['restaurant', /مطعم|قائمه طعام|منيو|كافيه|restaurant|menu|cafe/i],
  ['tasks', /مهام|قائمه مهام|todo|task/i],
  ['dashboard', /لوحه|لوحة|تقارير|احصائ|dashboard|analytics|report/i],
  ['education', /تعليم|اختبار|دروس|طلاب|quiz|course|lesson|student/i],
  ['finance', /ميزانيه|ميزانية|مصاريف|حسابات|budget|expense|finance|invoice/i],
  ['landing', /صفحه هبوط|صفحة هبوط|تعريفي|landing|portfolio|معرض اعمال/i],
];
function analyzeHeuristic(request, lang = 'ar') {
  const t = String(request || '');
  const type = (TYPES.find(([, re]) => re.test(t)) || ['app'])[0];
  const features = t.split(/[،,.\n؛;]|\sو(?=\S)|\sand\s/).map((x) => x.trim()).filter((x) => x.length > 3).slice(0, 10);
  return { type, summary: t.slice(0, 200), features: features.length ? features : [t.slice(0, 160)], screens: [], entities: [], language: /[؀-ۿ]/.test(t) ? 'ar' : lang, source: 'rules' };
}
function validSpec(j) {
  if (!j || typeof j !== 'object' || !Array.isArray(j.features) || !j.features.length) return null;
  return {
    type: String(j.type || 'app').slice(0, 40), summary: String(j.summary || '').slice(0, 300), features: arr(j.features), screens: arr(j.screens, 8),
    entities: Array.isArray(j.entities) ? j.entities.slice(0, 8).map((e) => ({ name: String(e && e.name || '').slice(0, 40), fields: arr(e && e.fields, 12) })).filter((e) => e.name) : [],
    language: j.language === 'en' ? 'en' : 'ar', source: 'model',
  };
}
const HEX = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i;
function validDesign(j) {
  if (!j || !j.palette || typeof j.palette !== 'object') return null;
  const palette = {};
  for (const k of ['primary', 'accent', 'background', 'text']) if (HEX.test(String(j.palette[k] || ''))) palette[k] = j.palette[k];
  if (Object.keys(palette).length < 2) return null;
  return { style: String(j.style || '').slice(0, 120), layout: String(j.layout || '').slice(0, 200), palette };
}

const PROMPTS = {
  requirements: (req) => `You are the requirements analyst of an app-builder. Analyse the request and return ONLY JSON, no other text:
{"type":"short app type","summary":"one sentence","features":["..."],"screens":["..."],"entities":[{"name":"...","fields":["..."]}],"language":"ar or en"}
Write features and screens in the language of the request. Keep features concrete (4-10).
Request: ${req}`,
  ui: (req, spec) => `You are the UI designer of an app-builder. For the app below return ONLY JSON, no other text:
{"style":"few words","layout":"one sentence","palette":{"primary":"#hex","accent":"#hex","background":"#hex","text":"#hex"}}
Choose colours that fit the subject and have readable contrast.
App: ${spec.summary || req}
Features: ${spec.features.join('; ')}`,
  docs: (spec, lang) => `Write a short user guide for this app in ${lang === 'en' ? 'English' : 'Arabic'}: at most 8 bullet lines, plain text, no markdown headings.
App: ${spec.summary}
Features: ${spec.features.join('; ')}`,
};

// ---------------------------------------------------------------- review
/** Mechanical review of a generated app. Errors break the app (or break it once published); warnings do not. */
function reviewHtml(html, { lang = 'ar' } = {}) {
  const issues = [];
  const add = (severity, code, message) => issues.push({ severity, code, message });
  const h = String(html || '');
  if (!/^\s*<!DOCTYPE html/i.test(h)) add('error', 'doctype', 'The file does not start with <!DOCTYPE html>.');
  if (!/<\/html>\s*$/i.test(h)) add('error', 'incomplete', 'The file does not end with </html> (cut off).');
  const arabic = /[؀-ۿ]/.test(h.replace(/<script[\s\S]*?<\/script>/gi, ''));
  if (arabic && !/<html[^>]*\bdir\s*=\s*["']rtl["']|<body[^>]*\bdir\s*=\s*["']rtl["']/i.test(h)) add('error', 'rtl', 'Arabic content but the page is not right-to-left (dir="rtl" missing on <html>).');
  const scripts = [...h.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, i) => {
    if (/\bsrc\s*=/.test(m[1])) return;
    if (/type\s*=\s*["'](?!text\/javascript|module)[^"']+["']/i.test(m[1])) return;
    try { new vm.Script(m[2], { filename: `script${i + 1}.js` }); } catch (e) { add('error', 'syntax', `JavaScript syntax error in script ${i + 1}: ${e.message}`); }
  });
  if (/<(script|link|img|iframe)\b[^>]*\b(src|href)\s*=\s*["']\s*(https?:)?\/\//i.test(h) || /@import\s+url\(\s*["']?https?:/i.test(h)) add('error', 'external', 'Loads an external resource (CDN, font or image URL); published apps cannot reach the network.');
  if (/\b(localStorage|sessionStorage|indexedDB)\b|document\.cookie/.test(h)) add('error', 'storage', 'Uses browser storage or cookies; published apps run sandboxed and these calls throw.');
  if (/\b(alert|confirm|prompt)\s*\(/.test(h.replace(/\/\/.*$/gm, ''))) add('warn', 'dialogs', 'Uses alert/confirm/prompt; build in-page dialogs instead.');
  const ids = new Set([...h.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]));
  const missing = [...new Set([...h.matchAll(/getElementById\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]))].filter((id) => !ids.has(id));
  if (missing.length) add('warn', 'missing_ids', `getElementById refers to ids not in the page: ${missing.slice(0, 6).join(', ')}`);
  if (!/<button\b|addEventListener|onclick=/i.test(h)) add('warn', 'no_interaction', 'No buttons or event handlers: the app may not be interactive.');
  const errors = issues.filter((x) => x.severity === 'error').length, warns = issues.length - errors;
  return { ok: errors === 0, score: Math.max(0, +(1 - errors * 0.25 - warns * 0.05).toFixed(2)), errors, warnings: warns, issues, bytes: h.length };
}

// ---------------------------------------------------------------- the core
class AICore {
  constructor({ db, memory, manager, router, engine, local, auth, log = () => {} }) {
    Object.assign(this, { db, memory, manager, router, engine, local, auth, log });
    ownerColumnToUserId(db, ['core_runs']);
    db.exec(`CREATE TABLE IF NOT EXISTS core_runs (
      id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT, request TEXT, status TEXT NOT NULL, plan TEXT NOT NULL DEFAULT '[]',
      spec TEXT, design TEXT, review TEXT, memory_hits TEXT, error TEXT, ms INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
  }
  settings() { return { ...DEFAULTS, ...this.auth.getSetting('aiCore', {}) }; }
  updateSettings(p) {
    const cur = this.settings();
    for (const k of Object.keys(DEFAULTS)) if (p[k] !== undefined) cur[k] = k === 'roleModels' ? p[k] : k === 'maxFixRounds' ? Math.max(0, Math.min(3, Math.floor(+p[k] || 0))) : !!p[k];
    if (cur.roleModels && typeof cur.roleModels === 'object') for (const [r, id] of Object.entries(cur.roleModels)) if (!ROLES.includes(r) || !id) delete cur.roleModels[r];
    this.auth.setSetting('aiCore', cur);
    return cur;
  }

  // ----- which model does which task -----
  /** Every model the core may use for a role: running/configured models plus installed local models it can start. */
  pool(allowedTypes) {
    const out = new Map();
    const internalOk = !allowedTypes || allowedTypes.includes('internal');
    for (const id of this.manager.candidates(allowedTypes, null)) {
      const cfg = this.manager.get(id).cfg; const v = cfg.variant ? variant(cfg.variant) : null;
      out.set(id, { id, type: cfg.type, tier: cfg.tier || (v && v.tier) || 0, roles: v ? v.roles : null, /* null = general model, any role */ variant: cfg.local ? cfg.variant : null, running: true, label: cfg.label || id });
    }
    if (internalOk && this.local) {
      for (const vid of Object.keys(this.local.state.installed)) {
        const id = 'local-' + vid; if (out.has(id) || this.manager.isDisabled(id)) continue;
        const v = variant(vid); if (!v) continue;
        out.set(id, { id, type: 'internal', tier: v.tier, roles: v.roles, variant: vid, running: false, label: `${v.name} ${v.quant}` });
      }
    }
    return [...out.values()];
  }
  chooseModel(role, { allowedTypes = null, complexity = 'complex' } = {}) {
    const pool = this.pool(allowedTypes);
    if (!pool.length) return { role, modelId: null, reason: 'no model available' };
    const s = this.settings();
    const pin = s.roleModels && s.roleModels[role];
    if (pin) { const p = pool.find((x) => x.id === pin); if (p) return { role, modelId: p.id, variant: p.variant, label: p.label, reason: 'pinned by admin' }; }
    const best = this.memory.bestFor(role, pool.map((x) => x.id));
    if (best) { const p = pool.find((x) => x.id === best.modelId); return { role, modelId: p.id, variant: p.variant, label: p.label, reason: `proven best for ${role} (${best.runs} runs, ${Math.round(best.successRate * 100)}% ok)` }; }
    const preferInternal = this.manager.settings.preferInternal;
    const rank = (x) => (x.roles ? x.roles.indexOf(role) : 2); // a specialist (index 0-1) beats a general model
    const fit = pool.filter((x) => !x.roles || x.roles.includes(role));
    if (fit.length) {
      fit.sort((a, b) => (preferInternal ? (a.type === 'internal' ? 0 : 1) - (b.type === 'internal' ? 0 : 1) : 0)
        || rank(a) - rank(b)
        || (complexity === 'simple' ? a.tier - b.tier : b.tier - a.tier)
        || (b.running - a.running));
      const p = fit[0];
      return { role, modelId: p.id, variant: p.variant, label: p.label, reason: !p.roles ? 'general model' : p.roles[0] === role ? `specialised for ${role}` : `can do ${role}` };
    }
    return { role, modelId: pool[0].id, variant: pool[0].variant, label: pool[0].label, reason: 'default model' };
  }
  async ready(choice) {
    if (!choice || !choice.modelId) return null;
    if (choice.variant && this.local && !this.local.running.has(choice.variant)) {
      try { await this.local.ensureVariant(choice.variant); } catch (e) { this.log('core_model_start_failed', { detail: { model: choice.modelId, error: e.message } }); return null; }
    }
    return choice.modelId;
  }
  rolesPreview(allowedTypes) {
    return Object.fromEntries(ROLES.map((r) => [r, this.chooseModel(r, { allowedTypes })]));
  }

  // ----- a small model call (analysis, design, docs) -----
  async ask(role, prompt, { ownerId, allowedTypes, signal, json = true, choice, arch = null, router = null }) {
    const t0 = Date.now();
    // arch: the "architect" role of models_config.yaml (its engines first, its max_tokens/temperature/cost cap).
    const id = arch ? null : await this.ready(choice);
    try {
      const prefer = arch ? [...arch.prefer, ...(choice && choice.modelId ? [choice.modelId] : [])] : id ? [id] : null;
      const r = await (router || this.router).generate([{ role: 'user', content: prompt }], { allowedTypes, prefer, task: `core:${role}`, signal, call: arch ? arch.call : null });
      try { this.engine.onUsage({ ownerId, byok: !!router }, r.model, r.usage); } catch { /* accounting never breaks a build */ }
      const out = json ? parseJSON(r.text) : stripFences(r.text);
      return { out, model: r.model, ms: Date.now() - t0, raw: r.text };
    } catch (e) { return { out: null, error: e.message, ms: Date.now() - t0 }; }
  }

  saveRun(run) {
    run.updated = Date.now();
    this.db.prepare(`INSERT INTO core_runs(id,user_id,project_id,request,status,plan,spec,design,review,memory_hits,error,ms,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, plan=excluded.plan, spec=excluded.spec, design=excluded.design, review=excluded.review, memory_hits=excluded.memory_hits, error=excluded.error, ms=excluded.ms, updated=excluded.updated`)
      .run(run.id, run.ownerId, run.projectId, run.request.slice(0, 2000), run.status, JSON.stringify(run.plan), JSON.stringify(run.spec || null), JSON.stringify(run.design || null), JSON.stringify(run.review || null), JSON.stringify(run.memoryHits || []), run.error || null, run.ms || null, run.created, run.updated);
  }
  runs({ limit = 50, ownerId = null } = {}) {
    const rows = ownerId ? this.db.prepare('SELECT * FROM core_runs WHERE user_id=? ORDER BY created DESC LIMIT ?').all(ownerId, limit) : this.db.prepare('SELECT * FROM core_runs ORDER BY created DESC LIMIT ?').all(limit);
    return rows.map((r) => ({ id: r.id, ownerId: r.user_id, projectId: r.project_id, request: r.request, status: r.status, plan: JSON.parse(r.plan), spec: JSON.parse(r.spec || 'null'), design: JSON.parse(r.design || 'null'), review: JSON.parse(r.review || 'null'), memoryHits: JSON.parse(r.memory_hits || '[]'), error: r.error, ms: r.ms, created: r.created }));
  }

  /**
   * Run a whole build through the core. opts are BuildEngine.start options plus `complexity`.
   * Emits the engine's events (text, model, switch...) plus {type:'core', ...}; only ONE final 'done' (or 'error').
   */
  async build(opts, onEvent = () => {}) {
    const s = this.settings();
    const t0 = Date.now();
    const { ownerId, allowedTypes, complexity = 'complex', isFix, lang = 'ar' } = opts;
    const pr = this.engine.store.getProject(ownerId, opts.project.id);
    const isNew = !pr || !pr.cur || opts.rebuild;
    const run = { id: 'c' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), ownerId, projectId: opts.project.id, request: String(opts.request), status: 'running', plan: [], created: Date.now() };
    const task = (role, title, extra = {}) => { const t = { role, title, status: 'pending', ...extra }; run.plan.push(t); return t; };
    const emit = (t) => { this.saveRun(run); onEvent({ type: 'core', runId: run.id, plan: run.plan.map((x) => ({ role: x.role, title: x.title, status: x.status, model: x.model || null, reason: x.reason || null })), step: t ? t.role : null }); };
    const choose = (role) => this.chooseModel(role, { allowedTypes, complexity });

    // ---- plan ----
    const tReq = !isFix && s.analysisStep ? task('requirements', 'تحليل المتطلبات وتقسيم المهام') : null;
    const tUi = !isFix && isNew && s.designStep && complexity === 'complex' ? task('ui', 'تصميم الواجهة والألوان') : null;
    const tDb = !isFix && s.analysisStep ? task('db', 'نموذج البيانات', { mergedInto: 'requirements' }) : null;
    const tMem = s.useMemory ? task('memory', 'البحث في الذاكرة عن حلول سابقة') : null;
    const tCode = task(isFix ? 'fix' : 'code', isFix ? 'إصلاح الأخطاء' : 'بناء التطبيق');
    const tRev = s.reviewStep ? task('review', 'مراجعة آلية للنتيجة') : null;
    const tDocs = !isFix && s.docsStep ? task('docs', 'دليل الاستخدام') : null;
    for (const t of run.plan) { if (['memory', 'review'].includes(t.role)) continue; const c = choose(t.role === 'db' ? 'requirements' : t.role); t.model = c.modelId; t.reason = c.reason; t.choice = c; }
    emit();

    // ---- 1. requirements (+ data model) ----
    let spec = analyzeHeuristic(opts.request, lang);
    if (tReq) {
      tReq.status = 'running'; emit(tReq);
      const r = await this.ask('requirements', PROMPTS.requirements(opts.request), { ownerId, allowedTypes, choice: tReq.choice, arch: opts.architect || null, router: opts.router || null });
      const v = validSpec(r.out);
      if (v) spec = v;
      tReq.status = v ? 'done' : 'fallback'; tReq.model = r.model ? r.model.id : tReq.model; tReq.ms = r.ms;
      if (!v) tReq.note = r.error ? `model error: ${r.error.slice(0, 160)}` : 'model answer was not valid JSON; used rule-based analysis';
      if (r.model) this.memory.recordPerf('requirements', r.model.id, { ok: !!v, ms: r.ms });
      if (tDb) { tDb.status = spec.entities.length ? 'done' : 'skipped'; tDb.model = tReq.model; }
      emit(tReq);
    }
    run.spec = spec;

    // ---- 2. design ----
    let design = null;
    if (tUi) {
      tUi.status = 'running'; emit(tUi);
      const r = await this.ask('ui', PROMPTS.ui(opts.request, spec), { ownerId, allowedTypes, choice: tUi.choice, arch: opts.architect || null, router: opts.router || null });
      design = validDesign(r.out);
      tUi.status = design ? 'done' : 'fallback'; tUi.model = r.model ? r.model.id : tUi.model; tUi.ms = r.ms;
      if (r.model) this.memory.recordPerf('ui', r.model.id, { ok: !!design, ms: r.ms });
      emit(tUi);
    }
    run.design = design;

    // ---- 3. memory ----
    let hits = [];
    if (tMem) {
      const q = `${opts.request} ${spec.type} ${spec.features.join(' ')}`;
      hits = isFix ? this.memory.search(opts.request, { ownerId, kinds: ['fix'], limit: 3 })
        : this.memory.search(q, { ownerId, kinds: ['template', 'component'], limit: 4 });
      this.memory.markUsed(hits.map((h) => h.id));
      run.memoryHits = hits.map((h) => ({ id: h.id, kind: h.kind, title: h.title, shared: h.shared }));
      tMem.status = hits.length ? 'done' : 'empty'; tMem.found = hits.length; emit(tMem);
    }

    // ---- 4. code (or fix) ----
    const context = this.contextFor({ spec: tReq ? spec : null, design, hits, isFix });
    const codeChoice = tCode.choice; const codeId = await this.ready(codeChoice);
    tCode.status = 'running'; emit(tCode);
    let final = null, lastErr = null;
    const pass = (ev) => { if (ev.type === 'done') { final = ev; return; } if (ev.type === 'error') { lastErr = ev; return; } onEvent(ev); };
    const tc0 = Date.now();
    // A user-chosen engine (opts.prefer + opts.context) goes first; the core's own pick stays as failover.
    const mergedCtx = [opts.context, context].filter(Boolean).join('\n\n');
    const preferList = (ids) => { const l = [...(opts.prefer || []), ...ids.filter(Boolean)]; return l.length ? [...new Set(l)] : null; };
    try { await this.engine.start({ ...opts, context: mergedCtx, prefer: preferList([codeId]) }, pass); }
    catch (e) { run.status = 'failed'; run.error = e.message; tCode.status = 'failed'; this.saveRun(run); throw e; }
    if (!final) {
      tCode.status = 'failed'; run.status = 'failed'; run.error = lastErr ? lastErr.message : 'build failed'; run.ms = Date.now() - t0; emit(tCode);
      if (codeChoice.modelId) this.memory.recordPerf(tCode.role, codeChoice.modelId, { ok: false, ms: Date.now() - tc0 });
      onEvent(lastErr || { type: 'error', kind: 'error', message: run.error, resumable: true });
      return lastErr;
    }
    tCode.status = 'done'; tCode.model = final.model.id; tCode.version = final.version; emit(tCode);

    // ---- 5. review + fix ----
    let review = null;
    if (tRev) {
      review = reviewHtml(final.html, { lang });
      tRev.status = review.ok ? 'done' : 'issues'; tRev.result = { score: review.score, errors: review.errors, warnings: review.warnings }; emit(tRev);
      this.memory.recordPerf(tCode.role, final.model.id, { ok: review.ok, score: review.score, ms: Date.now() - tc0 });
      let round = 0;
      while (!review.ok && s.autoFix && round < s.maxFixRounds) {
        round++;
        const tFix = task('fix', `إصلاح تلقائي (جولة ${round})`);
        const fc = choose('fix'); tFix.model = fc.modelId; tFix.reason = fc.reason;
        const errs = review.issues.filter((x) => x.severity === 'error');
        const known = this.memory.search(errs.map((e) => `${e.code} ${e.message}`).join(' '), { ownerId, kinds: ['fix'], limit: 2 });
        tFix.status = 'running'; emit(tFix);
        const fixId = await this.ready(fc);
        let fixed = null, fixErr = null;
        const tf0 = Date.now();
        await this.engine.start({
          ...opts, isFix: true, rebuild: false, confirmRebuild: false, currentHtml: null,
          request: errs.map((e) => `- [${e.code}] ${e.message}`).join('\n'),
          context: [opts.context, known.length ? `Fixes that worked before for similar errors:\n${known.map((k) => `- ${k.content.slice(0, 500)}`).join('\n')}` : ''].filter(Boolean).join('\n\n'),
          prefer: preferList([fixId]),
        }, (ev) => { if (ev.type === 'done') fixed = ev; else if (ev.type === 'error') fixErr = ev; else onEvent(ev); });
        if (!fixed) { tFix.status = 'failed'; tFix.note = fixErr ? fixErr.message : 'fix failed'; emit(tFix); break; }
        const after = reviewHtml(fixed.html, { lang });
        const resolved = errs.filter((e) => !after.issues.some((x) => x.code === e.code));
        this.memory.recordPerf('fix', fixed.model.id, { ok: after.ok, score: after.score, ms: Date.now() - tf0 });
        if (s.learn && resolved.length) {
          this.memory.add({ kind: 'fix', ownerId, projectId: opts.project.id, title: `fix: ${resolved.map((e) => e.code).join(', ')}`, tags: resolved.map((e) => e.code).join(' '),
            content: `Errors: ${resolved.map((e) => e.message).join(' | ')}\nFixed by ${fixed.model.label || fixed.model.id} in version ${fixed.version}. ${fixed.summary || ''}`, meta: { codes: resolved.map((e) => e.code), version: fixed.version } });
        }
        tFix.status = after.ok ? 'done' : 'partial'; tFix.version = fixed.version; tFix.result = { score: after.score, errors: after.errors }; emit(tFix);
        if (after.score >= review.score) { final = { ...fixed, name: fixed.name || final.name }; review = after; }
      }
    }
    run.review = review;

    // ---- 6. docs ----
    if (tDocs) {
      tDocs.status = 'running'; emit(tDocs);
      const r = await this.ask('docs', PROMPTS.docs(spec, lang), { ownerId, allowedTypes, choice: tDocs.choice, json: false, arch: opts.architect || null, router: opts.router || null });
      tDocs.status = r.out ? 'done' : 'failed'; tDocs.model = r.model ? r.model.id : tDocs.model;
      if (r.out) { this.engine.addMsg(ownerId, opts.project.id, { r: 'sys', k: 'docs', t: r.out.slice(0, 3000) }); final.docs = r.out.slice(0, 3000); }
      if (r.model) this.memory.recordPerf('docs', r.model.id, { ok: !!r.out, ms: r.ms });
      emit(tDocs);
    }

    // ---- 7. learn ----
    if (s.learn) {
      const base = { ownerId, projectId: opts.project.id };
      if (!isFix && (!review || review.ok)) {
        this.memory.add({ ...base, kind: 'template', title: final.name || spec.type, tags: `${spec.type} ${spec.features.join(' ')}`, content: final.html, score: review ? review.score : null,
          searchText: `${opts.request} ${spec.summary}`, meta: { version: final.version, model: final.model.id, type: spec.type } });
        for (const c of extractComponents(final.html)) this.memory.add({ ...base, kind: 'component', title: c.title, tags: spec.type, content: c.content, searchText: opts.request, meta: { from: final.name, version: final.version } });
      }
      this.memory.add({ ...base, kind: 'settings', title: `settings: ${final.name || opts.project.id}`, tags: spec.type, content: JSON.stringify({ lang, complexity, type: spec.type, models: Object.fromEntries(run.plan.filter((t) => t.model).map((t) => [t.role, t.model])) }) });
      if (review) this.memory.add({ ...base, kind: 'test', title: `review v${final.version}: ${review.ok ? 'passed' : 'issues'}`, tags: review.issues.map((i) => i.code).join(' '), content: JSON.stringify({ version: final.version, score: review.score, issues: review.issues }), score: review.score });
    }

    const AR = { requirements: 'تحليل المتطلبات', ui: 'التصميم', db: 'البيانات', memory: 'الذاكرة', code: 'البناء', review: 'المراجعة', fix: 'الإصلاح', docs: 'التوثيق' };
    const summary = run.plan.filter((t) => t.status !== 'pending').map((t) => `${lang === 'en' ? t.role : AR[t.role] || t.role}${t.model && !['memory', 'review'].includes(t.role) ? ` ← ${t.model}` : ''}${t.role === 'review' && t.result ? ` ${Math.round(t.result.score * 100)}%` : ''}${t.role === 'memory' ? ` (${t.found || 0})` : ''}`).join(' · ');
    this.engine.addMsg(ownerId, opts.project.id, { r: 'sys', k: 'core', t: `${lang === 'en' ? 'AI Core' : 'العقل المركزي'}: ${summary}` });
    run.status = 'done'; run.ms = Date.now() - t0; emit();
    const done = { ...final, core: { runId: run.id, plan: run.plan.map(({ choice, ...t }) => t), review, memoryHits: run.memoryHits || [], spec } };
    onEvent(done);
    return done;
  }

  contextFor({ spec, design, hits, isFix }) {
    const out = [];
    if (spec) {
      out.push('AI Core plan (follow it):');
      out.push(`- App type: ${spec.type}${spec.summary ? ` — ${spec.summary}` : ''}`);
      if (spec.features.length) out.push(`- Features (all must work): ${spec.features.join('; ')}`);
      if (spec.screens.length) out.push(`- Screens: ${spec.screens.join('; ')}`);
      if (spec.entities.length) out.push(`- Data model (keep it in JavaScript arrays/objects): ${spec.entities.map((e) => `${e.name}(${e.fields.join(', ')})`).join('; ')}`);
    }
    if (design) out.push(`- Design: ${design.style}. ${design.layout} Colours: ${Object.entries(design.palette).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
    if (!isFix && hits.length) {
      out.push('Reusable parts from earlier apps that worked (adapt them to this request; do not copy unrelated content):');
      let budget = 7000;
      for (const h of hits) {
        const c = h.kind === 'template' ? h.content.replace(/<script[\s\S]*?<\/script>/gi, '<script>/* … */</script>').slice(0, 3500) : h.content.slice(0, 1800);
        if (budget - c.length < 0) break; budget -= c.length;
        out.push(`<reference kind="${h.kind}" title="${String(h.title).replace(/"/g, '')}">\n${c}\n</reference>`);
      }
    }
    if (isFix && hits.length) out.push(`Fixes that worked before for similar errors:\n${hits.map((k) => `- ${k.content.slice(0, 500)}`).join('\n')}`);
    return out.join('\n');
  }
}

module.exports = { AICore, reviewHtml, analyzeHeuristic, validSpec, validDesign, DEFAULTS };
