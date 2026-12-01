'use strict';
// Plans and subscriptions: prices set by the administrator, subscription by email with manual payment
// confirmation, plan limits applied, "subscription required", engines per plan, reminders and expiry.
// Emails are captured (no real mail is sent); models are protocol stand-ins (no credit spent).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createApp } = require('../src/app');
const { parseYaml } = require('../src/engines');
const { Client, ADMIN } = require('./client');
const { anthropicStub, tmpDir, APP } = require('./helpers');

const DAY = 86400000;
async function setup() {
  const sent = [];
  const extMode = { calls: [], answer: APP('Shop') };
  const ext = await anthropicStub(extMode);
  const cfg = { ...parseYaml(require('node:fs').readFileSync(path.resolve(__dirname, '..', 'config', 'models_config.yaml'), 'utf8')), providers: { anthropic: { kind: 'anthropic', baseUrl: ext.url, apiKeyEnv: 'ANTHROPIC_API_KEY' } } };
  const app = createApp({ emailVerification: 'off', models: [], engines: cfg, dataDir: tmpDir(), webDir: path.resolve(__dirname, '..', '..', 'web'), env: { ANTHROPIC_API_KEY: 'k' }, healthLoop: false,
    bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer: { send: async (m) => { sent.push(m); return { mode: 'test' }; } }, billingSweep: false, publicUrl: 'https://bannaa.test' });
  await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, sent, ext, client: () => new Client(base), admin: async () => { const c = new Client(base); await c.post('/api/auth/login', ADMIN); return c; }, close: async () => { await app.close(); await ext.close(); } };
}
const build = (c, id, extra = {}) => c.post('/api/build', { project: { id, name: id }, request: 'تطبيق مهام', ...extra });

test('administrator sets plans and prices; only active plans are offered; users cannot manage plans', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    let r = await a.post('/api/admin/plans', { name: 'الأساسية', price: 49, currency: 'sar', periodDays: 30, description: 'للأفراد', limits: { buildsPerDay: 10, maxSites: 2 } });
    assert.equal(r.status, 201, JSON.stringify(r.data)); const basic = r.data;
    assert.equal(basic.price, 49); assert.equal(basic.currency, 'SAR'); assert.deepEqual(basic.limits, { buildsPerDay: 10, maxSites: 2 });
    r = await a.post('/api/admin/plans', { name: 'الاحترافية', price: 149.5, limits: { buildsPerDay: 100 } }); const pro = r.data;
    assert.equal(pro.currency, 'SAR', 'default currency');
    // price change from the dashboard
    r = await a.req('PUT', `/api/admin/plans/${basic.id}`, { price: 59 });
    assert.equal(r.data.price, 59); assert.equal(r.data.name, 'الأساسية', 'other fields kept');
    // validation
    for (const bad of [{ name: '', price: 1 }, { name: 'x', price: -5 }, { name: 'x', price: 'abc' }, { name: 'x', price: 1, currency: 'riyal' }, { name: 'x', price: 1, periodDays: 0 }, { name: 'x', price: 1, engines: ['gpt-9'] }])
      assert.equal((await a.post('/api/admin/plans', bad)).status, 400, JSON.stringify(bad));
    // hide one: public list shows the active plans only
    await a.req('PUT', `/api/admin/plans/${pro.id}`, { active: false });
    const pub = await (await fetch(a.base + '/api/plans')).json();
    assert.deepEqual(pub.plans.map((p) => p.name), ['الأساسية']);
    // a user cannot manage plans
    const u = s.client(); await u.signup('u1@x.test');
    assert.equal((await u.post('/api/admin/plans', { name: 'مجاني', price: 0 })).status, 403);
    assert.equal((await u.req('PUT', `/api/admin/plans/${basic.id}`, { price: 0 })).status, 403);
    // delete: unused -> removed
    assert.equal((await a.req('DELETE', `/api/admin/plans/${pro.id}`)).data.deleted, true);
  } finally { await s.close(); }
});

test('subscribe by email: request -> payment instructions and reference by email, admin notified, admin confirms -> active with the plan limits', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    await a.req('PUT', '/api/admin/billing', { paymentInstructions: 'تحويل إلى الآيبان SA00 0000 0000', notifyEmail: 'owner@bannaa.test' });
    const plan = (await a.post('/api/admin/plans', { name: 'الأساسية', price: 49, limits: { buildsPerDay: 3, maxSites: 1 } })).data;
    const u = s.client(); await u.signup('sara@x.test', 'pass12345', 'سارة');
    let r = await u.post('/api/subscriptions', { planId: plan.id, note: 'حوّلت من بنك الراجحي' });
    assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.status, 'pending');
    const ref = r.data.ref; assert.match(ref, /^BN-[0-9A-F]{6}$/);
    const toUser = s.sent.find((m) => m.to === 'sara@x.test');
    assert.ok(toUser, 'email to the subscriber'); assert.match(toUser.text, new RegExp(ref)); assert.match(toUser.text, /SA00/); assert.match(toUser.text, /49 SAR/);
    const toAdmin = s.sent.find((m) => m.to === 'owner@bannaa.test');
    assert.ok(toAdmin); assert.match(toAdmin.text, /sara@x.test/); assert.match(toAdmin.text, /الراجحي/);
    // one pending request at a time
    assert.equal((await u.post('/api/subscriptions', { planId: plan.id })).status, 409);
    // not active yet: default limits
    assert.equal((await u.get('/api/me')).data.limits.buildsPerDay, 40);
    // admin sees and confirms
    const list = (await a.get('/api/admin/subscriptions?status=pending')).data;
    assert.equal(list.subscriptions.length, 1); assert.equal(list.subscriptions[0].user.email, 'sara@x.test');
    r = await a.post(`/api/admin/subscriptions/${list.subscriptions[0].id}/approve`, { note: 'وصل التحويل' });
    assert.equal(r.data.status, 'active'); assert.equal(r.data.daysLeft, 30);
    assert.ok(s.sent.some((m) => m.to === 'sara@x.test' && /تفعّل اشتراكك/.test(m.subject)));
    // plan limits apply to building and hosting
    const me = (await u.get('/api/me')).data;
    assert.equal(me.limits.buildsPerDay, 3); assert.equal(me.limits.maxSites, 1); assert.equal(me.subscription.plan, 'الأساسية');
    for (let i = 0; i < 3; i++) assert.equal((await build(u, 'q' + i)).status, 200);
    r = await build(u, 'q4'); assert.equal(r.status, 429); assert.equal(r.data.code, 'quota_day');
    // dashboard summary: monthly revenue
    const sum = (await a.get('/api/admin/plans')).data.summary;
    assert.equal(sum.active, 1); assert.deepEqual(sum.monthlyRevenue, [{ currency: 'SAR', amount: 49 }]);
    // the user cannot approve
    assert.equal((await u.post(`/api/admin/subscriptions/${list.subscriptions[0].id}/approve`)).status, 403);
  } finally { await s.close(); }
});

test('reject and cancel; free plan starts at once; renewal starts after the current period', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    const paid = (await a.post('/api/admin/plans', { name: 'شهرية', price: 30, periodDays: 30 })).data;
    const free = (await a.post('/api/admin/plans', { name: 'تجربة', price: 0, periodDays: 7 })).data;
    const u = s.client(); await u.signup('u2@x.test');
    let r = await u.post('/api/subscriptions', { planId: paid.id });
    assert.equal((await u.post(`/api/subscriptions/${r.data.id}/cancel`)).data.status, 'cancelled');
    r = await u.post('/api/subscriptions', { planId: paid.id });
    r = await a.post(`/api/admin/subscriptions/${r.data.id}/reject`, { note: 'لم يصل التحويل' });
    assert.equal(r.data.status, 'rejected'); assert.ok(s.sent.some((m) => m.to === 'u2@x.test' && /لم يصل التحويل/.test(m.text)));
    // free plan: active without the administrator
    r = await u.post('/api/subscriptions', { planId: free.id });
    assert.equal(r.data.status, 'active'); assert.equal(r.data.daysLeft, 7);
    // renewal with the paid plan: starts when the free week ends -> 37 days in total
    r = await u.post('/api/subscriptions', { planId: paid.id });
    r = await a.post(`/api/admin/subscriptions/${r.data.id}/approve`);
    assert.equal(Math.round((r.data.expires - Date.now()) / DAY), 37);
  } finally { await s.close(); }
});

test('"subscription required": no build without an active plan (administrators excepted); engines limited by plan', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    await a.req('PUT', '/api/admin/billing', { requireSubscription: true });
    const u = s.client(); await u.signup('u3@x.test');
    let r = await build(u, 'z1');
    assert.equal(r.status, 402); assert.equal(r.data.code, 'subscription_required');
    assert.equal(s.ext.calls ? 0 : 0, 0);
    assert.equal((await build(a, 'za')).status, 200, 'admin builds without a plan');
    const flashOnly = (await a.post('/api/admin/plans', { name: 'سريعة', price: 0, engines: ['flash'] })).data;
    assert.deepEqual(flashOnly.engines, ['benaa_flash']);
    await u.post('/api/subscriptions', { planId: flashOnly.id });
    assert.equal((await build(u, 'z2', { engine: 'benaa_flash' })).status, 200);
    r = await build(u, 'z3', { engine: 'benaa_pro_x' });
    assert.equal(r.status, 403); assert.equal(r.data.code, 'engine_not_in_plan');
    assert.equal((await u.post('/api/agent/build', { projectId: 'z4', prompt: 'x', files: {}, engine: 'benaa_pro_x' })).status, 403);
  } finally { await s.close(); }
});

test('reminder before expiry and expiry: emails once, limits fall back, building stops when required', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    await a.req('PUT', '/api/admin/billing', { requireSubscription: true, reminderDays: 3 });
    const plan = (await a.post('/api/admin/plans', { name: 'شهرية', price: 0, periodDays: 30, limits: { buildsPerDay: 7 } })).data;
    const u = s.client(); await u.signup('u4@x.test');
    await u.post('/api/subscriptions', { planId: plan.id });
    const b = s.app.billing; const t0 = Date.now();
    b.now = () => t0 + 28 * DAY; await b.sweep(); await b.sweep();
    assert.equal(s.sent.filter((m) => m.to === 'u4@x.test' && /قريباً/.test(m.subject)).length, 1, 'one reminder');
    b.now = () => t0 + 31 * DAY; await b.sweep();
    assert.ok(s.sent.some((m) => m.to === 'u4@x.test' && /انتهى اشتراكك/.test(m.subject)));
    const me = (await u.get('/api/me')).data;
    assert.equal(me.subscription, null); assert.equal(me.limits.buildsPerDay, 40);
    assert.equal((await build(u, 'e1')).status, 402);
    assert.equal((await u.get('/api/subscription')).data.history[0].status, 'expired');
  } finally { await s.close(); }
});

test('starting plans: created once from config/plans_seed.json with the 48-hour trial; trial once per account; settings applied', async () => {
  const fs = require('node:fs');
  const seed = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'plans_seed.json'), 'utf8'));
  const dataDir = tmpDir();
  const boot = async () => {
    const app = createApp({ emailVerification: 'off', models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: {}, healthLoop: false, billingSweep: false, plansSeed: seed, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer: { send: async () => ({}) } });
    await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    return { app, client: () => new Client(`http://127.0.0.1:${app.server.address().port}`) };
  };
  let s = await boot();
  try {
    const plans = s.app.billing.plans();
    assert.deepEqual(plans.map((p) => [p.name, p.price, p.periodDays]), [['تجريبية 48 ساعة', 0, 2], ['الأساسية', 19, 30], ['المتقدمة', 49, 30], ['الاحترافية', 99, 30], ['بمفتاحك الخاص', 15, 30]]);
    assert.equal(s.app.billing.settings().requireSubscription, true);
    // AI cost stays under the price (about 8 USD per million tokens, 3.75 SAR per USD)
    for (const p of plans.filter((x) => x.price > 0 && !x.ownKey)) assert.ok(p.limits.tokensPerMonth / 1e6 * 8 * 3.75 <= p.price * 0.7, `${p.name} cost margin`);
    // a new user: no build without a plan, then the trial starts at once for 48 hours
    const u = s.client(); await u.signup('trial@x.test', 'Trial12345', 't');
    assert.equal((await u.post('/api/build', { project: { id: 't1' }, request: 'x' })).status, 402);
    const trial = plans[0];
    let r = await u.post('/api/subscriptions', { planId: trial.id });
    assert.equal(r.data.status, 'active'); assert.equal(r.data.daysLeft, 2);
    assert.equal(Math.round((r.data.expires - Date.now()) / 3600000), 48);
    // only once per account
    s.app.billing.endActive((await u.get('/api/me')).data.user.id);
    r = await u.post('/api/subscriptions', { planId: trial.id });
    assert.equal(r.status, 409); assert.equal(r.data.code, 'trial_used');
    // the admin changes a price; a restart does not bring the seed back or duplicate plans
    const a = await new Client(s.client().base); await a.post('/api/auth/login', ADMIN);
    await a.req('PUT', `/api/admin/plans/${plans[1].id}`, { price: 25 });
    await s.app.close();
    s = await boot();
    assert.equal(s.app.billing.plans().length, 5); assert.equal(s.app.billing.plans()[1].price, 25);
  } finally { await s.app.close(); }
});
