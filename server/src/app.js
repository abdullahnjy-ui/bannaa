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
const { Memory } = require('./memory');
const { AICore } = require('./core');
const { SelfDev } = require('./selfDev');
const { PublishCenter } = require('./publish');
const { Agent } = require('./agent');
const { Cloud } = require('./cloud');
const { Engines } = require('./engines');
const { Billing } = require('./billing');
const { AntiAbuse } = require('./antiabuse');
const { buttonEmail } = require('./emailHtml');
const { UserKeys } = require('./userkeys');
const { checkDescription } = require('./guard');
const { createPathHost } = require('./appHost');
const { Auth, AuthError, cleanLimits } = require('./auth');
const { RateLimiter } = require('./rateLimit');
const { Mailer } = require('./mailer');
const system = require('./system');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const COOKIE = 'bannaa_sid';
const DEVICE_COOKIE = 'bannaa_dev';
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
  emailVerification = null, // 'required' | 'off': initial value only, the administrator's saved choice wins
  signupsPerHour = 5, // new accounts per network per hour
  publicUrl = env.PUBLIC_URL || '', trustProxy = env.TRUST_PROXY === '1',
  cookieSecure = env.COOKIE_SECURE === '1' || /^https:/.test(env.PUBLIC_URL || ''),
  bootstrapAdmin = env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, name: env.ADMIN_NAME || 'Admin' } : null,
  mailer = null, local: localOpts = {}, cloud: cloudOpts = {}, intelligence: intelOpts = {},
  engines = null, newProjectsPerMinute = +(env.NEW_PROJECTS_PER_MINUTE || 5), billingSweep = true, plansSeed = false, // null: read config/plans_seed.json; an object: use it; false: none
} = {}) {
  // Engines (config/models_config.yaml): their backend models join the model list.
  // A backend whose key variable is not set is left out, so builds fall through to models that can run.
  if (engines && !(engines instanceof Engines)) engines = new Engines(engines);
  if (engines) {
    const have = new Set((models || []).map((x) => x.id));
    const gen = engines.models().filter((x) => !have.has(x.id));
    const keyed = gen.filter((x) => !x.apiKeyEnv || env[x.apiKeyEnv]);
    models = [...(models || []), ...(keyed.length ? keyed : gen)];
  }
  const store = new Store(dataDir);
  const auth = new Auth(dataDir);
  const limiter = new RateLimiter();
  const mail = mailer || new Mailer({ dir: store.p('outbox'), env, settings: () => auth.getSetting('mail', null) });
  // Models added from the Control Center are kept in data/models.custom.json.
  const custom = store.readJSON(store.p('models.custom.json'), []);
  const manager = new ModelManager({ models: [...models, ...custom.filter((c) => !models.some((m) => m.id === c.id))], store, env });
  const router = new ModelRouter({ manager, store });
  const engine = new BuildEngine({
    router, store,
    // tokens on a subscriber's own key are paid by them: not counted against their plan
    onUsage: (job, model, usage) => { if (job.ownerId && job.ownerId !== 'local' && !job.byok) auth.recordTokens(job.ownerId, model.type, usage); },
  });
  if (healthLoop) manager.startHealthLoop();
  const local = new LocalModels({ store, manager, env, log: (event, o) => auth.log(event, o), ...localOpts });
  const cloud = new Cloud({
    store, auth, log: (event, o) => auth.log(event, o),
    // APPS_PATH_MODE=1: publish links are <PUBLIC_URL>/apps/<id>/ (one port, no wildcard domain; e.g. Render).
    pathBase: cloudOpts.pathBase || (env.APPS_PATH_MODE === '1' ? (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '') : ''),
    appsDomain: cloudOpts.appsDomain || env.APPS_DOMAIN || 'apps.localhost',
    platformDomain: cloudOpts.platformDomain || env.PLATFORM_DOMAIN || '',
    appsTargets: cloudOpts.appsTargets || { cname: env.APPS_CNAME_TARGET || '', ipv4: (env.APPS_IPV4 || '').split(',').map((x) => x.trim()).filter(Boolean) },
    publicScheme: cloudOpts.publicScheme || env.APPS_SCHEME || 'https',
    ...(cloudOpts.resolver ? { resolver: cloudOpts.resolver } : {}),
  });
  // ---- Bannaa AI Intelligence: memory, AI Core, self-development ----
  const memory = new Memory({ db: auth.db });
  const core = new AICore({ db: auth.db, memory, manager, router, engine, local, auth, log: (event, o) => auth.log(event, o) });
  if (auth.getSetting('aiCore', null) == null) auth.setSetting('aiCore', { enabled: !!intelOpts.coreEnabled });
  if (intelOpts.preferInternal !== undefined && !auth.getSetting('intelDefaultsApplied', false)) { manager.updateSettings({ preferInternal: !!intelOpts.preferInternal }); auth.setSetting('intelDefaultsApplied', true); }
  const selfDev = new SelfDev({ db: auth.db, root: intelOpts.root || path.resolve(__dirname, '..', '..'), dataDir: store.p('.'), router, memory, store, log: (event, o) => auth.log(event, o), ...(intelOpts.selfDev || {}) });
  const agent = new Agent({ store, engine, core, local, manager, auth, env });
  const appHostInternal = cloudOpts.appHostInternalUrl || env.APP_HOST_INTERNAL_URL || '';
  // Bannaa Publish: the publishing workflow on top of Bannaa Cloud (no second hosting system).
  // ---- plans and subscriptions (prices set by the administrator) ----
  let abuseSalt = auth.getSetting('abuseSalt', null); if (!abuseSalt) { abuseSalt = crypto.randomBytes(16).toString('hex'); auth.setSetting('abuseSalt', abuseSalt); }
  const antiAbuse = new AntiAbuse({ db: auth.db, auth, salt: abuseSalt });
  const billing = new Billing({ db: auth.db, auth, mail, engines, antiAbuse, publicUrl: publicUrl || env.RENDER_EXTERNAL_URL || '', log: (event, o) => auth.log(event, o) });
  if (billingSweep) billing.start();
  // subscribers' own AI keys (encrypted; builds on them never fall back to the platform's key)
  const userKeys = new UserKeys({ db: auth.db, dataDir, env, engines, log: (event, o) => auth.log(event, o) });
  billing.hasOwnKey = (id) => userKeys.has(id);
  // starting plans (config/plans_seed.json, or BANNAA_PLANS_SEED): once, when there are none yet
  try {
    const seedFile = env.BANNAA_PLANS_SEED || path.resolve(__dirname, '..', 'config', 'plans_seed.json');
    const cfg = plansSeed && typeof plansSeed === 'object' ? plansSeed : plansSeed === null && fs.existsSync(seedFile) ? JSON.parse(fs.readFileSync(seedFile, 'utf8')) : null;
    if (cfg) { const r = billing.seed(cfg); if (r.seeded) console.log(`Plans created: ${r.plans.map((x) => x.name).join(', ')}`); }
  } catch (e) { console.error('Could not create the starting plans:', e.message); }
  const publisher = new PublishCenter({ cloud, store, engine, auth, appHostUrl: cloudOpts.appHostUrl || env.APP_HOST_URL || '', appHostInternalUrl: appHostInternal, selfUrl: cloudOpts.selfUrl || env.APP_SELF_URL || '', log: (event, o) => auth.log(event, o) });

  const ready = (async () => {
    // The owner's account (ADMIN_EMAIL / ADMIN_PASSWORD) is made an active administrator at every start.
    if (bootstrapAdmin) {
      try {
        const r = await auth.ensureOwnerAdmin({ ...bootstrapAdmin, resetPassword: env.ADMIN_RESET_PASSWORD === '1' });
        if (r.action !== 'kept') auth.log(r.action === 'created' ? 'admin_bootstrap' : 'admin_' + r.action, { userId: r.user.id, email: r.user.email });
        if (r.action !== 'kept') console.log(`Administrator ${r.user.email}: ${r.action}`);
      } catch (e) { console.error('Could not set up the administrator from ADMIN_EMAIL:', e.message); }
    }
    const admin = auth.listUsers('').filter((u) => u.role === 'admin').pop(); // oldest admin
    if (admin) {
      const n = store.migrateLegacyProjects(admin.id);
      if (n) auth.log('legacy_projects_migrated', { userId: admin.id, detail: `${n} project(s) from phase 1 assigned to ${admin.email}` });
    }
  })();

  // ---------- helpers ----------
  // Activation email to the subscriber's own address. Returns what really happened (never pretends a send).
  if (emailVerification && auth.getSetting('emailVerification', null) == null) auth.setSetting('emailVerification', emailVerification === 'off' ? 'off' : 'required');
  const sendActivation = async (req, u) => {
    const token = auth.issueVerify(u.id);
    const link = `${baseUrl(req)}/activate?token=${token}`;
    if (mail.mode !== 'webhook') { auth.log('activation_not_sent', { userId: u.id, email: u.email, detail: 'mail not configured' }); return { sent: false, reason: 'mail_not_configured' }; }
    try {
      await mail.send({ to: u.email, subject: 'فعّل حسابك في منصة بنّاء',
        html: buttonEmail({ greeting: `مرحباً ${u.name || ''}،`, lines: ['شكراً لتسجيلك في منصة بنّاء. لتفعيل حسابك والبدء في البناء اضغط الزر:'], button: 'تفعيل حسابي', link, validity: 'الرابط صالح 48 ساعة ولمرة واحدة.', ignore: 'إن لم تسجّل أنت في منصة بنّاء فتجاهل هذه الرسالة، ولن يُفعَّل أي حساب.' }),
        text: `مرحباً ${u.name || ''}،\n\nشكراً لتسجيلك في منصة بنّاء. لتفعيل حسابك افتح الرابط (صالح 48 ساعة):\n${link}\n\nإن لم تسجّل أنت فتجاهل هذه الرسالة.\n\n—\nActivate your Bannaa account (valid 48 hours): ${link}` });
      auth.log('activation_sent', { userId: u.id, email: u.email });
      return { sent: true, to: u.email };
    } catch (e) { auth.log('mail_failed', { userId: u.id, email: u.email, detail: e.message }); return { sent: false, reason: 'send_failed', detail: e.message }; }
  };
  const platform = () => ({ antiAbuse: antiAbuse.settings(), emailVerification: auth.verificationRequired() ? 'required' : 'off', mailReady: mail.mode === 'webhook', registration: auth.registrationOpen() ? 'open' : 'closed', maxConcurrentBuilds: auth.getSetting('maxConcurrentBuilds', 4), defaultLimits: auth.defaultLimits() });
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
    // Authorization: Bearer <key>, or X-API-Key: <key> (the header the FastAPI studio used)
    const t = h.startsWith('Bearer ') ? h.slice(7) : String(req.headers['x-api-key'] || '');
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
  // The platform's own public address (links in emails): PUBLIC_URL, Render's address, or the request's host.
  const baseUrl = (req) => (publicUrl || env.RENDER_EXTERNAL_URL || `${trustProxy && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`).replace(/\/+$/, '');
  const mailView = () => { const c = mail.config ? mail.config() : { source: 'none' }; const st = auth.getSetting('mail', null) || {};
    return { source: c.source, sending: !!c.url, url: c.url || '', from: c.from || '', hasKey: !!c.auth, keyHint: c.auth ? '…' + String(c.auth).slice(-4) : '', saved: { url: st.url || '', from: st.from || '', hasKey: !!st.auth } }; };
  // Published apps by path: /apps/{id}/ (strict letters-and-digits id, sandboxed like the app host).
  const pathHost = createPathHost({ sitesDir: store.p('sites') });
  const resolveEngine = (id, request, complexity) => (engines ? engines.resolve(id, { request, complexity }) : null);
  // Non-admins see the engine name, never the backend model or provider.
  const maskModels = (ev, eng) => {
    if (!eng) return ev;
    const label = eng.label;
    if (ev.type === 'model') return { type: 'model', id: eng.id, label, modelType: 'engine' };
    if (ev.type === 'switch') return { type: 'switch', from: eng.id, to: eng.id, fromLabel: label, toLabel: label + ' (احتياطي)', reason: ev.reason, keptChars: ev.keptChars, jobId: ev.jobId };
    if (ev.type === 'done') return { ...ev, model: { id: eng.id, label, type: 'engine' }, switches: (ev.switches || []).length };
    if (ev.type === 'core') return { ...ev, plan: (ev.plan || []).map((t) => ({ ...t, model: t.model ? label : null, reason: null })) };
    if (ev.type === 'stage' && ev.model) return { ...ev, model: label };
    if (ev.type === 'error' && ev.message) return { ...ev, message: String(ev.message).replace(/(claude|gpt|qwen|llama|anthropic|openrouter|openai)[\w./:-]*/gi, label) };
    return ev;
  };
  // Security: at most N new projects per minute per IP (protects paid credit).
  const newProjectGate = (ip) => limiter.hit(`newproj:${ip}`, newProjectsPerMinute, 60000);
  const newProjectLimited = (res, r) => json(res, 429, { error: `🛡️ تم تجاوز الحد المسموح (${newProjectsPerMinute} مشاريع/دقيقة). حاول بعد ${r.retryAfter} ثانية.`, detail: `🛡️ تم تجاوز الحد المسموح (${newProjectsPerMinute} مشاريع/دقيقة).`, code: 'rate_limited', retryAfter: r.retryAfter }, { 'retry-after': String(r.retryAfter) });

  async function handle(req, res) {
    await ready;
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;
    const ip = ipOf(req);
    const isApi = p.startsWith('/api/');
    if (p === '/apps' || p.startsWith('/apps/')) return pathHost.handle(req, res, ip);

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
    // A device id (random, HttpOnly) lets the free trial be once per device. Set on the first page load.
    let deviceId = cookies(req)[DEVICE_COOKIE];
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(deviceId || '')) {
      deviceId = null;
      if (m === 'GET' && !isApi) { const d = crypto.randomBytes(18).toString('base64url'); res.setHeader('set-cookie', `${DEVICE_COOKIE}=${d}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${2 * 365 * 86400}${cookieSecure ? '; Secure' : ''}`); }
    }
    const viaToken = tokenOk(req);
    const isAdmin = viaToken || (user && user.role === 'admin');

    // ---------- public ----------
    if (p === '/api/health') {
      // Backend model names are for administrators only; visitors see engine names and a count.
      const snap = manager.snapshot();
      return json(res, 200, { ok: true, service: 'bannaa', auth: true, registration: platform().registration, usableModels: snap.filter((x) => x.usable).length,
        ...(engines ? { engines: engines.publicList().map((e) => e.name) } : {}),
        ...(isAdmin ? { models: snap.map((x) => ({ id: x.id, type: x.type, status: x.status, usable: x.usable })) } : {}) });
    }

    if (p === '/api/plans' && m === 'GET') return json(res, 200, { plans: billing.plans(), requireSubscription: billing.settings().requireSubscription });
    if (p === '/api/engines' && m === 'GET') return json(res, 200, { engines: engines ? engines.publicList() : [], default: engines ? engines.defaultId : null, maxDescription: 5000 });

    if (p === '/api/auth/register' && m === 'POST') {
      const b = await body(req, 64 * 1024);
      if (b.website) { auth.log('bot_blocked', { ip, detail: 'honeypot' }); return json(res, 200, { ok: true }); } // silently drop bots
      if (!auth.registrationOpen()) return json(res, 403, { error: 'Registration is closed. Ask the administrator for an account.', code: 'registration_closed' });
      const r = limiter.hit(`reg:${ip}`, signupsPerHour, 3600000);
      if (!r.ok) { auth.log('rate_limited', { ip, detail: 'register' }); return limited(res, r, 'sign-ups from this network'); }
      if (antiAbuse.isDisposable(b.email)) { auth.log('signup_disposable', { ip, email: String(b.email || '').slice(0, 254) }); return json(res, 400, { error: 'لا نقبل البريد المؤقت. سجّل ببريدك الدائم (مثل Gmail أو Outlook أو بريد عملك).', code: 'disposable_email' }); }
      try {
        const u = await auth.register({ email: b.email, name: b.name, password: b.password, lang: b.lang });
        auth.log('register', { userId: u.id, email: u.email, ip });
        if (auth.verificationRequired() && u.role !== 'admin') {
          // No session until the address is proven: the account cannot be used with a fake email.
          const activation = await sendActivation(req, u);
          return json(res, 201, { pendingActivation: true, email: u.email, activation });
        }
        const s = auth.createSession(u.id, ip, req.headers['user-agent']);
        return json(res, 201, { user: u }, { 'set-cookie': setSession(s.token, s.maxAge) });
      } catch (e) { return fail(res, e); }
    }
    // Activation link from the email: verifies the token, activates the account, signs in, and shows a clear page.
    if (p === '/activate' && m === 'GET') {
      const page = (ok, title, body, btn, href) => send(res, ok ? 200 : 400, `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — بنّاء</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070d18;font-family:"IBM Plex Sans Arabic",Tahoma,sans-serif;color:#e7eef8}
.c{max-width:440px;margin:24px;padding:36px 32px;background:#0d1626;border:1px solid #1c2a42;border-radius:16px;text-align:center}
.i{width:64px;height:64px;border-radius:50%;margin:0 auto 18px;display:flex;align-items:center;justify-content:center;font-size:32px;background:${ok ? '#0b2a1c' : '#2d1218'};color:${ok ? '#22c55e' : '#f87171'}}
h1{font-size:22px;margin:0 0 10px}p{color:#8a9bb5;line-height:1.8;margin:0 0 22px}
a{display:inline-block;padding:12px 28px;border-radius:10px;background:#0ea5e9;color:#fff;text-decoration:none;font-weight:bold}</style></head>
<body><div class="c"><div class="i">${ok ? '✓' : '!'}</div><h1>${title}</h1><p>${body}</p><a href="${href}">${btn}</a></div></body></html>`, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      const r = limiter.hit(`verify-ip:${ip}`, 30, 3600000);
      if (!r.ok) return page(false, 'محاولات كثيرة', 'انتظر قليلاً ثم افتح الرابط مرة أخرى.', 'الصفحة الرئيسية', '/');
      try {
        const u = auth.verifyEmail(url.searchParams.get('token'));
        auth.log('email_verified', { userId: u.id, email: u.email, ip });
        const ss = u.status === 'active' ? auth.createSession(u.id, ip, req.headers['user-agent']) : null;
        if (ss) { const prev = res.getHeader('set-cookie'); res.setHeader('set-cookie', [].concat(prev || [], setSession(ss.token, ss.maxAge))); }
        const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        return page(true, 'تم تفعيل حسابك', `فُعّل حسابك <bdi>${esc(u.email)}</bdi> بنجاح${ss ? ' وسُجّل دخولك' : ''}. يمكنك الآن البناء والاشتراك في الباقات.`, 'ابدأ البناء', '/#build');
      } catch (e) {
        return page(false, 'الرابط غير صالح', 'رابط التفعيل غير صالح أو انتهت مدته (48 ساعة) أو استُخدم من قبل. سجّل الدخول ببريدك واطلب رسالة تفعيل جديدة.', 'تسجيل الدخول', '/');
      }
    }
    if (p === '/api/auth/verify' && m === 'POST') {
      const b = await body(req, 16 * 1024);
      const r = limiter.hit(`verify-ip:${ip}`, 30, 3600000); if (!r.ok) return limited(res, r, 'activation attempts');
      try {
        const u = auth.verifyEmail(b.token); auth.log('email_verified', { userId: u.id, email: u.email, ip });
        if (u.status !== 'active') return json(res, 200, { ok: true, email: u.email, signedIn: false });
        const ss = auth.createSession(u.id, ip, req.headers['user-agent']); // the link signs them in
        return json(res, 200, { ok: true, email: u.email, signedIn: true }, { 'set-cookie': setSession(ss.token, ss.maxAge) });
      }
      catch (e) { return fail(res, e); }
    }
    if (p === '/api/auth/verify/resend' && m === 'POST') {
      // by email address (the account cannot sign in yet). Same answer whether or not it exists.
      const b = await body(req, 16 * 1024);
      const email = String(b.email || '').trim().toLowerCase();
      const r1 = limiter.hit(`verify-resend-ip:${ip}`, 10, 3600000), r2 = limiter.hit(`verify-resend:${email}`, 3, 3600000);
      if (!r1.ok || !r2.ok) return limited(res, r1.ok ? r2 : r1, 'activation emails');
      const u = auth.pendingByEmail(email);
      if (!u) return json(res, 200, { ok: true });
      const a = await sendActivation(req, u);
      return json(res, 200, { ok: true, ...(a.sent ? {} : { problem: a.reason === 'mail_not_configured' ? 'mail_not_configured' : 'send_failed' }) });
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
        if (r.reason === 'email_not_verified') { auth.log('login_not_activated', { ip, email, userId: r.user.id }); return json(res, 403, { error: 'حسابك غير مفعّل بعد. افتح رسالة التفعيل التي أرسلناها إلى ' + r.user.email + ' (وتفقّد الرسائل غير المرغوبة)، أو اطلب رسالة جديدة.', code: 'email_not_verified', email: r.user.email }); }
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
        const link = `${baseUrl(req)}/?reset=${r.token}`;
        try { await mail.send({ to: r.user.email, subject: 'استعادة كلمة المرور — بنّاء',
          html: buttonEmail({ greeting: `مرحباً ${r.user.name || ''}،`, lines: ['طلبت تعيين كلمة مرور جديدة لحسابك في منصة بنّاء. اضغط الزر لاختيارها:'], button: 'تعيين كلمة مرور جديدة', link, validity: 'الرابط صالح 30 دقيقة ولمرة واحدة.', ignore: 'إن لم تطلب ذلك فتجاهل هذه الرسالة؛ كلمة مرورك الحالية تبقى كما هي.' }),
          text: `مرحباً ${r.user.name || ''}،\n\nلتعيين كلمة مرور جديدة لحسابك في منصة بنّاء افتح الرابط (صالح 30 دقيقة):\n${link}\n\nإن لم تطلب ذلك فتجاهل هذه الرسالة.\n\n—\nReset your Bannaa password (valid 30 minutes): ${link}` }); }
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
    // IDOR guard answer: the resource exists but belongs to someone else -> 403, and the attempt is logged.
    const forbidden = (what) => { auth.log('forbidden_access', { userId: user ? user.id : null, ip, detail: `${m} ${p}: ${what}` }); return json(res, 403, { error: 'ليس لديك صلاحية الوصول إلى هذا المورد.', code: 'forbidden' }); };

    if (p === '/api/me' && m === 'GET') {
      if (!needUser()) return;
      const sub = billing.active(user.id);
      return json(res, 200, { user, usage: auth.usageSummary(user.id), limits: auth.limitsFor(user), running: engine.runningFor(user.id), subscription: sub ? { plan: sub.plan.name, expires: sub.expires, daysLeft: sub.daysLeft } : null, requireSubscription: billing.settings().requireSubscription });
    }
    // ---------- the subscriber's own AI key ----------
    if (p === '/api/me/key') {
      if (!needUser()) return;
      if (m === 'GET') return json(res, 200, userKeys.status(user.id));
      if (m === 'PUT') {
        const r = limiter.hit(`ownkey:${user.id}`, 10, 3600000); if (!r.ok) return limited(res, r, 'key checks');
        const b = await body(req, 8 * 1024);
        try { return json(res, 200, await userKeys.set(user.id, b.key)); } catch (e) { return fail(res, e); }
      }
      if (m === 'DELETE') return json(res, 200, userKeys.remove(user.id));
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
      const np = newProjectGate(ip);
      if (!np.ok) { auth.log('rate_limited', { userId: user.id, ip, detail: 'new projects/min (import)' }); return newProjectLimited(res, np); }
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
      if (!pr && store.existsForOther(user.id, mm[1])) return forbidden('project');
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
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/versions$/)) && m === 'POST') {
      // Save code as a new version (e.g. code edited by hand). Old versions are never changed.
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      if (!pr && store.existsForOther(user.id, mm[1])) return forbidden('project');
      if (!pr || pr.archived) return json(res, 404, { error: 'not found', code: 'not_found' });
      const r = limiter.hit(`version:${user.id}`, 60, 3600000); if (!r.ok) return limited(res, r, 'saves');
      const b = await body(req);
      if (typeof b.html !== 'string' || !b.html.trim() || b.html.length > 3e6) return json(res, 400, { error: 'html is required (max 3 MB)', code: 'bad_request' });
      try { cloud.ensureSpace(user, Buffer.byteLength(b.html)); } catch (e) { return json(res, e.status || 413, { error: e.message, code: e.code }); }
      const n = store.addVersion(user.id, mm[1], { html: b.html, note: String(b.note || 'saved code').slice(0, 120), model: null });
      auth.log('version_saved', { userId: user.id, detail: { project: mm[1], version: n } });
      return json(res, 201, { version: n });
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/archive$/)) && m === 'POST') {
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      if (!pr && store.existsForOther(user.id, mm[1])) return forbidden('project');
      if (!pr) return json(res, 404, { error: 'Project not found', code: 'not_found' });
      pr.archived = Date.now(); store.saveProject(pr); // files are kept; admins can still see it
      auth.log('project_archived', { userId: user.id, detail: pr.id });
      return json(res, 200, { ok: true });
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/versions\/(\d+)$/)) && m === 'GET') {
      if (!needUser()) return;
      const pr = store.getProject(user.id, mm[1]);
      if (!pr && store.existsForOther(user.id, mm[1])) return forbidden('project');
      const h = pr && !pr.archived ? store.getVersion(user.id, mm[1], +mm[2]) : null;
      if (h == null) return json(res, 404, { error: 'not found', code: 'not_found' });
      return send(res, 200, h, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/jobs$/)) && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, store.listJobs((j) => j.ownerId === user.id && j.projectId === mm[1] && j.status !== 'done').map(jobView));
    }

    // ---------- Bannaa Cloud (signed-in users) ----------
    if (p.startsWith('/api/cloud')) {
      if (!needUser()) return;
      const cfail = (e) => json(res, e.status || 400, { error: e.message, code: e.code || 'error' });
      try {
        if (p === '/api/cloud' && m === 'GET') return json(res, 200, { appsDomain: cloud.appsDomain, canPublish: cloud.canPublish(user), usage: cloud.usage(user.id, { fresh: true }), quota: cloud.quota(user), sites: cloud.listSites(user.id), backups: cloud.listBackups(user.id) });
        if (p === '/api/cloud/sites' && m === 'POST') {
          const b = await body(req, 16 * 1024);
          const r = limiter.hit(`publish:${user.id}`, 30, 3600000); if (!r.ok) return limited(res, r, 'publishes');
          return json(res, 201, await publisher.publish(user, { projectId: String(b.projectId || ''), slug: b.slug, version: b.version }));
        }
        if ((mm = p.match(/^\/api\/cloud\/sites\/(s[0-9a-f]{16})$/)) && m === 'GET') return json(res, 200, cloud.siteView(cloud.ownSite(user, mm[1])));
        if ((mm = p.match(/^\/api\/cloud\/sites\/(s[0-9a-f]{16})\/(stop|start|unpublish|rollback)$/)) && m === 'POST') {
          const b = await body(req, 16 * 1024);
          if (mm[2] === 'unpublish') return json(res, 200, await publisher.act(user, mm[1], 'delete'));
          return json(res, 200, await publisher.act(user, mm[1], mm[2], { rev: b.rev }));
        }
        if ((mm = p.match(/^\/api\/cloud\/sites\/(s[0-9a-f]{16})\/domains(?:\/(verify|remove))?$/)) && m === 'POST') {
          const b = await body(req, 16 * 1024);
          if (!mm[2]) return json(res, 201, await publisher.act(user, mm[1], 'domain_add', { domain: b.domain }));
          if (mm[2] === 'remove') return json(res, 200, await publisher.act(user, mm[1], 'domain_remove', { domain: b.domain }));
          const r = limiter.hit(`dns:${user.id}`, 30, 3600000); if (!r.ok) return limited(res, r, 'domain checks');
          return json(res, 200, await publisher.act(user, mm[1], 'domain_verify', { domain: b.domain }));
        }
        if (p === '/api/cloud/backups' && m === 'POST') {
          const b = await body(req, 16 * 1024);
          const r = limiter.hit(`backup:${user.id}`, 20, 3600000); if (!r.ok) return limited(res, r, 'backups');
          return json(res, 201, cloud.backupProject(user, String(b.projectId || '')));
        }
        if ((mm = p.match(/^\/api\/cloud\/backups\/(b[0-9a-z]+)\/(restore|delete)$/)) && m === 'POST') {
          return json(res, 200, mm[2] === 'restore' ? cloud.restoreBackup(user, mm[1]) : cloud.deleteBackup(user, mm[1]));
        }
      } catch (e) { return cfail(e); }
      return json(res, 404, { error: 'not found' });
    }

    // ---------- Bannaa Publish: Publish Center (signed-in users) ----------
    if (p.startsWith('/api/publish')) {
      if (!needUser()) return;
      const pfail = (e) => json(res, e.status || 400, { error: e.message, code: e.code || 'error', blockers: e.blockers, warnings: e.warnings });
      try {
        if (p === '/api/publish' && m === 'GET') return json(res, 200, await publisher.overview(user));
        if (p === '/api/publish/log' && m === 'GET') return json(res, 200, publisher.history({ ownerId: user.id, limit: 200 }));
        if (p === '/api/publish/check' && m === 'POST') { const b = await body(req, 16 * 1024); return json(res, 200, publisher.preflight(user, { projectId: String(b.projectId || ''), version: b.version })); }
        if (p === '/api/publish' && m === 'POST') {
          const b = await body(req, 16 * 1024);
          const r = limiter.hit(`publish:${user.id}`, 30, 3600000); if (!r.ok) return limited(res, r, 'publishes');
          return json(res, 201, await publisher.publish(user, { projectId: String(b.projectId || ''), slug: b.slug, version: b.version }));
        }
        if ((mm = p.match(/^\/api\/publish\/(s[0-9a-f]{16})$/)) && m === 'GET') { cloud.ownSite(user, mm[1]); return json(res, 200, publisher.view(mm[1], await publisher.traffic())); }
        if ((mm = p.match(/^\/api\/publish\/(s[0-9a-f]{16})\/log$/)) && m === 'GET') { cloud.ownSite(user, mm[1]); return json(res, 200, publisher.history({ siteId: mm[1], limit: 200 })); }
        if ((mm = p.match(/^\/api\/publish\/(s[0-9a-f]{16})\/(update|rollback|stop|start|delete|check|domain_add|domain_remove|domain_verify)$/)) && m === 'POST') {
          const b = await body(req, 16 * 1024);
          if (mm[2] === 'update') { const s0 = cloud.ownSite(user, mm[1]); if (s0.user_id !== user.id) return json(res, 403, { error: 'Only the owner can publish a new version.', code: 'forbidden' }); return json(res, 200, await publisher.publish(user, { projectId: s0.project_id, version: b.version })); }
          if (mm[2] === 'delete' && !b.confirm) return json(res, 400, { error: 'Deleting the published app needs confirmation (confirm: true). The project itself is kept.', code: 'confirm' });
          if (mm[2] === 'domain_verify') { const r = limiter.hit(`dns:${user.id}`, 30, 3600000); if (!r.ok) return limited(res, r, 'domain checks'); }
          return json(res, 200, await publisher.act(user, mm[1], mm[2], b));
        }
      } catch (e) { return pfail(e); }
      return json(res, 404, { error: 'not found' });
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
      const lang0 = b.lang === 'en' ? 'en' : 'ar';
      // Security: the user's own description (what they typed) is checked before anything else.
      try { checkDescription(typeof b.display === 'string' && b.display.trim() ? b.display : b.request, { lang: lang0 }); }
      catch (e) { auth.log('build_input_blocked', { userId: user.id, ip, detail: e.code + (e.matched ? ':' + e.matched : '') }); return fail(res, e); }
      if (b.engine !== undefined && b.engine !== null && engines && !engines.has(String(b.engine))) return json(res, 400, { error: 'unknown engine', code: 'bad_engine' });
      { const allowed = billing.allowedEngines(user); const want = engines ? engines.resolve(b.engine || null).id : null;
        if (allowed && want && !allowed.includes(want)) return json(res, 403, { error: 'هذا المحرك غير متاح في باقتك. اختر محركاً آخر أو رقِّ باقتك.', code: 'engine_not_in_plan', allowed }); }
      if (!store.getProject(user.id, b.project.id)) {
        const np = newProjectGate(ip);
        if (!np.ok) { auth.log('rate_limited', { userId: user.id, ip, detail: 'new projects/min' }); return newProjectLimited(res, np); }
      }
      try { buildGate(); } catch (e) { auth.log('build_refused', { userId: user.id, ip, detail: e.code }); return fail(res, e); }
      auth.recordBuildStart(user.id);
      const ev = sse(res);
      // Start a local model on demand (cost rule: nothing stays loaded when unused).
      const existing = store.getProject(user.id, b.project.id);
      const complexity = complexityOf({ request: b.request, isFix: !!b.isFix, hasBase: !!(existing && existing.cur) && !b.rebuild });
      const useCore = core.settings().enabled;
      const eng = resolveEngine(b.engine || null, b.display || b.request, complexity);
      const ownRouter = userKeys.routerFor(user.id);
      const mask = (x) => (isAdmin || !eng ? x : maskModels(x, eng));
      const evOut = !ownRouter ? (x) => ev(mask(x)) : (x) => {
        if (x.type === 'error' && x.kind !== 'aborted') userKeys.noteResult(user.id, false, x.message);
        if (x.type === 'done') userKeys.noteResult(user.id, true);
        const y = mask(x);
        ev(y.type === 'error' && y.kind !== 'aborted' ? { ...y, kind: 'own_key_failed', message: 'تعذّر البناء بمفتاحك الخاص من Anthropic: تحقق من رصيده وأنه غير ملغى في console.anthropic.com، أو احذفه لتبني على باقتك.', resumable: false } : y);
      };
      if (ownRouter) ev({ type: 'byok', message: 'يبني على مفتاحك الخاص' });
      if (eng) ev({ type: 'engine', id: eng.id, name: eng.name, routedTo: eng.routedTo, routedName: eng.routedName, size: eng.size, label: eng.label });
      // Start a local model only when the chosen engine has no ready backend of its own (cost rule).
      const engReady = !!ownRouter || (!!eng && manager.candidates(allowedFor(user)).some((x) => eng.prefer.includes(x)));
      if (!useCore && !engReady) {
        try {
          const started = await local.ensureForTask(complexity, allowedFor(user));
          if (started) evOut({ type: 'stage', stage: 'local-model', model: 'local-' + started, complexity });
        } catch (e) { auth.log('local_model_start_failed', { userId: user.id, detail: e.message }); }
      }
      try {
        await (useCore ? core.build.bind(core) : engine.start.bind(engine))({
          ownerId: user.id, allowedTypes: allowedFor(user), complexity,
          project: { id: b.project.id, name: String(b.project.name || '').slice(0, 80), base: String(b.project.base || '').slice(0, 20000) },
          request: String(b.request).slice(0, 20000), isFix: !!b.isFix, lang: b.lang === 'en' ? 'en' : 'ar',
          currentHtml: typeof b.currentHtml === 'string' && b.currentHtml.length < 3e6 ? b.currentHtml : null,
          rebuild: !!b.rebuild, confirmRebuild: !!b.confirmRebuild,
          assets: b.assets && typeof b.assets === 'object' ? b.assets : null,
          displayRequest: typeof b.display === 'string' ? b.display.slice(0, 4000) : null,
          ...(eng ? { prefer: eng.prefer, call: eng.call, architect: eng.architect, context: eng.instructions ? `Engine instructions (${eng.label}): ${eng.instructions}` : '', engine: { id: eng.id, label: eng.label } } : {}),
          ...(ownRouter ? { router: ownRouter } : {}),
        }, evOut);
      } catch (e) { evOut({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false }); }
      return res.end();
    }
    // ---------- Agent API (Code Live contract) ----------
    // ---------- plans and subscriptions ----------
    if (p === '/api/subscription' && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, billing.mine(user));
    }
    if (p === '/api/subscriptions' && m === 'POST') {
      if (!needUser()) return;
      try { auth.requireVerified(user); } catch (e) { return fail(res, e); }
      const b = await body(req, 16 * 1024);
      const r = limiter.hit(`sub:${user.id}`, 10, 3600000); if (!r.ok) return limited(res, r, 'subscription requests');
      try { return json(res, 201, await billing.request(user, { planId: String(b.planId || ''), payerNote: b.note, client: { deviceId, ip } })); } catch (e) { if (/^trial_(device|network)_used$/.test(e.code)) auth.log('trial_refused', { userId: user.id, ip, detail: e.code }); return fail(res, e); }
    }
    // one subscription / invoice by id: scoped to the signed-in user on the server (403 for someone else's)
    if ((mm = p.match(/^\/api\/subscriptions\/([\w-]{1,40})$/)) && m === 'GET') {
      if (!needUser()) return;
      try { return json(res, 200, billing.subscriptionFor(user, mm[1])); } catch (e) { return fail(res, e); }
    }
    if (p === '/api/invoices' && m === 'GET') { if (!needUser()) return; return json(res, 200, billing.invoicesOf(user)); }
    if ((mm = p.match(/^\/api\/invoices\/([\w-]{1,40})$/)) && m === 'GET') {
      if (!needUser()) return;
      try { return json(res, 200, billing.invoiceFor(user, mm[1])); } catch (e) { return fail(res, e); }
    }
    if ((mm = p.match(/^\/api\/subscriptions\/([\w-]{1,40})\/cancel$/)) && m === 'POST') {
      if (!needUser()) return;
      try { return json(res, 200, await billing.cancel(user, mm[1])); } catch (e) { return fail(res, e); }
    }
    if (p === '/api/agent/capabilities' && m === 'GET') {
      if (!needUser()) return;
      return json(res, 200, agent.capabilities(user, allowedFor(user)));
    }
    if (p === '/api/agent/build' && m === 'POST') {
      if (!needUser()) return;
      const b = await body(req, 4 * 1048576);
      const lang1 = b.lang === 'en' ? 'en' : 'ar';
      try { checkDescription(b.prompt, { lang: lang1 }); }
      catch (e) { auth.log('build_input_blocked', { userId: user.id, ip, detail: e.code + (e.matched ? ':' + e.matched : '') }); return fail(res, e); }
      if (b.engine !== undefined && b.engine !== null && engines && !engines.has(String(b.engine))) return json(res, 400, { error: 'unknown engine', code: 'bad_engine' });
      { const allowed = billing.allowedEngines(user); const want = engines ? engines.resolve(b.engine || null).id : null;
        if (allowed && want && !allowed.includes(want)) return json(res, 403, { error: 'هذا المحرك غير متاح في باقتك.', code: 'engine_not_in_plan', allowed }); }
      if (SAFE_ID.test(String(b.projectId || '')) && !store.getProject(user.id, b.projectId)) {
        const np = newProjectGate(ip);
        if (!np.ok) { auth.log('rate_limited', { userId: user.id, ip, detail: 'new projects/min (agent)' }); return newProjectLimited(res, np); }
      }
      try { buildGate(); } catch (e) { auth.log('build_refused', { userId: user.id, ip, detail: e.code }); return fail(res, e); }
      auth.recordBuildStart(user.id);
      try { return json(res, 200, await agent.build(user, b, { allowedTypes: allowedFor(user), lang: lang1, resolveEngine: engines ? (prompt, cx) => resolveEngine(b.engine || null, prompt, cx) : null, router: userKeys.routerFor(user.id) })); }
      catch (e) { return json(res, e.status || 502, { error: e.message, code: e.code || 'error' }); }
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/resume$/)) && m === 'POST') {
      if (!needUser()) return;
      const j = store.getJob(mm[1]);
      if (!j) return json(res, 404, { error: 'not found', code: 'not_found' });
      if (j.ownerId !== user.id && !isAdmin) return forbidden(`resume job ${mm[1]}`);
      try { buildGate(); } catch (e) { return fail(res, e); }
      const ev = sse(res);
      try { await local.ensureForTask(j.complexity || 'complex', allowedFor(user)); } catch (e) { auth.log('local_model_start_failed', { userId: user.id, detail: e.message }); }
      const evR = isAdmin || !j.engine ? ev : (x) => ev(maskModels(x, j.engine));
      try { await engine.resume(mm[1], evR, { ownerId: user.id, isAdmin, allowedTypes: allowedFor(user), router: j.byok ? userKeys.routerFor(j.ownerId) : null }); }
      catch (e) { evR({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false }); }
      return res.end();
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/)) && m === 'POST') {
      if (!needUser()) return;
      { const j0 = store.getJob(mm[1]); if (j0 && j0.ownerId !== user.id && !isAdmin) return forbidden(`cancel job ${mm[1]}`); }
      return json(res, 200, { cancelled: engine.cancel(mm[1], { ownerId: user.id, isAdmin }) });
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)$/)) && m === 'GET') {
      if (!needUser()) return;
      const j = store.getJob(mm[1]);
      if (!j) return json(res, 404, { error: 'not found', code: 'not_found' });
      if (j.ownerId !== user.id && !isAdmin) return forbidden(`view job ${mm[1]}`);
      const v = jobView(j);
      if (!isAdmin && j.engine) { delete v.prefer; delete v.calls; v.models = v.models.map(() => j.engine.label); v.switches = (v.switches || []).length; }
      return json(res, 200, v);
    }

    // ---------- admin ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin) {
        auth.log('admin_denied', { userId: user ? user.id : null, ip, detail: `${m} ${p}` });
        return json(res, user ? 403 : 401, { error: user ? 'Administrators only.' : 'Please sign in as an administrator.', code: user ? 'forbidden' : 'auth_required' });
      }
      const actor = user ? user.id : 'admin-token';
      // ---- plans, prices and subscriptions ----
      try {
        if (p === '/api/admin/plans' && m === 'GET') return json(res, 200, { plans: billing.plans({ all: true }), settings: billing.settings(), summary: billing.summary() });
        if (p === '/api/admin/plans' && m === 'POST') return json(res, 201, billing.createPlan(await body(req, 32 * 1024), actor));
        if ((mm = p.match(/^\/api\/admin\/plans\/(pl[0-9a-f]{10})$/))) {
          if (m === 'PUT') return json(res, 200, billing.updatePlan(mm[1], await body(req, 32 * 1024), actor));
          if (m === 'DELETE') return json(res, 200, billing.deletePlan(mm[1], actor));
        }
        if (p === '/api/admin/billing' && m === 'PUT') return json(res, 200, billing.updateSettings(await body(req, 16 * 1024)));
        if (p === '/api/admin/invoices' && m === 'GET') return json(res, 200, billing.allInvoices());
        // members: every account with its plan; change a member's plan directly
        if (p === '/api/admin/members' && m === 'GET') return json(res, 200, { members: billing.members(url.searchParams.get('q') || '').map((u) => ({ ...u, ownKey: userKeys.has(u.id) })), plans: billing.plans({ all: true }), platform: platform() });
        if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})\/plan$/))) {
          if (m === 'POST') { const b = await body(req, 16 * 1024); return json(res, 200, await billing.assign(mm[1], String(b.planId || ''), { days: b.days, actor, note: b.note })); }
          if (m === 'DELETE') return json(res, 200, billing.endActive(mm[1], actor));
        }
        // email settings (the key stays on the server: only its last 4 characters are ever shown)
        if (p === '/api/admin/mail' && m === 'GET') return json(res, 200, mailView());
        if (p === '/api/admin/mail' && m === 'PUT') {
          const b = await body(req, 16 * 1024), cur = auth.getSetting('mail', null) || {};
          const next = { ...cur };
          if (b.url !== undefined) { const u = String(b.url || '').trim(); if (u && !/^https:\/\/[^\s]+$/.test(u)) return json(res, 400, { error: 'رابط مزوّد البريد يبدأ بـ https://', code: 'bad_url' }); next.url = u; }
          if (b.from !== undefined) next.from = String(b.from || '').trim().slice(0, 200);
          if (b.key !== undefined && b.key !== '') { const k = String(b.key).trim(); next.auth = k ? (/^(Bearer|Basic) /i.test(k) ? k : 'Bearer ' + k) : ''; }
          if (b.clearKey) next.auth = '';
          auth.setSetting('mail', next);
          auth.log('mail_settings_updated', { ip, detail: { by: actor, url: next.url, from: next.from, key: next.auth ? 'set' : 'none' } });
          return json(res, 200, mailView());
        }
        if (p === '/api/admin/mail/test' && m === 'POST') {
          const b = await body(req, 16 * 1024);
          const to = String(b.to || (user && user.email) || '').trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json(res, 400, { error: 'اكتب بريداً صحيحاً للتجربة.', code: 'bad_email' });
          try { const r = await mail.send({ to, subject: 'رسالة تجربة من منصة بنّاء', text: 'إن وصلتك هذه الرسالة فإرسال البريد في منصتك يعمل.\n' + baseUrl(req) }); return json(res, 200, { ok: r.mode === 'webhook', mode: r.mode, to }); }
          catch (e) { return json(res, 502, { ok: false, error: e.message, code: 'mail_failed' }); }
        }
        if (p === '/api/admin/subscriptions' && m === 'GET') return json(res, 200, { subscriptions: billing.list({ status: String(url.searchParams.get('status') || '') }), summary: billing.summary() });
        if ((mm = p.match(/^\/api\/admin\/subscriptions\/(sb[0-9a-f]{12})\/(approve|reject)$/)) && m === 'POST') {
          const b = await body(req, 16 * 1024);
          return json(res, 200, mm[2] === 'approve' ? await billing.approve(mm[1], actor, { note: b.note }) : await billing.reject(mm[1], actor, { note: b.note }));
        }
      } catch (e) { return fail(res, e); }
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
        if (user && mm[1] === user.id && (b.status === 'disabled' || (b.role !== undefined && b.role !== 'admin'))) return json(res, 409, { error: 'You cannot disable or demote your own account.', code: 'self' });
        try {
          const before = auth.get(mm[1]);
          const u = auth.adminUpdate(mm[1], b);
          auth.log('user_updated', { userId: mm[1], email: u.email, ip, detail: { by: actor, from: { role: before.role, status: before.status, canBuild: before.canBuild, canUseExternal: before.canUseExternal, canUseInternal: before.canUseInternal, canPublish: before.canPublish, limits: before.limits }, to: { role: u.role, status: u.status, canBuild: u.canBuild, canUseExternal: u.canUseExternal, canUseInternal: u.canUseInternal, canPublish: u.canPublish, limits: u.limits } } });
          return json(res, 200, u);
        } catch (e) { return fail(res, e); }
      }
      if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})\/(verify|activation)$/)) && m === 'POST') {
        const u = auth.get(mm[1]); if (!u) return json(res, 404, { error: 'not found', code: 'not_found' });
        if (mm[2] === 'verify') { const v = auth.setVerified(u.id, true); auth.log('email_verified_by_admin', { userId: u.id, email: u.email, ip, detail: { by: actor } }); return json(res, 200, v); }
        return json(res, 200, { activation: await sendActivation(req, u) });
      }
      if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})$/)) && m === 'DELETE') {
        // Delete a subscriber: account, sign-ins, own key, subscriptions, projects, published apps, backups, memory.
        // Invoices are kept as financial records. Administrators must be demoted first; nobody deletes their own account here.
        const u = auth.get(mm[1]); if (!u) return json(res, 404, { error: 'not found', code: 'not_found' });
        if (user && u.id === user.id) return json(res, 409, { error: 'لا يمكنك حذف حسابك أنت.', code: 'self' });
        if (u.role === 'admin') return json(res, 409, { error: 'هذا الحساب مدير. ألغِ صلاحية الإدارة أولاً ثم احذفه.', code: 'is_admin' });
        for (const [jid, r] of engine.running) if (r.ownerId === u.id) { try { engine.cancel(jid, { isAdmin: true }); } catch { /* already stopping */ } }
        const actorUser = user || { id: 'api-key', role: 'admin' };
        for (const sId of auth.db.prepare('SELECT id FROM sites WHERE user_id=?').all(u.id).map((r) => r.id)) { try { cloud.unpublish(actorUser, sId); } catch { /* gone */ } }
        for (const b of auth.db.prepare('SELECT file FROM backups WHERE user_id=?').all(u.id)) { try { fs.rmSync(path.resolve(cloud.backupsDir, path.basename(b.file)), { force: true }); } catch { /* gone */ } }
        const counts = { projects: store.listProjects(u.id, { includeArchived: true }).length, sites: 0 };
        fs.rmSync(store.p('projects', store.safeId(u.id)), { recursive: true, force: true });
        const ids = auth.db.prepare('SELECT id FROM memory_items WHERE user_id=?').all(u.id).map((r) => r.id); for (const i of ids) memory.remove(i);
        auth.db.exec('BEGIN');
        try {
          for (const t of ['sessions', 'resets', 'usage', 'build_events', 'user_keys', 'subscriptions', 'backups', 'core_runs', 'publish_log']) {
            if (auth.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t)) auth.db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(u.id);
          }
          auth.db.prepare('DELETE FROM users WHERE id=?').run(u.id);
          auth.db.exec('COMMIT');
        } catch (e) { auth.db.exec('ROLLBACK'); return fail(res, e); }
        auth.log('user_deleted', { userId: u.id, email: u.email, ip, detail: { by: actor, projects: counts.projects } });
        return json(res, 200, { ok: true, deleted: { id: u.id, email: u.email, projects: counts.projects } });
      }
      if ((mm = p.match(/^\/api\/admin\/users\/(u[0-9a-f]{16})\/reset-link$/)) && m === 'POST') {
        const u = auth.get(mm[1]); if (!u) return json(res, 404, { error: 'not found' });
        const b = await body(req, 16 * 1024).catch(() => ({}));
        const token = auth.issueReset(u.id);
        const link = `${baseUrl(req)}/?reset=${token}`;
        // send: email the link straight to the subscriber's own address (never to anyone else)
        let delivery = null;
        if (b && b.send) {
          if (mail.mode !== 'webhook') delivery = { sent: false, reason: 'mail_not_configured' };
          else {
            try {
              await mail.send({ to: u.email, subject: 'تعيين كلمة مرور جديدة — بنّاء',
                html: buttonEmail({ greeting: `مرحباً ${u.name || ''}،`, lines: [`أرسلت إدارة منصة بنّاء رابطاً لتعيين كلمة مرور جديدة لحسابك (${u.email}).`], button: 'تعيين كلمة مرور جديدة', link, validity: 'الرابط صالح 30 دقيقة ولمرة واحدة.', ignore: 'إن لم تطلب ذلك فتجاهل هذه الرسالة؛ كلمة مرورك الحالية تبقى كما هي.' }),
                text: `مرحباً ${u.name || ''}،\n\nأرسلت إدارة منصة بنّاء رابطاً لتعيين كلمة مرور جديدة لحسابك (${u.email}). افتحه خلال 30 دقيقة:\n${link}\n\nإن لم تطلب ذلك فتجاهل هذه الرسالة؛ كلمة مرورك الحالية تبقى كما هي.\n\n—\nSet a new Bannaa password (valid 30 minutes): ${link}` });
              delivery = { sent: true, to: u.email };
            } catch (e) { auth.log('mail_failed', { email: u.email, detail: e.message }); delivery = { sent: false, reason: 'send_failed', detail: e.message }; }
          }
        }
        auth.log('reset_link_by_admin', { userId: u.id, email: u.email, ip, detail: { by: actor, emailed: !!(delivery && delivery.sent) } });
        return json(res, 200, { link, expiresInMinutes: 30, ...(delivery ? { delivery } : {}) });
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
        if (b.emailVerification !== undefined) auth.setSetting('emailVerification', b.emailVerification === 'off' ? 'off' : 'required');
        if (b.antiAbuse && typeof b.antiAbuse === 'object') antiAbuse.update(b.antiAbuse);
        if (b.maxConcurrentBuilds !== undefined) auth.setSetting('maxConcurrentBuilds', Math.max(1, Math.min(100, Math.floor(+b.maxConcurrentBuilds || 1))));
        if (b.defaultLimits !== undefined) auth.setSetting('defaultLimits', cleanLimits(b.defaultLimits || {}));
        auth.log('platform_updated', { ip, detail: { by: actor, ...b } });
        return json(res, 200, platform());
      }
      // ---- Bannaa Cloud (admin) ----
      if (p === '/api/admin/cloud' && m === 'GET') {
        let hostStats = null;
        if (appHostInternal) { try { hostStats = await (await fetch(appHostInternal + '/stats', { signal: AbortSignal.timeout(3000) })).json(); } catch (e) { hostStats = { error: `app host unreachable: ${e.message}` }; } }
        const sys = await system.snapshot([]);
        return json(res, 200, { ...cloud.overviewAdmin(), sites: cloud.listAllSites(), platformBackups: cloud.listPlatformBackups(), system: sys, disk: require('./hardware').diskInfo(store.dir), appHost: hostStats });
      }
      if ((mm = p.match(/^\/api\/admin\/cloud\/sites\/(s[0-9a-f]{16})\/(suspend|resume|stop|start|unpublish)$/)) && m === 'POST') {
        const b = await body(req, 16 * 1024);
        const adminUser = user || { id: 'admin-token', role: 'admin' };
        try { return json(res, 200, await publisher.act(adminUser, mm[1], mm[2] === 'unpublish' ? 'delete' : mm[2], { reason: b.reason })); }
        catch (e) { return json(res, e.status || 400, { error: e.message, code: e.code }); }
      }
      if (p === '/api/admin/publish' && m === 'GET') return json(res, 200, await publisher.adminOverview());
      if (p === '/api/admin/cloud/backup' && m === 'POST') { try { return json(res, 201, cloud.platformBackup()); } catch (e) { return json(res, 500, { error: e.message }); } }
      if (p === '/api/admin/cloud/backups' && m === 'GET') return json(res, 200, cloud.listPlatformBackups());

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
      if (p === '/api/admin/local/check-updates' && m === 'POST') return json(res, 200, await local.checkUpdates());
      if ((mm = p.match(/^\/api\/admin\/local\/([\w.-]+)\/(update|rollback|remove)$/)) && m === 'POST') {
        const id = mm[1], act = mm[2];
        try {
          if (act === 'remove') {
            const b = await body(req, 16 * 1024);
            if (!b.confirm) return json(res, 400, { error: 'Removing a model deletes its files; confirm with confirm: true.', code: 'confirm' });
            auth.log('model_remove_requested', { ip, detail: { by: actor, id } });
            return json(res, 200, await local.remove(id));
          }
          auth.log(`model_${act}_requested`, { ip, detail: { by: actor, id } });
          return json(res, 200, act === 'update' ? await local.update(id) : await local.rollback(id));
        } catch (e) { return json(res, e.status || 500, { error: e.message, code: e.code || 'error' }); }
      }
      // ---- Bannaa AI Intelligence ----
      if (p === '/api/admin/intel' && m === 'GET') {
        const ov = await local.overview(url.searchParams.get('refresh') === '1');
        return json(res, 200, {
          core: core.settings(), routing: { preferInternal: !!manager.settings.preferInternal, externalEnabled: manager.settings.externalEnabled !== false },
          library: { rows: ov.rows, hardware: ov.hardware, storage: ov.storage, memory: ov.memory, settings: ov.settings, recommendation: ov.recommendation },
          roles: core.rolesPreview(null), models: manager.snapshot().map((x) => ({ id: x.id, label: x.label, type: x.type, status: x.status, usable: x.usable, metrics: x.metrics })),
          memory: memory.stats(), perf: memory.perf(), runs: core.runs({ limit: 30 }),
          selfDev: { proposals: selfDev.list().slice(0, 30), releases: selfDev.releases().slice(0, 20), testing: [...selfDev.jobs.keys()] },
          errors: store.tail('errors', 50), activity: auth.security(400).filter((e) => /^(selfdev_|model_|core_|memory_|intel_|local_)/.test(e.event)).slice(0, 80),
        });
      }
      if (p === '/api/admin/intel/settings' && m === 'PUT') {
        const b = await body(req, 64 * 1024);
        try {
          if (b.core) core.updateSettings(b.core);
          if (b.routing) manager.updateSettings({ ...(b.routing.preferInternal !== undefined ? { preferInternal: !!b.routing.preferInternal } : {}), ...(b.routing.externalEnabled !== undefined ? { externalEnabled: !!b.routing.externalEnabled } : {}) });
          if (b.library) local.updateSettings(b.library);
        } catch (e) { return json(res, 400, { error: e.message }); }
        auth.log('intel_settings_updated', { ip, detail: { by: actor, keys: Object.keys(b) } });
        return json(res, 200, { core: core.settings(), routing: { preferInternal: !!manager.settings.preferInternal, externalEnabled: manager.settings.externalEnabled !== false }, library: local.settings() });
      }
      if (p === '/api/admin/intel/memory' && m === 'GET') {
        const q = url.searchParams.get('q'), kind = url.searchParams.get('kind') || null;
        return json(res, 200, q ? memory.search(q, { admin: true, kinds: kind ? [kind] : null, limit: 30 }).map((x) => ({ ...x, content: x.content.slice(0, 400) })) : memory.list({ kind, limit: 100 }));
      }
      if ((mm = p.match(/^\/api\/admin\/intel\/memory\/(\d+)$/)) && m === 'GET') { const it = memory.get(+mm[1]); return it ? json(res, 200, it) : json(res, 404, { error: 'not found' }); }
      if ((mm = p.match(/^\/api\/admin\/intel\/memory\/(\d+)\/(share|unshare|delete)$/)) && m === 'POST') {
        const ok = mm[2] === 'delete' ? memory.remove(+mm[1]) : memory.setShared(+mm[1], mm[2] === 'share');
        if (!ok && mm[2] === 'share') return json(res, 409, { error: 'عناصر المشتركين خاصة بأصحابها ولا تُشارك مع غيرهم', code: 'private_item' });
        auth.log(`memory_${mm[2]}`, { ip, detail: { by: actor, id: +mm[1] } });
        return json(res, ok ? 200 : 404, { ok });
      }
      if (p === '/api/admin/intel/runs' && m === 'GET') return json(res, 200, core.runs({ limit: 100 }));
      if (p === '/api/admin/selfdev' && m === 'GET') return json(res, 200, { proposals: selfDev.list(), releases: selfDev.releases(), testing: [...selfDev.jobs.keys()] });
      if (p === '/api/admin/selfdev/analyze' && m === 'POST') return json(res, 200, selfDev.analyze());
      if (p === '/api/admin/selfdev/proposals' && m === 'POST') {
        const b = await body(req, 2 * 1048576);
        try {
          if (b.findingId) {
            const f = selfDev.analyze().findings.find((x) => x.id === b.findingId);
            if (!f || !f.proposal) return json(res, 404, { error: 'no proposal for that finding' });
            return json(res, 201, selfDev.create({ ...f.proposal, source: `analysis:${f.id}`, by: actor }));
          }
          if (b.goal) return json(res, 201, await selfDev.generate({ goal: String(b.goal).slice(0, 2000), file: b.file, by: actor }));
          return json(res, 201, selfDev.create({ title: b.title, rationale: b.rationale, changes: b.changes, source: 'admin', by: actor }));
        } catch (e) { return json(res, e.status || 400, { error: e.message, code: e.code || 'error', raw: e.raw }); }
      }
      if ((mm = p.match(/^\/api\/admin\/selfdev\/proposals\/(p[0-9a-z]+)$/)) && m === 'GET') { const pr = selfDev.get(mm[1]); return pr ? json(res, 200, { ...pr, diff: selfDev.diff(mm[1]) }) : json(res, 404, { error: 'not found' }); }
      if ((mm = p.match(/^\/api\/admin\/selfdev\/proposals\/(p[0-9a-z]+)\/(test|approve|apply|reject)$/)) && m === 'POST') {
        const b = await body(req, 16 * 1024);
        try {
          if (mm[2] === 'test') { selfDev.test(mm[1]); return json(res, 202, selfDev.get(mm[1])); }
          if (mm[2] === 'approve') return json(res, 200, selfDev.approve(mm[1], actor, { confirmSensitive: !!b.confirmSensitive }));
          if (mm[2] === 'apply') { if (!b.confirm) return json(res, 400, { error: 'Applying changes the running platform; confirm with confirm: true.', code: 'confirm' }); return json(res, 200, selfDev.apply(mm[1], actor)); }
          return json(res, 200, selfDev.reject(mm[1], actor));
        } catch (e) { return json(res, e.status || 400, { error: e.message, code: e.code || 'error' }); }
      }
      if ((mm = p.match(/^\/api\/admin\/selfdev\/releases\/(r[0-9a-z]+)\/rollback$/)) && m === 'POST') {
        try { return json(res, 200, selfDev.rollback(mm[1], actor)); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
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

    // ---------- admin pages: guarded on the server (route guard) ----------
    // Not an administrator -> sent away at once (subscriber to their dashboard, visitor to sign-in); logged.
    // The advanced editor (/editor) is the administrator's own workspace; subscribers have «مشاريعي» (/#projects).
    const editorPage = p === '/editor' || p === '/index.html';
    if ((m === 'GET' || m === 'HEAD') && (editorPage || p === '/control' || p === '/control.html' || p === '/admin' || p.startsWith('/admin/'))) {
      if (!isAdmin) {
        auth.log('admin_denied', { userId: user ? user.id : null, ip, detail: `page ${p}` });
        res.writeHead(302, { location: user ? (editorPage ? '/#projects' : '/#dashboard') : '/' + (editorPage && /^\?reset=[\w-]+$/.test(url.search) ? url.search : ''), 'cache-control': 'no-store' }); return res.end();
      }
      if (p.startsWith('/admin')) { res.writeHead(302, { location: '/#admin', 'cache-control': 'no-store' }); return res.end(); }
    }
    // ---------- static web app ----------
    if (m === 'GET' && !isApi) {
      // '/' is the studio (build, my projects, dashboard, plans). /editor is the administrator's advanced editor.
      const rel = p === '/' ? 'studio.html' : p === '/studio' ? 'studio.html' : p === '/editor' ? 'index.html' : p === '/control' ? 'control.html' : p === '/publish' ? 'publish.html' : p.slice(1);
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
    server, store, auth, manager, router, engine, engines, billing, userKeys, antiAbuse, ready, local, cloud, memory, core, selfDev, publisher, agent,
    close: async () => { billing.stop(); await local.shutdown().catch(() => {}); manager.stopHealthLoop(); clearInterval(limiter.timer); return new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(() => { try { auth.db.close(); } catch { /* already closed */ } r(); }); }); },
  };
}

module.exports = { createApp };
