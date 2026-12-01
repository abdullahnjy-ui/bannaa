// HTTP API for Bannaa: accounts, owner-scoped projects, protected build
// endpoints, the admin API for the Control Center, and the static web files.
// No external dependencies.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('./store');
const { ModelManager } = require('./modelManager');
const { ModelRouter } = require('./router');
const { BuildEngine, complexityOf } = require('./buildEngine');
const { LocalModels } = require('./localModels');
const { Auth, AuthError, cleanLimits } = require('./auth');
const { RateLimiter } = require('./rateLimit');
const { Mailer } = require('./mailer');
const system = require('./system');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const COOKIE = 'bannaa_sid';
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'SAMEORIGIN',
  'permissions-policy': 'camera=(), geolocation=(), payment=()',
  // Inline scripts are needed by the single-file pages and by the generated apps
  // previewed in sandboxed srcdoc iframes; network access stays limited to this server.
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' about: blob: data:; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
};

function createApp({
  models, dataDir, webDir, adminToken, env = process.env, healthLoop = true,
  publicUrl = env.PUBLIC_URL || '', trustProxy = env.TRUST_PROXY === '1',
  cookieSecure = env.COOKIE_SECURE === '1' || /^https:/.test(env.PUBLIC_URL || ''),
  bootstrapAdmin = env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, name: env.ADMIN_NAME || 'Admin' } : null,
  mailer = null, local: localOpts = {},
} = {}) {
  const store = new Store(dataDir);
  const auth = new Auth(dataDir);
  const limiter = new RateLimiter();
  const mail = mailer || new Mailer({ dir: store.p('outbox'), env });
  // Models added from the Control Center are kept in data/models.custom.json.
  const custom = store.readJSON(store.p('models.custom.json'), []);
  const manager = new ModelManager({ models: [...models, ...custom.filter((c) => !models.some((m) => m.id === c.id))], store, env });
  const router = new ModelRouter({ manager, store });
  const engine = new BuildEngine({
    router, store,
    onUsage: (job, model, usage) => { if (job.ownerId && job.ownerId !== 'local') auth.recordTokens(job.ownerId, model.type, usage); },
  });
  if (healthLoop) manager.startHealthLoop();
  const local = new LocalModels({ store, manager, env, log: (event, o) => auth.log(event, o), ...localOpts });

  const ready = (async () => {
    if (bootstrapAdmin && !auth.listUsers('').some((u) => u.role === 'admin')) {
      try {
        const u = await auth.register({ ...bootstrapAdmin, role: 'admin' });
        auth.log('admin_bootstrap', { userId: u.id, email: u.email });
      } catch (e) { console.error('Could not create the bootstrap admin:', e.message); }
    }
    const admin = auth.listUsers('').filter((u) => u.role === 'admin').pop(); // oldest admin
    if (admin) {
      const n = store.migrateLegacyProjects(admin.id);
      if (n) auth.log('legacy_projects_migrated', { userId: admin.id, detail: `${n} project(s) from phase 1 assigned to ${admin.email}` });
    }
  })();

  // ---------- helpers ----------
  const platform = () => ({ registration: auth.registrationOpen() ? 'open' : 'closed', maxConcurrentBuilds: auth.getSetting('maxConcurrentBuilds', 4), defaultLimits: auth.defaultLimits() });
  const send = (res, code, body, headers = {}) => {
    res.writeHead(code, { ...SECURITY_HEADERS, ...headers });
    res.end(body);
  };
  const json = (res, code, obj, headers = {}) => send(res, code, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  const fail = (res, e) => json(res, e.status || 400, { error: e.message, code: e.code || 'error' });
  const body = (req, limit = 8 * 1048576) => new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413, code: 'too_large' })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400, code: 'bad_json' })); } });
    req.on('error', reject);
  });
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
  const ipOf = (req) => (trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || '?';
  const setSession = (token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`;
  const clearSession = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecure ? '; Secure' : ''}`;
  const tokenOk = (req) => {
    if (!adminToken) return false;
    const h = String(req.headers.authorization || '');
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    const a = Buffer.from(t), b = Buffer.from(adminToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const limited = (res, r, what) => json(res, 429, { error: `Too many ${what}. Try again in ${r.retryAfter} seconds.`, code: 'rate_limited', retryAfter: r.retryAfter }, { 'retry-after': String(r.retryAfter) });
  const sse = (res) => {
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let last = 0, pending = null, timer = null;
    const flushText = () => { timer = null; if (pending) { res.write(`data: ${JSON.stringify(pending)}\n\n`); pending = null; last = Date.now(); } };
    return (ev) => {
      if (res.writableEnded || res.destroyed) return;
      if (ev.type === 'text') { pending = ev; if (Date.now() - last > 200) flushText(); else if (!timer) timer = setTimeout(flushText, 200); return; }
      if (timer) { clearTimeout(timer); flushText(); }
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };
  };
  // Which model types this account may use: the GPU server (internal) and paid APIs (external) are separate permissions.
  const allowedFor = (u) => [u.canUseInternal ? 'internal' : null, u.canUseExternal ? 'external' : null].filter(Boolean);
  const projectSummary = (p) => ({ id: p.id, name: p.name, base: p.base, created: p.created, updated: p.updated, cur: p.cur, versions: (p.versions || []).length, archived: !!p.archived, lastModel: (p.versions || []).slice(-1)[0]?.model || null });
  const jobView = ({ prompt, partial, ...j }) => ({ ...j, keptChars: (partial || '').length });

  async function handle(req, res) {
    await ready;
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;
    const ip = ipOf(req);
    const isApi = p.startsWith('/api/');

    if (isApi) {
      const r = limiter.hit(`ip:${ip}`, 600, 60000);
      if (!r.ok) { if (r.retryAfter > 55) auth.log('rate_limited', { ip, detail: 'api burst' }); return limited(res, r, 'requests'); }
      // CSRF: state-changing calls must carry a header a cross-site form or image cannot set.
      if (m !== 'GET' && m !== 'HEAD' && req.headers['x-bannaa'] !== '1' && !tokenOk(req)) {
        return json(res, 403, { error: 'Missing x-bannaa header', code: 'csrf' });
      }
    }
    const sid = cookies(req)[COOKIE];
    const user = auth.userFromSession(sid);
    const viaToken = tokenOk(req);
    const isAdmin = viaToken || (user && user.role === 'admin');

    // ---------- public ----------
    if (p === '/api/health') return json(res, 200, { ok: true, service: 'bannaa', auth: true, registration: platform().registration, models: manager.snapshot().map((x) => ({ id: x.id, type: x.type, status: x.status, usable: x.usable })) });

    if (p === '/api/auth/register' && m === 'POST') {
      const b = await body(req, 64 * 1024);
      if (b.website) { auth.log('bot_blocked', { ip, detail: 'honeypot' }); return json(res, 200, { ok: true }); } // silently drop bots
      if (!auth.registrationOpen()) return json(res, 403, { error: 'Registration is closed. Ask the administrator for an account.', code: 'registration_closed' });
      const r = limiter.hit(`reg:${ip}`, 5, 3600000);
      if (!r.ok) { auth.log('rate_limited', { ip, detail: 'register' }); return limited(res, r, 'sign-ups from this network'); }
      try {
        const u = await auth.register({ email: b.email, name: b.name, password: b.password, lang: b.lang });
        auth.log('register', { userId: u.id, email: u.email, ip });
        const s = auth.createSession(u.id, ip, req.headers['user-agent']);
        return json(res, 201, { user: u }, { 'set-cookie': setSession(s.token, s.maxAge) });
      } catch (e) { return fail(res, e); }
    }
    if (p === '/api/auth/login' && m === 'POST') {
      const b = await body(req, 64 * 1024);
      const email = String(b.email || '').trim().toLowerCase();
      const rIp = limiter.hit(`login-ip:${ip}`, 30, 900000);
      if (!rIp.ok) { auth.log('rate_limited', { ip, email, detail: 'login ip' }); return limited(res, rIp, 'sign-in attempts'); }
      const lock = limiter.peek(`login-fail:${email}`, 5, 900000);
      if (!lock.ok) { auth.log('login_locked', { ip, email }); return limited(res, lock, 'failed sign-in attempts for this account'); }
      const r = await auth.login(email, b.password);
      if (!r.ok) {
        if (r.reason === 'disabled') { auth.log('login_disabled', { ip, email, userId: r.user.id }); return json(res, 403, { error: 'This account is disabled. Contact the administrator.', code: 'disabled' }); }
        limiter.hit(`login-fail:${email}`, 5, 900000);
        auth.log('login_failed', { ip, email });
        return json(res, 401, { error: 'Email or password is incorrect.', code: 'bad_credentials' });
      }
      limiter.reset(`login-fail:${email}`);
      auth.log('login', { ip, email, userId: r.user.id });
      const s = auth.createSession(r.user.id, ip, req.headers['user-agent']);
      return json(res, 200, { user: r.user }, { 'set-cookie': setSession(s.token, s.maxAge) });
    }
    if (p === '/api/auth/logout' && m === 'POST') {
      auth.destroySession(sid);
      if (user) auth.log('logout', { userId: user.id, email: user.email, ip });
      return json(res, 200, { ok: true }, { 'set-cookie': clearSession() });
    }
    if (p === '/api/auth/forgot' && m === 'POST') {
      const b = await body(req, 16 * 1024);
      const email = String(b.email || '').trim().toLowerCase();
      const r1 = limiter.hit(`forgot-ip:${ip}`, 10, 3600000), r2 = limiter.hit(`forgot:${email}`, 3, 3600000);
      if (!r1.ok || !r2.ok) { auth.log('rate_limited', { ip, email, detail: 'forgot' }); return limited(res, r1.ok ? r2 : r1, 'reset requests'); }
      const r = auth.requestReset(email);
      auth.log('reset_requested', { ip, email, userId: r ? r.user.id : null, detail: r ? 'sent' : 'no active account' });
      if (r) {
        const link = `${publicUrl || `http://${req.headers.host}`}/?reset=${r.token}`;
        try { await mail.send({ to: r.user.email, subject: 'Bannaa password reset', text: `Reset your Bannaa password (valid 30 minutes):\n${link}\n\nIf you did not ask for this, ignore this email.` }); }
        catch (e) { auth.log('mail_failed', { email, detail: e.message }); }
      }
      // Same answer whether or not the account exists, so emails cannot be probed.
      return json(res, 200, { ok: true });
    }
    if (p === '/api/auth/reset' && m === 'POST') {
      const b = await body(req, 16 * 1024);
      const r = limiter.hit(`reset-ip:${ip}`, 20, 3600000);
      if (!r.ok) return limited(res, r, 'reset attempts');
      try {
        const u = await auth.resetPassword(b.token, b.password);
        auth.log('password_reset', { userId: u.id, email: u.email, ip });
        return json(res, 200, { ok: true });
      } catch (e) { auth.log('reset_failed', { ip, detail: e.code }); return fail(res, e); }
    }

    // ---------- signed-in users ----------
    const needUser = () => { if (!user) { json(res, 401, { error: 'Please sign in.', code: 'auth_required' }); return false; } return true; };

    if (p === '/api/me' && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, { user, usage: auth.usageSummary(user.id), limits: auth.limitsFor(user), running: engine.runningFor(user.id) });
    }
    if (p === '/api/me' && m === 'PUT') {
      if (!needUser()) return;
      try { const b = await body(req, 16 * 1024); return json(res, 200, { user: auth.updateProfile(user.id, b) }); } catch (e) { return fail(res, e); }
    }
    if (p === '/api/me/password' && m === 'POST') {
      if (!needUser()) return;
      const b = await body(req, 16 * 1024);
      const r = limiter.hit(`pw:${user.id}`, 10, 3600000);
      if (!r.ok) return limited(res, r, 'password changes');
      try { await auth.changePassword(user.id, b.current, b.next, sid); auth.log('password_changed', { userId: user.id, email: user.email, ip }); return json(res, 200, { ok: true }); }
      catch (e) { auth.log('password_change_failed', { userId: user.id, ip }); return fail(res, e); }
    }
    if (p === '/api/me/jobs' && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, store.listJobs((j) => j.ownerId === user.id).slice(0, 200).map(jobView));
    }

    let mm;
    if (p === '/api/projects' && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, store.listProjects(user.id).map(projectSummary));
    }
    if (p === '/api/projects/import' && m === 'POST') {
      if (!needUser()) return;
      const b = await body(req);
      const r = limiter.hit(`import:${user.id}`, 50, 3600000);
      if (!r.ok) return limited(res, r, 'imports');
      let id = SAFE_ID.test(b.id || '') ? b.id : 'p' + Date.now().toString(36);
      if (store.getProject(user.id, id)) id = id.slice(0, 60) + '-' + crypto.randomBytes(3).toString('hex');
      const pr = { id, ownerId: user.id, name: String(b.name || 'Imported').slice(0, 80), base: String(b.base || '').slice(0, 20000), created: Date.now(), updated: Date.now(), versions: [], cur: 0, history: [], msgs: Array.isArray(b.msgs) ? b.msgs.slice(-100).map((x) => ({ r: ['user', 'ai', 'sys'].includes(x.r) ? x.r : 'sys', t: String(x.t || '').slice(0, 4000), v: x.v || undefined, model: x.model ? String(x.model).slice(0, 80) : undefined })) : [] };
      store.saveProject(pr);
      for (const v of (Array.isArray(b.versions) ? b.versions : b.html ? [{ html: b.html }] : []).slice(-30)) {
        if (typeof v.html === 'string' && v.html.length < 3e6) store.addVersion(user.id, id, { html: v.html, note: String(v.note || 'imported').slice(0, 120), model: v.model ? String(v.model).slice(0, 80) : null });
      }
      auth.log('project_imported', { userId: user.id, detail: id });
      return json(res, 201, projectSummary(store.getProject(user.id, id)));
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)$/))) {
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      if (!pr || pr.archived) return json(res, 404, { error: 'Project not found', code: 'not_found' });
      if (m === 'GET') return json(res, 200, { ...projectSummary(pr), versionList: pr.versions, msgs: pr.msgs || [] });
      if (m === 'PUT') {
        const b = await body(req, 16 * 1024);
        if (b.name !== undefined) pr.name = String(b.name).trim().slice(0, 80) || pr.name;
        if (b.cur !== undefined) { const c = +b.cur; if (!Number.isInteger(c) || c < 1 || c > pr.versions.length) return json(res, 400, { error: 'invalid version' }); pr.cur = c; }
        pr.updated = Date.now(); store.saveProject(pr);
        return json(res, 200, projectSummary(pr));
      }
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/archive$/)) && m === 'POST') {
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      if (!pr) return json(res, 404, { error: 'Project not found', code: 'not_found' });
      pr.archived = Date.now(); store.saveProject(pr); // files are kept; admins can still see it
      auth.log('project_archived', { userId: user.id, detail: pr.id });
      return json(res, 200, { ok: true });
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/versions\/(\d+)$/)) && m === 'GET') {
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      const h = pr && !pr.archived ? store.getVersion(user.id, mm[1], +mm[2]) : null;
      if (h == null) return json(res, 404, { error: 'not found', code: 'not_found' });
      return send(res, 200, h, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/jobs$/)) && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, store.listJobs((j) => j.ownerId === user.id && j.projectId === mm[1] && j.status !== 'done').map(jobView));
    }

    // ---------- protected build engine ----------
    const buildGate = () => {
      if (!allowedFor(user).length) throw new AuthError('no_permission', 'Your account is not allowed to use any AI model. Contact the administrator.', 403);
      const running = engine.runningFor(user.id);
      auth.checkQuota(user, running); // throws AuthError
      const max = platform().maxConcurrentBuilds;
      if (engine.runningTotal() >= max) throw new AuthError('capacity', `The platform is at capacity (${max} builds running). Try again in a minute.`, 503);
    };
    if (p === '/api/build' && m === 'POST') {
      if (!needUser()) return;
      const b = await body(req);
      if (!b.request || !b.project || !SAFE_ID.test(b.project.id || '')) return json(res, 400, { error: 'request and a valid project.id are required', code: 'bad_request' });
      try { buildGate(); } catch (e) { auth.log('build_refused', { userId: user.id, ip, detail: e.code }); return fail(res, e); }
      auth.recordBuildStart(user.id);
      const ev = sse(res);
      // Start a local model on demand (cost rule: nothing stays loaded when unused).
      const existing = store.getProject(user.id, b.project.id);
      const complexity = complexityOf({ request: b.request, isFix: !!b.isFix, hasBase: !!(existing && existing.cur) && !b.rebuild });
      try {
        const started = await local.ensureForTask(complexity, allowedFor(user));
        if (started) ev({ type: 'stage', stage: 'local-model', model: 'local-' + started, complexity });
      } catch (e) { auth.log('local_model_start_failed', { userId: user.id, detail: e.message }); }
      try {
        await engine.start({
          ownerId: user.id, allowedTypes: allowedFor(user), complexity,
          project: { id: b.project.id, name: String(b.project.name || '').slice(0, 80), base: String(b.project.base || '').slice(0, 20000) },
          request: String(b.request).slice(0, 20000), isFix: !!b.isFix, lang: b.lang === 'en' ? 'en' : 'ar',
          currentHtml: typeof b.currentHtml === 'string' && b.currentHtml.length < 3e6 ? b.currentHtml : null,
          rebuild: !!b.rebuild, confirmRebuild: !!b.confirmRebuild,
        }, ev);
      } catch (e) { ev({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false }); }
      return res.end();
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/resume$/)) && m === 'POST') {
      if (!needUser()) return;
      const j = store.getJob(mm[1]);
      if (!j || (j.ownerId !== user.id && !isAdmin)) { if (j) auth.log('forbidden_access', { userId: user.id, ip, detail: `resume ${mm[1]}` }); return json(res, 404, { error: 'not found', code: 'not_found' }); }
      try { buildGate(); } catch (e) { return fail(res, e); }
      const ev = sse(res);
      try { await local.ensureForTask(j.complexity || 'complex', allowedFor(user)); } catch (e) { auth.log('local_model_start_failed', { userId: user.id, detail: e.message }); }
      try { await engine.resume(mm[1], ev, { ownerId: user.id, isAdmin, allowedTypes: allowedFor(user) }); }
      catch (e) { ev({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false }); }
      return res.end();
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/)) && m === 'POST') {
      if (!needUser()) return;
      return json(res, 200, { cancelled: engine.cancel(mm[1], { ownerId: user.id, isAdmin }) });
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)$/)) && m === 'GET') {
      if (!needUser()) return;
      const j = store.getJob(mm[1]);
      if (!j || (j.ownerId !== user.id && !isAdmin)) return json(res, 404, { error: 'not found', code: 'not_found' });
      return json(res, 200, jobView(j));
    }

    // ---------- admin ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin) {
        auth.log('admin_denied', { userId: user ? user.id : null, ip, detail: `${m} ${p}` });
        return json(res, user ? 403 : 401, { error: user ? 'Administrators only.' : 'Please sign in as an administrator.', code: user ? 'forbidden' : 'auth_required' });
      }
      const actor = user ? user.id : 'admin-token';
      if (p === '/api/admin/overview' && m === 'GET') {
        const snap = manager.snapshot();
        const active = manager.candidates()[0] || null;
        const sys = await system.snapshot(snap.filter((x) => x.type === 'internal' && x.kind === 'openai').map((x) => {
          const c = manager.get(x.id).cfg;
          return { id: x.id, baseUrl: x.baseUrl, gpuAgentUrl: c.gpuAgentUrl, gpuAgentToken: c.gpuAgentTokenEnv ? env[c.gpuAgentTokenEnv] : undefined };
        }));
        const jobs = store.listJobs();
        return json(res, 200, {
          me: user, active, settings: manager.settings, models: snap, system: sys, platform: platform(),
          users: { total: auth.count(), running: engine.runningTotal() },
          jobs: { total: jobs.length, done: jobs.filter((j) => j.status === 'done').length, failed: jobs.filter((j) => j.status === 'failed').length, interrupted: jobs.filter((j) => j.status === 'interrupted').length, running: jobs.filter((j) => j.status === 'running').length },
          recentJobs: jobs.slice(0, 30).map(jobView),
          switches: store.tail('switches', 50), errors: store.tail('errors', 50), tasks: store.tail('tasks', 50),
        });
      }
      if (p === '/api/admin/users' && m === 'GET') return json(res, 200, auth.listUsers(url.searchParams.get('q')).map((u) => ({ ...u, running: engine.runningFor(u.id), projects: store.listProjects(u.id, { includeArchived: true }).length })));
      if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})$/)) && m === 'PUT') {
        const b = await body(req, 16 * 1024);
        if (user && mm[1] === user.id && (b.status === 'disabled' || b.role === 'user')) return json(res, 409, { error: 'You cannot disable or demote your own account.', code: 'self' });
        try {
          const before = auth.get(mm[1]);
          const u = auth.adminUpdate(mm[1], b);
          auth.log('user_updated', { userId: mm[1], email: u.email, ip, detail: { by: actor, from: { role: before.role, status: before.status, canBuild: before.canBuild, canUseExternal: before.canUseExternal, canUseInternal: before.canUseInternal, limits: before.limits }, to: { role: u.role, status: u.status, canBuild: u.canBuild, canUseExternal: u.canUseExternal, canUseInternal: u.canUseInternal, limits: u.limits } } });
          return json(res, 200, u);
        } catch (e) { return fail(res, e); }
      }
      if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})\/reset-link$/)) && m === 'POST') {
        const u = auth.get(mm[1]); if (!u) return json(res, 404, { error: 'not found' });
        const token = auth.issueReset(u.id);
        auth.log('reset_link_by_admin', { userId: u.id, email: u.email, ip, detail: { by: actor } });
        return json(res, 200, { link: `${publicUrl || `http://${req.headers.host}`}/?reset=${token}`, expiresInMinutes: 30 });
      }
      if (p === '/api/admin/projects' && m === 'GET') {
        const emails = Object.fromEntries(auth.listUsers('').map((u) => [u.id, u.email]));
        return json(res, 200, store.listAllProjects().slice(0, 500).map((pr) => ({ ...projectSummary(pr), ownerId: pr.ownerId, ownerEmail: emails[pr.ownerId] || pr.ownerId })));
      }
      if ((mm = p.match(/^\/api\/admin\/projects\/([\w-]+)\/([\w-]+)\/versions\/(\d+)$/)) && m === 'GET') {
        const h = store.getVersion(mm[1], mm[2], +mm[3]);
        if (h == null) return json(res, 404, { error: 'not found' });
        auth.log('admin_viewed_project', { userId: mm[1], ip, detail: { by: actor, project: mm[2], version: +mm[3] } });
        return send(res, 200, h, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      }
      if (p === '/api/admin/jobs' && m === 'GET') return json(res, 200, store.listJobs().slice(0, 300).map(jobView));
      if (p === '/api/admin/usage' && m === 'GET') return json(res, 200, { byUser: auth.usageByUser(), byModel: manager.snapshot().map((x) => ({ id: x.id, label: x.label, type: x.type, ...x.metrics })) });
      if (p === '/api/admin/security' && m === 'GET') return json(res, 200, auth.security(+url.searchParams.get('limit') || 200, url.searchParams.get('event') || undefined));
      if (p === '/api/admin/platform' && m === 'GET') return json(res, 200, platform());
      if (p === '/api/admin/platform' && m === 'PUT') {
        const b = await body(req, 16 * 1024);
        if (b.registration !== undefined) auth.setSetting('registration', b.registration === 'closed' ? 'closed' : 'open');
        if (b.maxConcurrentBuilds !== undefined) auth.setSetting('maxConcurrentBuilds', Math.max(1, Math.min(100, Math.floor(+b.maxConcurrentBuilds || 1))));
        if (b.defaultLimits !== undefined) auth.setSetting('defaultLimits', cleanLimits(b.defaultLimits || {}));
        auth.log('platform_updated', { ip, detail: { by: actor, ...b } });
        return json(res, 200, platform());
      }
      // ---- Internal AI Models (local library) ----
      if (p === '/api/admin/local' && m === 'GET') {
        const ov = await local.overview(url.searchParams.get('refresh') === '1');
        return json(res, 200, ov);
      }
      if (p === '/api/admin/local/settings' && m === 'PUT') {
        const s2 = local.updateSettings(await body(req, 16 * 1024));
        auth.log('local_settings_updated', { ip, detail: { by: actor, ...s2 } });
        return json(res, 200, s2);
      }
      if ((mm = p.match(/^\/api\/admin\/local\/([\w.-]+)\/(download|start|stop|test|default)$/)) && m === 'POST') {
        const id = mm[1], act = mm[2];
        try {
          if (act === 'download') {
            const b = await body(req, 16 * 1024);
            if (!b.confirm) return json(res, 400, { error: 'Downloading needs explicit confirmation (confirm: true).', code: 'confirm' });
            const r = await local.download(id);
            auth.log('model_download_requested', { ip, detail: { by: actor, id } });
            return json(res, 202, { started: !!r.started, already: !!r.already });
          }
          if (act === 'start') return json(res, 200, await local.start(id, { reason: `admin ${actor}` }));
          if (act === 'stop') return json(res, 200, await local.stop(id, { reason: `admin ${actor}` }));
          if (act === 'test') return json(res, 200, await local.test(id));
          if (act === 'default') { auth.log('local_default_set', { ip, detail: { by: actor, id } }); return json(res, 200, local.setDefault(id)); }
        } catch (e) { return json(res, e.status || 500, { error: e.message, code: e.code || 'error' }); }
      }
      if (p === '/api/admin/settings' && m === 'PUT') {
        try { const s = manager.updateSettings(await body(req)); auth.log('routing_updated', { ip, detail: { by: actor } }); return json(res, 200, s); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/admin/models' && m === 'POST') {
        const b = await body(req);
        try {
          if (!/^[\w-]{1,40}$/.test(b.id || '')) throw new Error('id: letters, digits, - and _ only');
          if (manager.get(b.id)) throw new Error('a model with this id already exists');
          if (!['internal', 'external'].includes(b.type)) throw new Error('type must be internal or external');
          if (!['openai', 'anthropic'].includes(b.kind)) throw new Error('kind must be openai or anthropic');
          if (b.kind === 'openai' && !/^https?:\/\//.test(b.baseUrl || '')) throw new Error('baseUrl must start with http:// or https://');
          const cfg = { id: b.id, label: b.label || b.id, type: b.type, kind: b.kind, baseUrl: b.baseUrl, model: b.model, apiKeyEnv: b.apiKeyEnv || undefined, license: b.license || undefined };
          if (b.variant) {
            // A library model served by another machine (office PC with Ollama, GPU server with vLLM...).
            const v = require('./catalog').variant(b.variant);
            if (!v) throw new Error(`unknown library model "${b.variant}"`);
            Object.assign(cfg, { variant: v.id, tier: v.tier, license: cfg.license || v.license.name, label: b.label || `${v.name} ${v.quant} (remote)` });
          }
          manager.add(cfg, env);
          store.writeJSON(store.p('models.custom.json'), [...store.readJSON(store.p('models.custom.json'), []), cfg]);
          if (!manager.settings.fallbackOrder.includes(cfg.id)) manager.updateSettings({ fallbackOrder: [...manager.settings.fallbackOrder, cfg.id] });
          await manager.check(cfg.id);
          auth.log('model_added', { ip, detail: { by: actor, id: cfg.id } });
          return json(res, 200, manager.snapshot().find((x) => x.id === cfg.id));
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if ((mm = p.match(/^\/api\/admin\/models\/([\w-]+)\/(check|resume|enable|disable|test|remove)$/)) && m === 'POST') {
        const id = mm[1], act = mm[2];
        const e = manager.get(id); if (!e) return json(res, 404, { error: 'unknown model' });
        if (act !== 'check' && act !== 'test') auth.log('model_' + act, { ip, detail: { by: actor, id } });
        if (act === 'check') return json(res, 200, await manager.check(id));
        if (act === 'resume') { manager.resume(id); await manager.check(id); return json(res, 200, { ok: true }); }
        if (act === 'enable' || act === 'disable') { manager.setEnabled(id, act === 'enable'); await manager.check(id); return json(res, 200, { ok: true }); }
        if (act === 'remove') {
          const cust = store.readJSON(store.p('models.custom.json'), []);
          if (!cust.some((c) => c.id === id)) return json(res, 400, { error: 'only models added from the Control Center can be removed here; edit config/models.json for the others' });
          if (manager.settings.defaultModel === id) return json(res, 400, { error: 'choose another default model first' });
          manager.models.delete(id);
          store.writeJSON(store.p('models.custom.json'), cust.filter((c) => c.id !== id));
          manager.updateSettings({ fallbackOrder: manager.settings.fallbackOrder.filter((x) => x !== id), disabled: manager.settings.disabled.filter((x) => x !== id) });
          return json(res, 200, { ok: true });
        }
        if (act === 'test') {
          const b = await body(req);
          if (e.cfg.type === 'external' && !b.allowSpend) return json(res, 400, { error: 'testing an external model uses a few tokens of credit; resend with allowSpend: true' });
          const t0 = Date.now();
          try {
            const r = await e.provider.stream([{ role: 'user', content: String(b.prompt || 'Reply with exactly: OK').slice(0, 2000) }], { maxTokens: 64 });
            manager.markSuccess(id, { ms: Date.now() - t0, usage: r.usage });
            store.append('tasks', { event: 'model_test', model: id, ok: true, ms: Date.now() - t0 });
            return json(res, 200, { ok: true, ms: Date.now() - t0, reply: r.text.slice(0, 500), usage: r.usage });
          } catch (err) {
            store.append('tasks', { event: 'model_test', model: id, ok: false, kind: err.kind, message: String(err.message).slice(0, 300) });
            return json(res, 200, { ok: false, ms: Date.now() - t0, kind: err.kind, message: String(err.message).slice(0, 500) });
          }
        }
      }
      return json(res, 404, { error: 'not found' });
    }

    // ---------- static web app ----------
    if (m === 'GET' && !isApi) {
      const rel = p === '/' ? 'index.html' : p === '/control' ? 'control.html' : p.slice(1);
      const file = path.resolve(webDir, rel);
      if (!file.startsWith(path.resolve(webDir) + path.sep)) return json(res, 403, { error: 'forbidden' });
      fs.readFile(file, (err, data) => {
        if (err) return json(res, 404, { error: 'not found' });
        send(res, 200, data, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      });
      return;
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Internal error', code: e.code || 'error' });
      else res.end();
    });
  });
  return {
    server, store, auth, manager, router, engine, ready, local,
    close: async () => { await local.shutdown().catch(() => {}); manager.stopHealthLoop(); clearInterval(limiter.timer); return new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(() => { try { auth.db.close(); } catch { /* already closed */ } r(); }); }); },
  };
}

module.exports = { createApp };
