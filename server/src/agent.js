// Agent API, following the contract of the "Code Live" agent package:
//   GET  /api/agent/capabilities -> { capabilities, executionReady, worker, policy }
//   POST /api/agent/build        { projectId, prompt, files } -> { message, files, testsPassed, ... }
// Rules carried over from that package and enforced here:
//   - the session and the project's ownership come from the platform, never from the browser;
//   - a fixed set of capabilities is granted; deleting, external network, paid services and
//     production deploys are not part of a build (they need the user's separate approval:
//     publishing is its own gated action in Bannaa Publish);
//   - the job runs in an isolated worker: the external one at AGENT_WORKER_URL when configured
//     (same /v1/build contract and policy as the package), otherwise Bannaa's own build engine;
//   - success is never claimed without verified output files AND a test result;
//   - every operation is written to the audit log; secrets never leave the server.
'use strict';
const { splitHtml, combineFiles, cleanFiles } = require('./files');
const { reviewHtml } = require('./core');

const CAPABILITIES = Object.freeze(['files.read', 'files.create', 'files.update', 'build.run', 'tests.run', 'preview.refresh']);
const POLICY = Object.freeze({
  isolatedWorkspace: true, denyCrossProjectAccess: true, requireApprovalForDelete: true, requireApprovalForExternalNetwork: true,
  requireApprovalForPaidServices: true, requireApprovalForProductionDeploy: true, noSecretExposure: true, auditEveryOperation: true,
});
const SAFE_ID = /^[\w-]{1,80}$/;
const err = (status, code, message) => Object.assign(new Error(message), { status, code });

class Agent {
  constructor({ store, engine, core, local, manager, auth, env = process.env, fetchImpl = fetch }) {
    Object.assign(this, { store, engine, core, local, manager, auth, env, fetch: fetchImpl });
  }
  worker() { const url = (this.env.AGENT_WORKER_URL || '').replace(/\/+$/, ''), token = this.env.AGENT_WORKER_TOKEN || ''; return url && token ? { url, token } : null; }

  capabilities(user, allowedTypes) {
    const w = this.worker();
    const models = this.manager.candidates(allowedTypes, null).length;
    const localInstalled = this.local && allowedTypes.includes('internal') ? Object.keys(this.local.state.installed).length : 0;
    return { capabilities: CAPABILITIES, executionReady: !!w || models + localInstalled > 0, worker: w ? 'external' : 'internal', policy: POLICY };
  }

  /** Run one build. Resolves only with verified files and a test result; otherwise rejects. */
  async build(user, body, { allowedTypes, lang = 'ar', resolveEngine = null, router = null } = {}) {
    const { prompt, projectId } = body || {};
    if (typeof prompt !== 'string' || !prompt.trim()) throw err(400, 'bad_prompt', 'تعليمات البناء مطلوبة.');
    if (prompt.length > 20000) throw err(400, 'bad_prompt', 'تعليمات البناء أطول من 20000 حرف.');
    if (!SAFE_ID.test(String(projectId || ''))) throw err(400, 'bad_project', 'معرّف المشروع مطلوب.');
    const files = cleanFiles(body.files || {});
    // Ownership: projects live under the signed-in user's own folder, so another user's project id simply does not exist here.
    const pr = this.store.getProject(user.id, projectId);
    if (pr && pr.archived) throw err(409, 'archived', 'هذا المشروع مؤرشف.');
    const html = files['index.html'] ? combineFiles(files) : null;
    const audit = (event, detail) => this.auth.log(event, { userId: user.id, detail: { projectId, ...detail } });
    audit('agent_build_started', { worker: this.worker() ? 'external' : 'internal', files: Object.keys(files), prompt: prompt.slice(0, 200) });
    try {
      const out = this.worker() ? await this.viaWorker(user, projectId, prompt, files, html) : await this.viaEngine(user, projectId, prompt, html, { allowedTypes, lang, pr, resolveEngine, router });
      audit('agent_build_done', { version: out.version, testsPassed: out.testsPassed, files: Object.keys(out.files) });
      return out;
    } catch (e) { audit('agent_build_failed', { code: e.code || 'error', message: String(e.message).slice(0, 300) }); throw e; }
  }

  /** The package's external worker contract: POST {url}/v1/build with Bearer token and the policy. */
  async viaWorker(user, projectId, prompt, files, html) {
    const w = this.worker();
    let res, result;
    try {
      res = await this.fetch(`${w.url}/v1/build`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.token}` },
        body: JSON.stringify({ projectId, userId: user.id, prompt, files, capabilities: CAPABILITIES, policy: POLICY }),
        signal: AbortSignal.timeout(+(this.env.AGENT_WORKER_TIMEOUT_MS || 120000)),
      });
      result = await res.json().catch(() => ({}));
    } catch (e) { throw err(502, 'worker_unreachable', `تعذر الاتصال بمحرك البناء: ${e.message}`); }
    if (!res.ok) throw err(res.status, 'worker_refused', result.error || 'محرك البناء رفض تنفيذ الطلب.');
    if (!result || typeof result.files !== 'object' || typeof result.testsPassed !== 'boolean') throw err(502, 'worker_invalid', 'استجابة محرك البناء لا تحتوي نتيجة تحقق صالحة.');
    const outFiles = cleanFiles(result.files);
    const merged = { ...files, ...outFiles };
    if (!merged['index.html']) throw err(502, 'worker_invalid', 'استجابة محرك البناء لا تحتوي index.html.');
    // Persist a versioned snapshot of what the worker returned.
    const outHtml = combineFiles(merged);
    this.engine.ensureProject({ id: projectId, name: projectId, base: prompt.slice(0, 2000) }, html, user.id);
    const version = this.store.addVersion(user.id, projectId, { html: outHtml, note: prompt.slice(0, 120), model: 'agent worker' });
    this.engine.addMsg(user.id, projectId, { r: 'user', t: prompt });
    this.engine.addMsg(user.id, projectId, { r: 'ai', t: result.message || 'انتهى محرك البناء من تنفيذ المهمة.', v: version, model: 'agent worker' });
    return { message: result.message || 'انتهى محرك البناء من تنفيذ المهمة.', files: merged, testsPassed: result.testsPassed, version, worker: 'external' };
  }

  /** Bannaa's own isolated worker: the build engine (through the AI Core when it is on), then the automatic tests. */
  async viaEngine(user, projectId, prompt, html, { allowedTypes, lang, pr, resolveEngine = null, router = null }) {
    // Files edited in the workspace become a version first, so the build starts from exactly what the user has.
    if (pr && html && pr.cur) {
      const latest = this.store.getVersion(user.id, projectId, pr.cur);
      if (latest !== html) this.store.addVersion(user.id, projectId, { html, note: 'ملفات من مساحة العمل', model: null });
    }
    const existing = this.store.getProject(user.id, projectId);
    const complexity = require('./buildEngine').complexityOf({ request: prompt, isFix: false, hasBase: !!(existing && existing.cur) });
    const useCore = this.core && this.core.settings().enabled;
    if (!useCore && this.local) { try { await this.local.ensureForTask(complexity, allowedTypes); } catch { /* the router reports if nothing can run */ } }
    let done = null, failure = null;
    const onEvent = (ev) => { if (ev.type === 'done') done = ev; else if (ev.type === 'error') failure = ev; };
    const opts = { ownerId: user.id, allowedTypes, complexity, project: { id: projectId, name: (existing && existing.name) || prompt.slice(0, 40), base: prompt.slice(0, 2000) }, request: prompt, isFix: false, lang, currentHtml: html };
    // Engine chosen by the user (Benaa Auto / Core-1 / Pro-X / Flash): its backends go first, its instructions join the prompt.
    const eng = resolveEngine ? resolveEngine(prompt, complexity) : null;
    if (router) opts.router = router;
    if (eng) Object.assign(opts, { prefer: eng.prefer, call: eng.call, architect: eng.architect, context: eng.instructions ? `Engine instructions (${eng.label}): ${eng.instructions}` : '', engine: { id: eng.id, label: eng.label } });
    await (useCore ? this.core.build(opts, onEvent) : this.engine.start(opts, onEvent));
    if (!done) throw err(failure && failure.kind === 'unavailable' ? 503 : 502, failure ? failure.kind : 'build_failed', failure ? `لم يتم تنفيذ البناء فعلياً: ${failure.message}` : 'لم يتم تنفيذ البناء فعلياً.');
    const review = reviewHtml(done.html, { lang });
    return {
      message: done.summary || 'اكتمل البناء.', files: splitHtml(done.html), testsPassed: review.ok,
      tests: { score: review.score, errors: review.errors, warnings: review.warnings, issues: review.issues },
      version: done.version, model: eng ? eng.label : done.model ? (done.model.label || done.model.id) : null, ...(eng ? { engine: eng.id, routedTo: eng.routedTo } : {}), worker: 'internal',
    };
  }
}

module.exports = { Agent, CAPABILITIES, POLICY };
