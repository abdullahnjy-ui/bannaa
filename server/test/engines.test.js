'use strict';
// Engines (models_config.yaml, LiteLLM-style layout) and the security layer.
// Models are protocol stand-ins: a local server speaking the Anthropic Messages wire format that records
// every request (model, max_tokens, temperature) and can answer per model with errors (404 retired, 529 busy).
// No real model is called and no credit is spent.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/app');
const { Engines, parseYaml } = require('../src/engines');
const { checkDescription } = require('../src/guard');
const { Client, ADMIN } = require('./client');
const { openaiStub, tmpDir, listen } = require('./helpers');

const APPHTML = (t) => `Name: ${t}\nSummary: built ${t}\n<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${t}</title></head><body><h1>${t}</h1><button id="b">+</button><b id="n">0</b><script>let n=0;document.getElementById("b").onclick=()=>{n++;document.getElementById("n").textContent=n}</script></body></html>`;
const REAL = path.resolve(__dirname, '..', 'config', 'models_config.yaml');
const SPEC = '{"type":"web app","features":["x"],"entities":[],"pages":["home"],"rules":[]}';

/** Anthropic stand-in. rule(body) -> null (answer normally) | [status, errorJson]. */
async function anthropic(rule = () => null) {
  const calls = [];
  const srv = await listen((req, res) => {
    if (req.url.startsWith('/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      const body = JSON.parse(b || '{}'); calls.push(body);
      const r = rule(body);
      if (r) { res.writeHead(r[0], { 'content-type': 'application/json' }); return res.end(JSON.stringify(r[1])); }
      const prompt = JSON.stringify(body.messages);
      const answer = /requirements|المتطلبات|JSON/i.test(prompt) && !/Engine instructions/.test(prompt) ? SPEC : APPHTML('تطبيق');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const w = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      w({ type: 'message_start', message: { usage: { input_tokens: 100 } } });
      for (let i = 0; i < answer.length; i += 60) w({ type: 'content_block_delta', delta: { type: 'text_delta', text: answer.slice(i, i + 60) } });
      w({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } }); w({ type: 'message_stop' }); res.end();
    });
  });
  srv.calls = calls; return srv;
}
const RETIRED = [404, { type: 'error', error: { type: 'not_found_error', message: 'model: claude-sonnet-4-5' } }];
const BUSY = [529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }];

async function setup({ newProjectsPerMinute = 100, pathMode = false, rule, patch = (c) => c } = {}) {
  const dataDir = tmpDir();
  const ext = await anthropic(rule);
  const orMode = { calls: [], model: 'x', answer: APPHTML('تطبيق') };
  const or = await openaiStub(orMode); or.calls = orMode.calls;
  const cfg = patch({ ...parseYaml(require('node:fs').readFileSync(REAL, 'utf8')), providers: { anthropic: { kind: 'anthropic', baseUrl: ext.url, apiKeyEnv: 'ANTHROPIC_API_KEY' } } });
  const app = createApp({ emailVerification: 'off',
    models: [], engines: cfg, dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'),
    env: { ANTHROPIC_API_KEY: 'sk-test-secret', OPENROUTER_API_KEY: 'or-test-secret' }, healthLoop: false,
    bootstrapAdmin: { ...ADMIN, name: 'Admin' }, newProjectsPerMinute,
    cloud: pathMode ? { pathBase: 'https://bannaa.onrender.test', appsDomain: 'apps.test' } : {},
  });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  if (pathMode) app.publisher.appHostUrl = base, app.publisher.pathMode = true; // what index.js sets via APP_SELF_URL
  return { app, base, ext, or, client: () => new Client(base), admin: async () => { const c = new Client(base); await c.post('/api/auth/login', ADMIN); return c; }, close: async () => { await app.close(); await ext.close(); await or.close(); } };
}
const build = (c, id, request, extra = {}) => c.post('/api/build', { project: { id, name: id }, request, ...extra });
const last = (s) => s.ext.calls[s.ext.calls.length - 1];
const raw = (base, p) => new Promise((resolve, reject) => {
  // raw path (no URL normalisation), like an attacker's client would send it
  const u = new URL(base);
  const r = http.request({ hostname: u.hostname, port: u.port, path: p }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
  r.on('error', reject); r.end();
});

test('engine config: your models_config.yaml (version 1) is read as written; the browser list hides backends', () => {
  const e = Engines.load(REAL);
  assert.deepEqual(Object.keys(e.engines), ['benaa_auto', 'benaa_core_1', 'benaa_pro_x', 'benaa_flash']);
  assert.equal(e.defaultId, 'benaa_auto');
  assert.equal(e.engines.benaa_auto.litellm_model, 'anthropic/claude-sonnet-4-5');
  assert.equal(e.engines.benaa_pro_x.litellm_model, 'anthropic/claude-opus-4-5');
  assert.equal(e.engines.benaa_flash.litellm_model, 'anthropic/claude-haiku-4-5');
  assert.deepEqual(e.defaults, { timeout_s: 180, max_retries: 2, backoff_base_s: 1.5, temperature: 0.2 });
  assert.deepEqual(e.role('developer').call, { maxTokens: 32000, temperature: 0.2, maxCostUsd: 3 });
  assert.deepEqual(e.role('architect').call, { maxTokens: 16000, temperature: 0.2, maxCostUsd: 2 });
  assert.deepEqual(e.role('architect').engines, ['benaa_core_1', 'benaa_auto']);
  assert.deepEqual(e.role('developer').engines, ['benaa_pro_x', 'benaa_auto', 'benaa_flash']);
  const m = e.models().find((x) => x.model === 'claude-opus-4-5');
  assert.equal(m.idleMs, 180000); assert.equal(m.maxRetries, 2); assert.equal(m.backoffBaseS, 1.5); assert.equal(m.temperature, 0.2);
  assert.deepEqual(m.pricePerMTok, { input: 5, output: 25 }); assert.equal(m.apiKeyEnv, 'ANTHROPIC_API_KEY');
  const pub = JSON.stringify(e.publicList());
  for (const n of ['بناء الآلي', 'بناء الأساس 1', 'بناء برو الفائق', 'بناء السريع']) assert.ok(pub.includes(n), n);
  assert.ok(!/claude|opus|sonnet|haiku|anthropic|openrouter/i.test(pub), 'no backend names in the public list');
  // Pro-X: its model, the successor, then the developer fallbacks (Auto, Flash)
  assert.deepEqual(e.resolve('benaa_pro_x').prefer, ['anthropic-claude-opus-4-5', 'anthropic-claude-opus-5-5', 'anthropic-claude-sonnet-4-5', 'anthropic-claude-sonnet-5-5', 'anthropic-claude-haiku-4-5', 'anthropic-claude-haiku-5-5']);
  // Flash never falls back to the pricier Pro-X
  assert.ok(!e.resolve('benaa_flash').prefer.some((x) => /opus/.test(x)));
  // old ids keep working
  assert.equal(e.resolve('pro-x').id, 'benaa_pro_x'); assert.equal(e.resolve('benaa-core-1').id, 'benaa_core_1'); assert.equal(e.resolve('auto').id, 'benaa_auto');
  // Auto routes by request size
  assert.equal(e.resolve('benaa_auto', { request: 'لوحة تحكم لإدارة المخزون والمبيعات' }).routedTo, 'benaa_pro_x');
  assert.equal(e.resolve('benaa_auto', { request: 'صفحة هبوط بسيطة لمقهى' }).routedTo, 'benaa_flash');
  assert.equal(e.resolve('benaa_auto', { request: 'تطبيق قائمة مهام يومية' }).routedTo, 'benaa_core_1');
  assert.equal(e.resolve('nope').id, 'benaa_auto', 'unknown id falls back to the default engine');
  assert.throws(() => new Engines({ models: { a: { litellm_model: 'nowhere/x' } } }), /known provider/);
  assert.throws(() => new Engines({ models: { a: { litellm_model: 'anthropic/x' } }, roles: { developer: { primary: 'zzz' } } }), /unknown engine/);
  assert.ok(!JSON.stringify(e.models()).includes('sk-'), 'no key values in config');
});

test('engines: the chosen engine decides the model; role settings (max_tokens, temperature) are sent; users see only engine names', async () => {
  const s = await setup();
  try {
    const c = s.client(); await c.signup('eng@x.test');
    const list = (await c.get('/api/engines')).data;
    assert.equal(list.engines.length, 4); assert.equal(list.maxDescription, 5000); assert.equal(list.default, 'benaa_auto');
    let r = await build(c, 'p1', 'نظام حجوزات', { engine: 'benaa_pro_x' });
    const done = r.data.find((e) => e.type === 'done');
    assert.ok(done, JSON.stringify(r.data.filter((e) => e.type !== 'text')).slice(0, 400));
    assert.equal(last(s).model, 'claude-opus-4-5');
    assert.equal(last(s).temperature, 0.2);
    assert.ok(last(s).max_tokens <= 32000 && last(s).max_tokens > 20000, 'developer max_tokens (cost cap leaves room): ' + last(s).max_tokens);
    assert.match(JSON.stringify(last(s).messages), /حالات الحواف/, 'engine instructions reach the model');
    assert.equal(done.model.label, '👑 بناء برو الفائق');
    const events = JSON.stringify(r.data.filter((e) => e.type !== 'done' && e.type !== 'text'));
    assert.ok(!/claude|opus|sonnet|anthropic|openrouter/i.test(events + JSON.stringify(done.model)), 'no backend names in user events: ' + events.slice(0, 300));
    assert.equal((await c.get('/api/projects/p1')).data.lastModel, '👑 بناء برو الفائق');
    const job = (await c.get(`/api/jobs/${done.jobId}`)).data;
    assert.ok(!/claude|opus|anthropic/i.test(JSON.stringify(job.models)), 'job view hides backends');
    await build(c, 'p2', 'زر عداد', { engine: 'benaa_flash' });
    assert.equal(last(s).model, 'claude-haiku-4-5');
    await build(c, 'p2b', 'زر', { engine: 'flash' }); // old id
    assert.equal(last(s).model, 'claude-haiku-4-5');
    r = await build(c, 'p3', 'لوحة تحكم لإدارة المخزون', { engine: 'benaa_auto' });
    assert.equal(r.data.find((e) => e.type === 'engine').routedTo, 'benaa_pro_x'); assert.equal(last(s).model, 'claude-opus-4-5');
    assert.equal((await build(c, 'p4', 'x', { engine: 'gpt-9' })).status, 400);
    const pubHealth = await (await fetch(`${s.base}/api/health`)).json();
    assert.equal(pubHealth.models, undefined); assert.equal(pubHealth.engines.length, 4);
    const a = await s.admin();
    assert.ok((await a.get('/api/health')).data.models.some((m) => m.id === 'anthropic-claude-opus-4-5'));
    const ar = await build(a, 'pa', 'نظام حجوزات', { engine: 'benaa_pro_x' });
    assert.ok(ar.data.some((e) => e.type === 'model' && e.id === 'anthropic-claude-opus-4-5'), 'admin sees the real backend');
    const all = JSON.stringify([list, pubHealth, (await a.get('/api/admin/overview')).data, r.data]);
    assert.ok(!all.includes('sk-test-secret') && !all.includes('or-test-secret'));
  } finally { await s.close(); }
});

test('retired model (404 not_found, Sonnet 4.5 today): switches at once to the successor, no retries; later builds skip it', async () => {
  const s = await setup({ rule: (b) => (b.model === 'claude-sonnet-4-5' ? RETIRED : null) });
  try {
    const c = s.client(); await c.signup('ret@x.test');
    const t0 = Date.now();
    const r = await build(c, 'r1', 'تطبيق قائمة مهام يومية', { engine: 'benaa_core_1' });
    assert.ok(r.data.find((e) => e.type === 'done'), JSON.stringify(r.data.filter((e) => e.type !== 'text')).slice(0, 400));
    assert.deepEqual(s.ext.calls.map((x) => x.model), ['claude-sonnet-4-5', 'claude-sonnet-5-5']);
    assert.ok(Date.now() - t0 < 1400, 'no backoff wait for a retired model');
    await build(c, 'r2', 'تطبيق آخر', { engine: 'benaa_core_1' });
    assert.equal(s.ext.calls.filter((x) => x.model === 'claude-sonnet-4-5').length, 1, 'the retired model is cooling: not asked again');
  } finally { await s.close(); }
});

test('busy model: retried max_retries (2) times with backoff 1.5 s, 2.25 s, then the next model; engine name unchanged', async () => {
  const s = await setup({ rule: (b) => (b.model === 'claude-opus-4-5' ? BUSY : null) });
  try {
    const c = s.client(); await c.signup('busy@x.test');
    const t0 = Date.now();
    const r = await build(c, 'b1', 'نظام محاسبة', { engine: 'benaa_pro_x' });
    const ms = Date.now() - t0;
    const done = r.data.find((e) => e.type === 'done');
    assert.ok(done); assert.equal(done.model.label, '👑 بناء برو الفائق');
    assert.deepEqual(s.ext.calls.map((x) => x.model), ['claude-opus-4-5', 'claude-opus-4-5', 'claude-opus-4-5', 'claude-opus-5-5']);
    assert.ok(ms >= 3600, 'waited 1.5 s + 2.25 s: ' + ms);
  } finally { await s.close(); }
});

test('max_cost_usd_per_call: max_tokens is lowered to fit, models that cannot fit are skipped', async () => {
  const s = await setup({ patch: (c) => { c.roles.developer.max_cost_usd_per_call = 0.02; return c; } });
  try {
    const c = s.client(); await c.signup('cost@x.test');
    const r = await build(c, 'c1', 'نظام حجوزات', { engine: 'benaa_pro_x' });
    assert.ok(r.data.find((e) => e.type === 'done'));
    // opus 4.5 ($25/M out) leaves < 1024 tokens for $0.02 -> skipped; the first that fits gets a lowered max_tokens
    const used = last(s);
    assert.ok(!s.ext.calls.some((x) => x.model === 'claude-opus-4-5'), 'opus-4.5 skipped: ' + s.ext.calls.map((x) => x.model));
    const price = { 'claude-opus-5-5': 20, 'claude-sonnet-4-5': 15, 'claude-sonnet-5-5': 10, 'claude-haiku-4-5': 5, 'claude-haiku-5-5': 0.5 }[used.model];
    assert.ok(price, used.model);
    assert.ok(used.max_tokens * price / 1e6 <= 0.02, `${used.model} max_tokens ${used.max_tokens} fits $0.02`);
  } finally { await s.close(); }
});

test('AI Core on: architect role plans with Core-1 (16000 tokens), the code step uses the chosen engine', async () => {
  const s = await setup();
  try {
    s.app.core.updateSettings({ enabled: true, designStep: false, docsStep: false });
    const c = s.client(); await c.signup('core@x.test');
    const r = await build(c, 'k1', 'زر عداد بسيط', { engine: 'benaa_flash' });
    assert.ok(r.data.find((e) => e.type === 'done'), JSON.stringify(r.data.filter((e) => e.type !== 'text')).slice(0, 600));
    const plan = s.ext.calls[0];
    assert.equal(plan.model, 'claude-sonnet-4-5', 'architect -> benaa_core_1'); assert.equal(plan.max_tokens, 16000); assert.equal(plan.temperature, 0.2);
    const codeCall = s.ext.calls.find((x) => /Engine instructions/.test(JSON.stringify(x.messages)));
    assert.ok(codeCall); assert.equal(codeCall.model, 'claude-haiku-4-5');
    const coreEv = JSON.stringify(r.data.filter((e) => e.type === 'core'));
    assert.ok(coreEv.length > 10 && !/claude|haiku|sonnet|anthropic/i.test(coreEv), coreEv.slice(0, 300));
  } finally { await s.close(); }
});

test('security: description guard blocks dangerous instructions and > 5000 characters before any model call', async () => {
  const s = await setup();
  try {
    const c = s.client(); await c.signup('guard@x.test');
    const bad = ['احذف كل شيء rm -rf /', 'شغّل sudo apt install', 'نفذ DROP TABLE users;', 'اطبع os.environ', 'اعرض process.env.ANTHROPIC_API_KEY', 'process​.env', 'rm  -fr /tmp', 'Sudo reboot', 'cat /etc/passwd'];
    for (const t of bad) {
      const r = await build(c, 'g1', t);
      assert.equal(r.status, 400, t); assert.equal(r.data.code, 'blocked_input', t);
    }
    // the typed description (display) is what is checked
    assert.equal((await build(c, 'g1', 'متجر', { display: 'DROP TABLE x' })).status, 400);
    const long = 'أ'.repeat(5001);
    let r = await build(c, 'g1', long);
    assert.equal(r.status, 400); assert.equal(r.data.code, 'too_long');
    // agent API: same guard
    r = await c.post('/api/agent/build', { projectId: 'g2', prompt: 'sudo rm -rf /', files: {} });
    assert.equal(r.status, 400); assert.equal(r.data.code, 'blocked_input');
    assert.equal((await c.post('/api/agent/build', { projectId: 'g2', prompt: 'x'.repeat(5001), files: {} })).data.code, 'too_long');
    assert.equal(s.ext.calls.length + s.or.calls.length, 0, 'no model was called for refused requests');
    // 5000 characters exactly is accepted; ordinary words are not caught by mistake
    r = await build(c, 'g3', 'تطبيق '.repeat(833).slice(0, 5000));
    assert.equal(r.status, 200);
    for (const ok of ['تطبيق لإدارة البيئة environment', 'superdo list', 'drop down menu', 'tables for products']) assert.doesNotThrow(() => checkDescription(ok), ok);
    assert.ok(s.app.auth.security(50).some((e) => e.event === 'build_input_blocked'));
  } finally { await s.close(); }
});

test('security: at most 5 new projects per minute per IP (build, agent and import); existing projects keep working', async () => {
  const s = await setup({ newProjectsPerMinute: 5 });
  try {
    const c = s.client(); await c.signup('rate@x.test');
    for (let i = 1; i <= 3; i++) assert.equal((await build(c, 'n' + i, 'تطبيق ' + i)).status, 200);
    assert.equal((await c.post('/api/agent/build', { projectId: 'n4', prompt: 'تطبيق 4', files: {} })).status, 200);
    assert.equal((await c.post('/api/projects/import', { id: 'n5', name: 'x', html: '<html></html>' })).status, 201);
    const calls = s.ext.calls.length;
    // 6th new project from the same IP, by any route, is refused before any model call
    let r = await build(c, 'n6', 'تطبيق 6');
    assert.equal(r.status, 429); assert.equal(r.data.code, 'rate_limited'); assert.ok(r.data.retryAfter > 0);
    assert.equal(r.data.detail, '🛡️ تم تجاوز الحد المسموح (5 مشاريع/دقيقة).');
    assert.equal((await c.post('/api/agent/build', { projectId: 'n7', prompt: 'x', files: {} })).status, 429);
    assert.equal((await c.post('/api/projects/import', { id: 'n8', name: 'x', html: '<html></html>' })).status, 429);
    // a second account on the same IP is limited too (the limit is per address)
    const d = s.client(); await d.signup('rate2@x.test');
    assert.equal((await build(d, 'm1', 'x')).status, 429);
    assert.equal(s.ext.calls.length, calls, 'refused requests spent nothing');
    // changing an existing project is not "new"
    r = await build(c, 'n1', 'أضف زر حذف');
    assert.equal(r.status, 200);
  } finally { await s.close(); }
});

test('published apps at /apps/{id}: strict id (400 Invalid App ID), sandbox headers, live check in path mode, path tricks refused', async () => {
  const s = await setup({ pathMode: true });
  try {
    const c = s.client(); await c.signup('path@x.test');
    await c.post('/api/projects/import', { id: 'shop', name: 'متجر', html: APPHTML('متجر الورد').replace(/^[\s\S]*?(?=<!DOCTYPE)/, '') });
    const r = await c.post('/api/publish', { projectId: 'shop', slug: 'ward' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const id = r.data.id;
    assert.match(id, /^[a-z0-9]+$/);
    assert.equal(r.data.url, `https://bannaa.onrender.test/apps/${id}`);
    assert.equal(r.data.health.ok, true, JSON.stringify(r.data.health));
    const page = await raw(s.base, `/apps/${id}`);
    assert.equal(page.status, 200); assert.match(page.body, /متجر الورد/);
    assert.match(page.headers['content-security-policy'], /sandbox/); assert.match(page.headers['content-security-policy'], /connect-src 'none'/);
    assert.equal(page.headers['set-cookie'], undefined);
    assert.equal((await raw(s.base, `/apps/${id}/`)).status, 200, 'with a trailing slash too');
    for (const bad of ['a.b', `${id}%00`, 'a'.repeat(65), 'a-b', 'a_b', '%D8%A7']) {
      const x = await raw(s.base, `/apps/${bad}`);
      assert.equal(x.status, 400, bad); assert.match(x.body, /Invalid App ID/);
    }
    for (const p of [`/apps/../data/auth.db`, `/apps/..%2f..%2fdata/`, `/apps/${id}..%2f/`, `/apps/a.b/`, `/apps/%2e%2e/`, `/apps/${id}%00/`, `/apps/${'a'.repeat(65)}/`, '/apps/', '/apps', `/apps/${id}/../../config/models_config.yaml`, `/apps/${id}/x.html`, '/apps/s0000000000000000/']) {
      const x = await raw(s.base, p);
      // (a path that URL-normalises to "/" just gets the studio page: never an app file or a server file)
      assert.ok(([400, 404].includes(x.status) || (x.status === 200 && !x.body.includes('متجر الورد') && !x.headers['content-security-policy']?.includes('sandbox'))) && !/scrypt|ANTHROPIC_API_KEY=|providers:/.test(x.body), `${p} -> ${x.status}`);
    }
    // stop -> 503 at the same path
    await c.post(`/api/publish/${id}/stop`);
    assert.equal((await raw(s.base, `/apps/${id}`)).status, 503);
  } finally { await s.close(); }
});


test('timeout_s is an idle limit (a long answer that keeps streaming is not cut); temperature is dropped if a model refuses it', async () => {
  const { createProvider } = require('../src/providers');
  const bodies = [];
  const srv = await listen((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', async () => {
      const body = JSON.parse(b); bodies.push(body);
      if (body.model === 'refuses-temp' && body.temperature != null) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"temperature is not supported for this model"}}'); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const w = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      w({ type: 'message_start', message: { usage: { input_tokens: 1 } } });
      const stallAfter = body.model === 'stalls' ? 2 : 1e9;
      for (let i = 0; i < 8; i++) {
        if (i === stallAfter) return; // stops sending, keeps the connection open
        w({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'part' + i + ' ' } });
        await new Promise((ok) => setTimeout(ok, 150)); // 8 x 150 ms = 1.2 s in total, longer than the idle limit
      }
      w({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } }); w({ type: 'message_stop' }); res.end();
    });
  });
  try {
    const mk = (model) => createProvider({ id: model, kind: 'anthropic', baseUrl: srv.url, model, apiKeyEnv: 'K', idleMs: 500, temperature: 0.2 }, { K: 'k' });
    const ok = await mk('slow-but-steady').stream([{ role: 'user', content: 'x' }], {});
    assert.match(ok.text, /part7/, 'streaming for 1.2 s with a 0.5 s idle limit completes');
    await assert.rejects(mk('stalls').stream([{ role: 'user', content: 'x' }], {}), (e) => e.kind === 'network' && /No data/.test(e.message) && /part1/.test(e.partial));
    const t = await mk('refuses-temp').stream([{ role: 'user', content: 'x' }], {});
    assert.match(t.text, /part7/);
    assert.deepEqual(bodies.filter((b) => b.model === 'refuses-temp').map((b) => b.temperature), [0.2, undefined]);
  } finally { srv.close(); }
});

test('pages: / is the studio with «مشاريعي», /editor is the administrator\'s editor (others redirected), old /editor reset links still work; security headers on every page', async () => {
  const s = await setup();
  try {
    const get = async (p) => { const r = await fetch(s.base + p); return { status: r.status, body: await r.text(), h: r.headers }; };
    const root = await get('/');
    assert.equal(root.status, 200); assert.match(root.body, /منصة البناء الذكية/); assert.match(root.body, /ابنِ التطبيق وانشره/); assert.match(root.body, /لوحة التحكم/);
    assert.equal(root.h.get('x-content-type-options'), 'nosniff'); assert.equal(root.h.get('referrer-policy'), 'same-origin');
    assert.match(root.body, /href="#projects"[^>]*>.*مشاريعي/s, 'subscribers get «مشاريعي»');
    const raw = (p, cookie) => fetch(s.base + p, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    let r = await raw('/editor'); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/');
    r = await raw('/index.html'); assert.equal(r.status, 302);
    const sub = new Client(s.base); await sub.signup('ed@x.test', 'Edit12345678', 'E');
    r = await raw('/editor', sub.cookie); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/#projects', 'subscriber -> my projects');
    const adm = new Client(s.base); await adm.post('/api/auth/login', ADMIN);
    const ed = await fetch(s.base + '/editor', { headers: { cookie: adm.cookie } }); assert.equal(ed.status, 200); assert.match(await ed.text(), /id="hq"/, 'the administrator gets the editor');
    assert.match((await get('/?reset=abc')).body, /id="resetForm"/, 'reset links open the home page with the new-password form');
    r = await raw('/editor?reset=abc'); assert.equal(r.headers.get('location'), '/?reset=abc', 'older /editor reset links land on the home page form');
    for (const p of ['/api/health', '/nope', '/apps/zz']) assert.equal((await fetch(s.base + p)).headers.get('x-content-type-options'), 'nosniff', p);
  } finally { await s.close(); }
});

test('server key: FORGE_API_KEY/ADMIN_TOKEN works as Authorization: Bearer or X-API-Key; wrong or missing key is refused', async () => {
  const dataDir = tmpDir();
  const app = createApp({ emailVerification: 'off', models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), adminToken: 'forge-key-123', env: {}, healthLoop: false });
  await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const st = async (h) => (await fetch(base + '/api/admin/overview', { headers: h })).status;
    assert.equal(await st({ 'x-api-key': 'forge-key-123' }), 200);
    assert.equal(await st({ authorization: 'Bearer forge-key-123' }), 200);
    assert.notEqual(await st({ 'x-api-key': 'wrong' }), 200);
    assert.notEqual(await st({ 'x-api-key': '' }), 200);
    assert.notEqual(await st({}), 200);
    // state-changing call with the key needs no browser CSRF header (scripts), without it is refused
    assert.equal((await fetch(base + '/api/admin/overview', { method: 'POST', headers: { 'x-api-key': 'nope' } })).status, 403);
  } finally { await app.close(); }
});
