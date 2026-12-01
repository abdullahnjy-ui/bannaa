'use strict';
// Admin page: members with their plans, assigning/ending a plan, disabling accounts, email settings
// (key never returned, test send through a stand-in provider), forgot-password email with a home-page link.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createApp } = require('../src/app');
const { Client, ADMIN } = require('./client');
const { tmpDir, listen } = require('./helpers');

async function setup() {
  const got = [];
  const provider = await listen((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const body = JSON.parse(b || '{}'); got.push({ auth: req.headers.authorization, ...body });
    if (body.to === 'bounce@x.test') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"message":"You can only send testing emails to your own email address"}'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"m1"}'); }); });
  const app = createApp({ emailVerification: 'off', models: [], dataDir: tmpDir(), webDir: path.resolve(__dirname, '..', '..', 'web'), env: { RENDER_EXTERNAL_URL: 'https://bannaa.onrender.com' }, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' } });
  await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, got, provider, client: () => new Client(base), admin: async () => { const c = new Client(base); await c.post('/api/auth/login', ADMIN); return c; }, close: async () => { await app.close(); await provider.close(); } };
}

test('members: every account with its plan; admin assigns and ends plans, disables and re-enables accounts; users cannot', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    const plan = (await a.post('/api/admin/plans', { name: 'المتقدمة', price: 99, periodDays: 30, limits: { buildsPerDay: 25 } })).data;
    const u = s.client(); const me = await u.signup('member@x.test', 'Member12345', 'عضو');
    let m = (await a.get('/api/admin/members')).data;
    assert.equal(m.members.find((x) => x.email === 'member@x.test').plan, null);
    // assign for 90 days
    let r = await a.post(`/api/admin/users/${me.id}/plan`, { planId: plan.id, days: 90 });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.daysLeft, 90);
    m = (await a.get('/api/admin/members?q=member')).data;
    assert.equal(m.members.length, 1); assert.equal(m.members[0].plan.name, 'المتقدمة'); assert.equal(m.members[0].plan.daysLeft, 90);
    assert.equal((await u.get('/api/me')).data.limits.buildsPerDay, 25, 'plan limits apply at once');
    // end the plan
    assert.equal((await a.req('DELETE', `/api/admin/users/${me.id}/plan`)).status, 200);
    assert.equal((await u.get('/api/me')).data.subscription, null);
    assert.equal((await a.req('DELETE', `/api/admin/users/${me.id}/plan`)).status, 404, 'nothing left to end');
    // disable / enable the account
    assert.equal((await a.req('PUT', `/api/admin/users/${me.id}`, { status: 'disabled' })).data.status, 'disabled');
    assert.equal((await s.client().post('/api/auth/login', { email: 'member@x.test', password: 'Member12345' })).status, 403);
    await a.req('PUT', `/api/admin/users/${me.id}`, { status: 'active' });
    assert.equal((await s.client().post('/api/auth/login', { email: 'member@x.test', password: 'Member12345' })).status, 200);
    // regular users get nothing from the admin API
    const v = s.client(); const vu = await v.signup('viewer@x.test', 'Viewer12345', 'v');
    for (const [mth, p, b] of [['GET', '/api/admin/members'], ['POST', `/api/admin/users/${vu.id}/plan`, { planId: plan.id }], ['GET', '/api/admin/mail'], ['PUT', '/api/admin/mail', { url: 'https://evil.test' }], ['POST', '/api/admin/mail/test', { to: 'a@b.c' }]])
      assert.equal((await v.req(mth, p, b)).status, 403, `${mth} ${p}`);
  } finally { await s.close(); }
});

test('email settings: saved in the platform, key never returned, test send through the provider, provider errors shown, password reset email links to the home page', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    let r = await a.get('/api/admin/mail');
    assert.equal(r.data.sending, false); assert.equal(r.data.source, 'none');
    assert.equal((await a.req('PUT', '/api/admin/mail', { url: 'http://insecure.test' })).status, 400, 'https only');
    // the stand-in provider is local http: save it straight in the settings store the way the API would
    s.app.auth.setSetting('mail', { url: s.provider.url, auth: 'Bearer re_secret_key_1234', from: 'Bannaa <onboarding@resend.dev>' });
    r = await a.get('/api/admin/mail');
    assert.equal(r.data.sending, true); assert.equal(r.data.keyHint, '…1234'); assert.ok(!JSON.stringify(r.data).includes('re_secret_key'), 'key not sent back');
    // the API keeps the key when the field is left empty, and adds "Bearer "
    r = await a.req('PUT', '/api/admin/mail', { from: 'Bannaa <noreply@bannaa.test>' });
    assert.equal(r.data.keyHint, '…1234'); assert.equal(r.data.from, 'Bannaa <noreply@bannaa.test>');
    await a.req('PUT', '/api/admin/mail', { key: 're_new_key_9876' });
    assert.equal(s.app.auth.getSetting('mail').auth, 'Bearer re_new_key_9876');
    // test send
    r = await a.post('/api/admin/mail/test', { to: 'owner@x.test' });
    assert.equal(r.data.ok, true); const sent = s.got.pop();
    assert.equal(sent.to, 'owner@x.test'); assert.equal(sent.from, 'Bannaa <noreply@bannaa.test>'); assert.equal(sent.auth, 'Bearer re_new_key_9876');
    r = await a.post('/api/admin/mail/test', { to: 'bounce@x.test' });
    assert.equal(r.status, 502); assert.match(r.data.error, /own email address/, 'provider explanation shown');
    // forgot password: real email with a link to the home page on the public address
    const u = s.client(); await u.signup('forgot@x.test', 'Forgot12345', 'f');
    await s.client().post('/api/auth/forgot', { email: 'forgot@x.test' });
    const mail = s.got.pop();
    assert.equal(mail.to, 'forgot@x.test');
    const link = mail.text.match(/https:\/\/bannaa\.onrender\.com\/\?reset=([\w-]+)/);
    assert.ok(link, mail.text);
    assert.equal((await s.client().post('/api/auth/reset', { token: link[1], password: 'NewPass12345' })).status, 200);
    assert.equal((await s.client().post('/api/auth/login', { email: 'forgot@x.test', password: 'NewPass12345' })).status, 200);
    // clear the key
    r = await a.req('PUT', '/api/admin/mail', { clearKey: true });
    assert.equal(r.data.saved.hasKey, false);
  } finally { await s.close(); }
});
