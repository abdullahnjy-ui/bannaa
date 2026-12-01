'use strict';
// Strict multi-tenancy, one test per rule of the specification:
// 1. data isolation (unique user_id, user_id on every user-owned table, server-side scoping)
// 2. IDOR protection (someone else's id -> 403 Forbidden)
// 3. admin protection (role admin|subscriber only, subscriber by default, not settable from the UI, route guards)
// 4. database rules (constraints/triggers that hold even if application code were wrong)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../src/app');
const { Client, ADMIN } = require('./client');
const { tmpDir } = require('./helpers');

async function setup(dataDir = tmpDir()) {
  const app = createApp({ emailVerification: 'off', signupsPerHour: 100, models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: {}, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer: { send: async () => ({}) } });
  await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, dataDir, client: () => new Client(base), admin: async () => { const c = new Client(base); await c.post('/api/auth/login', ADMIN); return c; }, close: () => app.close() };
}
const raw = (base, p, cookie) => fetch(base + p, { redirect: 'manual', headers: cookie ? { cookie } : {} });

test('rule 1: unique user_id per account; every user-owned table carries user_id', async () => {
  const s = await setup();
  try {
    const ids = [];
    for (let i = 0; i < 5; i++) { const c = s.client(); ids.push((await c.signup(`u${i}@x.test`, 'Pass12345', 'u')).id); }
    assert.equal(new Set(ids).size, 5); for (const id of ids) assert.match(id, /^u[0-9a-f]{16}$/);
    const db = s.app.auth.db;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
    const userOwned = ['sessions', 'resets', 'build_events', 'usage', 'subscriptions', 'invoices', 'user_keys', 'sites', 'domains', 'backups', 'publish_log', 'core_runs', 'memory_items'];
    for (const t of userOwned) {
      assert.ok(tables.includes(t), `table ${t} exists`);
      assert.ok(db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'user_id'), `${t} has user_id`);
    }
    // no table still uses the old owner column name
    for (const t of tables.filter((x) => !x.startsWith('memory_fts') && x !== 'sqlite_sequence'))
      assert.ok(!db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'owner_id'), `${t} has no owner_id`);
  } finally { await s.close(); }
});

test('rule 2: IDOR — another subscriber\'s subscription, invoice, job or app id -> 403; own -> 200; unknown -> 404', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    const plan = (await a.post('/api/admin/plans', { name: 'الأساسية', price: 19 })).data;
    const A = s.client(); const ua = await A.signup('a@x.test', 'PassA12345', 'A');
    const B = s.client(); await B.signup('b@x.test', 'PassB12345', 'B');
    const subA = (await A.post('/api/subscriptions', { planId: plan.id })).data;
    await a.post(`/api/admin/subscriptions/${subA.id}/approve`);
    const invA = (await A.get('/api/invoices')).data;
    assert.equal(invA.length, 1); assert.match(invA[0].number, /^INV-\d{4}-0001$/); assert.equal(invA[0].amount, 19);
    // the owner
    assert.equal((await A.get(`/api/subscriptions/${subA.id}`)).status, 200);
    assert.equal((await A.get(`/api/invoices/${invA[0].id}`)).status, 200);
    // another subscriber changing the id in the link
    for (const p of [`/api/subscriptions/${subA.id}`, `/api/invoices/${invA[0].id}`]) {
      const r = await B.get(p); assert.equal(r.status, 403, p); assert.equal(r.data.code, 'forbidden');
    }
    assert.equal((await B.post(`/api/subscriptions/${subA.id}/cancel`)).status, 403);
    // their own lists never contain A's rows
    assert.equal((await B.get('/api/invoices')).data.length, 0);
    assert.equal((await B.get('/api/subscription')).data.history.length, 0);
    // unknown ids
    assert.equal((await B.get('/api/subscriptions/sb000000000000')).status, 404);
    assert.equal((await B.get('/api/invoices/iv000000000000')).status, 404);
    // the administrator can see A's invoice
    assert.equal((await a.get(`/api/invoices/${invA[0].id}`)).status, 200);
    // every refused attempt is in the security log
    const log = s.app.auth.security(100, 'forbidden_access');
    assert.ok(log.length >= 3 && log.every((e) => e.userId !== ua.id));
  } finally { await s.close(); }
});

test('rule 3: role is admin or subscriber, subscriber by default and not settable from the UI; admin pages and APIs guarded', async () => {
  const s = await setup();
  try {
    const c = s.client();
    let r = await c.post('/api/auth/register', { email: 'sneaky@x.test', name: 'S', password: 'Sneak12345', role: 'admin' });
    assert.equal(r.status, 201); assert.equal(r.data.user.role, 'subscriber', 'role from the form is ignored');
    await c.put('/api/me', { name: 'S2', role: 'admin' });
    assert.equal((await c.get('/api/me')).data.user.role, 'subscriber', 'profile cannot change the role');
    // pages: a subscriber is sent away at once, a visitor to sign-in
    for (const p of ['/control', '/control.html', '/admin', '/admin/users', '/admin/anything/deep']) {
      const sub = await raw(s.base, p, c.cookie); assert.equal(sub.status, 302, p); assert.equal(sub.headers.get('location'), '/#dashboard', p);
      const anon = await raw(s.base, p); assert.equal(anon.status, 302); assert.equal(anon.headers.get('location'), '/');
    }
    // every admin API refuses a subscriber
    for (const [m, p] of [['GET', '/api/admin/overview'], ['GET', '/api/admin/members'], ['GET', '/api/admin/users'], ['PUT', '/api/admin/users/u0000000000000000'], ['POST', '/api/admin/plans'], ['GET', '/api/admin/invoices'], ['GET', '/api/admin/mail'], ['PUT', '/api/admin/platform']]) {
      const x = await c.req(m, p, m === 'GET' ? undefined : {}); assert.equal(x.status, 403, `${m} ${p}`);
    }
    assert.ok(s.app.auth.security(100, 'admin_denied').length >= 10);
    // the administrator gets in; demoting goes to 'subscriber'
    const a = await s.admin();
    assert.equal((await raw(s.base, '/control', a.cookie)).status, 200);
    assert.equal((await raw(s.base, '/admin', a.cookie)).headers.get('location'), '/#admin');
    const me = (await c.get('/api/me')).data.user;
    assert.equal((await a.put(`/api/admin/users/${me.id}`, { role: 'admin' })).data.role, 'admin');
    assert.equal((await a.put(`/api/admin/users/${me.id}`, { role: 'subscriber' })).data.role, 'subscriber');
  } finally { await s.close(); }
});

test('rule 4: the database itself refuses any other role; old databases are migrated (owner_id -> user_id, user -> subscriber) without losing rows', async () => {
  // an "old" database as the platform created it before these rules
  const dataDir = tmpDir();
  const old = new DatabaseSync(path.join(dataDir, 'bannaa.db'));
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', can_build INTEGER NOT NULL DEFAULT 1, can_use_external INTEGER NOT NULL DEFAULT 1, limits TEXT, lang TEXT NOT NULL DEFAULT 'ar', created INTEGER NOT NULL, updated INTEGER NOT NULL, last_login INTEGER);
    INSERT INTO users(id,email,name,pass,role,created,updated) VALUES('u1111111111111111','old@x.test','Old','x','user',1,1);
    CREATE TABLE sites(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, rev INTEGER NOT NULL DEFAULT 0, project_version INTEGER, status TEXT NOT NULL DEFAULT 'running', suspended_reason TEXT, bytes INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE UNIQUE INDEX sites_project ON sites(owner_id, project_id);
    INSERT INTO sites(id,owner_id,project_id,slug,created,updated) VALUES('s1111111111111111','u1111111111111111','p1','old-app',1,1);`);
  old.close();
  const s = await setup(dataDir);
  try {
    const db = s.app.auth.db;
    assert.equal(db.prepare("SELECT role FROM users WHERE id='u1111111111111111'").get().role, 'subscriber');
    assert.equal(db.prepare("SELECT user_id FROM sites WHERE id='s1111111111111111'").get().user_id, 'u1111111111111111', 'row kept, column renamed');
    // database rules: no other role can be written, whatever the code does
    assert.throws(() => db.prepare("UPDATE users SET role='superuser' WHERE id='u1111111111111111'").run(), /admin or subscriber/);
    assert.throws(() => db.prepare("INSERT INTO users(id,email,name,pass,role,created,updated) VALUES('u2','z@x.test','Z','x','root',1,1)").run(), /admin or subscriber|CHECK/);
  } finally { await s.close(); }
});

test('projects: each subscriber sees only their own; another subscriber\'s project id -> 403; same id in two accounts stays separate', async () => {
  const s = await setup();
  try {
    const A = s.client(); await A.signup('pa@x.test', 'PassA12345', 'A');
    const B = s.client(); await B.signup('pb@x.test', 'PassB12345', 'B');
    const pa = (await A.post('/api/projects/import', { id: 'secret-shop', name: 'متجر A السري', html: '<h1>A-PRIVATE</h1>' })).data;
    assert.equal(pa.id, 'secret-shop');
    assert.equal((await A.get('/api/projects/secret-shop')).status, 200);
    assert.equal((await B.get('/api/projects')).data.length, 0, 'B lists nothing of A');
    for (const [m, p, b] of [['GET', '/api/projects/secret-shop'], ['PUT', '/api/projects/secret-shop', { name: 'x' }], ['GET', '/api/projects/secret-shop/versions/1'], ['POST', '/api/projects/secret-shop/versions', { html: '<p>x</p>' }], ['POST', '/api/projects/secret-shop/archive', {}]]) {
      const r = await B.req(m, p, b); assert.equal(r.status, 403, `${m} ${p}`);
    }
    assert.equal((await B.get('/api/projects/nothing-here')).status, 404);
    // B may create a project with the same id: it is B's own, A's stays untouched
    await B.post('/api/projects/import', { id: 'secret-shop', name: 'B', html: '<h1>B</h1>' });
    assert.equal((await B.get('/api/projects/secret-shop/versions/1')).data, '<h1>B</h1>');
    assert.equal((await A.get('/api/projects/secret-shop/versions/1')).data, '<h1>A-PRIVATE</h1>');
    assert.equal((await A.get('/api/projects/secret-shop')).data.name, 'متجر A السري');
  } finally { await s.close(); }
});

test('build memory: a subscriber\'s templates are never offered to another subscriber and cannot be shared', async () => {
  const s = await setup();
  try {
    const mem = s.app.memory;
    const id = mem.add({ kind: 'template', ownerId: 'uaaaaaaaaaaaaaaaa', title: 'clinic booking', tags: 'clinic', content: '<p>A-ONLY</p>' });
    mem.add({ kind: 'template', ownerId: null, title: 'clinic platform starter', tags: 'clinic', content: '<p>PLATFORM</p>', shared: true });
    const forB = mem.search('clinic', { ownerId: 'ubbbbbbbbbbbbbbbb', kinds: ['template'] }).map((x) => x.content);
    assert.deepEqual(forB, ['<p>PLATFORM</p>']);
    assert.ok(mem.search('clinic', { ownerId: 'uaaaaaaaaaaaaaaaa', kinds: ['template'] }).some((x) => x.content === '<p>A-ONLY</p>'));
    assert.equal(mem.setShared(id, true), false, 'subscriber item cannot be shared');
    const a = await s.admin(); const r = await a.post(`/api/admin/intel/memory/${id}/share`);
    assert.equal(r.status, 409);
    assert.ok(!mem.search('clinic', { ownerId: 'ubbbbbbbbbbbbbbbb' }).some((x) => x.content === '<p>A-ONLY</p>'));
  } finally { await s.close(); }
});

test('admin deletes a subscriber: account, sign-in, projects, subscriptions gone; invoices kept; admins and self protected; subscribers cannot delete', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    const plan = (await a.post('/api/admin/plans', { name: 'الأساسية', price: 19 })).data;
    const X = s.client(); const ux = await X.signup('gone@x.test', 'Gone12345678', 'X');
    const Y = s.client(); const uy = await Y.signup('stay@x.test', 'Stay12345678', 'Y');
    await X.post('/api/projects/import', { id: 'xp', name: 'X project', html: '<p>x</p>' });
    await Y.post('/api/projects/import', { id: 'yp', name: 'Y project', html: '<p>y</p>' });
    const sub = (await X.post('/api/subscriptions', { planId: plan.id })).data; await a.post(`/api/admin/subscriptions/${sub.id}/approve`);
    // a subscriber cannot delete anyone
    assert.equal((await Y.req('DELETE', `/api/admin/users/${ux.id}`)).status, 403);
    // the administrator deletes X
    const r = await a.req('DELETE', `/api/admin/users/${ux.id}`);
    assert.equal(r.status, 200); assert.equal(r.data.deleted.projects, 1);
    assert.equal((await X.get('/api/me')).status, 401, 'signed out everywhere');
    assert.equal((await X.post('/api/auth/login', { email: 'gone@x.test', password: 'Gone12345678' })).status, 401);
    const db = s.app.auth.db;
    for (const t of ['users', 'subscriptions', 'sessions']) assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${t === 'users' ? 'id' : 'user_id'}=?`).get(ux.id).n, 0, t);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices WHERE user_id=?').get(ux.id).n, 1, 'invoice kept as a financial record');
    assert.equal(s.app.store.listProjects(ux.id, { includeArchived: true }).length, 0);
    assert.ok(!(await a.get('/api/admin/members')).data.members.some((m) => m.id === ux.id));
    // Y untouched
    assert.equal((await Y.get('/api/projects')).data.length, 1);
    // protections
    const me = (await a.get('/api/me')).data.user;
    assert.equal((await a.req('DELETE', `/api/admin/users/${me.id}`)).status, 409);
    await a.put(`/api/admin/users/${uy.id}`, { role: 'admin' });
    assert.equal((await a.req('DELETE', `/api/admin/users/${uy.id}`)).data.code, 'is_admin');
    assert.equal(s.app.auth.security(50, 'user_deleted').length, 1);
  } finally { await s.close(); }
});

test('admin sends a password-reset link to the subscriber\'s own email; without mail settings nothing is pretended', async () => {
  const sent = [];
  const mk = async (mailer) => { const dataDir = tmpDir(); const app = createApp({ emailVerification: 'off', models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: {}, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer });
    await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r)); return { app, base: `http://127.0.0.1:${app.server.address().port}` }; };
  const s1 = await mk({ mode: 'webhook', send: async (m) => { sent.push(m); return {}; } });
  try {
    const U = new Client(s1.base); const u = await U.signup('reset-me@x.test', 'Old12345678', 'R');
    const a = new Client(s1.base); await a.post('/api/auth/login', ADMIN);
    const r = await a.post(`/api/admin/users/${u.id}/reset-link`, { send: true });
    assert.equal(r.status, 200); assert.deepEqual(r.data.delivery, { sent: true, to: 'reset-me@x.test' });
    assert.equal(sent.length, 1); assert.equal(sent[0].to, 'reset-me@x.test'); assert.ok(sent[0].text.includes(r.data.link));
    // the emailed link really works
    const token = new URL(r.data.link).searchParams.get('reset');
    assert.equal((await U.post('/api/auth/reset', { token, password: 'New12345678' })).status, 200);
    assert.equal((await U.get('/api/me')).status, 401, 'old sessions signed out after the reset');
    const U2 = new Client(s1.base);
    assert.equal((await U2.post('/api/auth/login', { email: 'reset-me@x.test', password: 'New12345678' })).status, 200);
    // a subscriber cannot send it
    assert.equal((await U2.post(`/api/admin/users/${u.id}/reset-link`, { send: true })).status, 403);
  } finally { await s1.app.close(); }
  const s2 = await mk({ send: async () => { throw new Error('must not be called'); } }); // outbox only
  try {
    const U = new Client(s2.base); const u = await U.signup('nomail@x.test', 'Old12345678', 'N');
    const a = new Client(s2.base); await a.post('/api/auth/login', ADMIN);
    const r = await a.post(`/api/admin/users/${u.id}/reset-link`, { send: true });
    assert.equal(r.data.delivery.sent, false); assert.equal(r.data.delivery.reason, 'mail_not_configured'); assert.match(r.data.link, /\?reset=/);
  } finally { await s2.app.close(); }
});

test('activation email: no sign-in until the link from the inbox is opened; fake addresses get nothing; the link activates and signs in; admin can activate or resend', async () => {
  const sent = [];
  const mk = async (mailer) => { const dataDir = tmpDir(); const app = createApp({ models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: {}, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer });
    await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r)); return { app, base: `http://127.0.0.1:${app.server.address().port}` }; };
  const linkOf = (m) => new URL(m.text.match(/https?:\/\/\S+\?verify=[\w-]+/)[0]).searchParams.get('verify');
  const s = await mk({ mode: 'webhook', send: async (m) => { sent.push(m); return {}; } });
  try {
    const U = new Client(s.base);
    const r = await U.post('/api/auth/register', { email: 'new@x.test', name: 'N', password: 'New12345678' });
    assert.equal(r.status, 201); assert.equal(r.data.pendingActivation, true); assert.equal(r.data.user, undefined, 'no account data');
    assert.deepEqual(r.data.activation, { sent: true, to: 'new@x.test' });
    assert.equal(U.cookie, '', 'no session cookie before activation');
    assert.equal((await U.get('/api/me')).status, 401);
    assert.equal(sent.length, 1); assert.equal(sent[0].to, 'new@x.test'); assert.match(sent[0].subject, /فعّل/);
    assert.match(sent[0].html, /dir="rtl"/); assert.match(sent[0].html, /تفعيل حسابي/); assert.ok(sent[0].html.includes(sent[0].text.match(/https?:\/\/\S+\?verify=[\w-]+/)[0]), 'button carries the same link');
    // sign-in refused until activated
    let x = await U.post('/api/auth/login', { email: 'new@x.test', password: 'New12345678' });
    assert.equal(x.status, 403); assert.equal(x.data.code, 'email_not_verified'); assert.equal((await U.get('/api/me')).status, 401);
    // resend by address (same answer for unknown addresses)
    assert.equal((await new Client(s.base).post('/api/auth/verify/resend', { email: 'new@x.test' })).status, 200); assert.equal(sent.length, 2);
    assert.deepEqual((await new Client(s.base).post('/api/auth/verify/resend', { email: 'nobody@x.test' })).data, { ok: true }); assert.equal(sent.length, 2);
    assert.equal((await U.post('/api/auth/verify', { token: linkOf(sent[0]) })).status, 400, 'older link replaced');
    // the link from the inbox activates and signs in
    const B = new Client(s.base); x = await B.post('/api/auth/verify', { token: linkOf(sent[1]) });
    assert.equal(x.status, 200); assert.equal(x.data.signedIn, true); assert.equal((await B.get('/api/me')).data.user.email, 'new@x.test');
    assert.equal((await new Client(s.base).post('/api/auth/verify', { token: linkOf(sent[1]) })).status, 400, 'single use');
    assert.equal((await U.post('/api/auth/login', { email: 'new@x.test', password: 'New12345678' })).status, 200, 'normal sign-in after activation');
    // admin: resend and manual activation
    const a = new Client(s.base); await a.post('/api/auth/login', ADMIN);
    await new Client(s.base).post('/api/auth/register', { email: 'v@x.test', name: 'V', password: 'Vvv12345678' });
    const v = (await a.get('/api/admin/members')).data.members.find((m) => m.email === 'v@x.test');
    assert.equal(v.emailVerified, false);
    assert.equal((await a.post(`/api/admin/users/${v.id}/activation`)).data.activation.sent, true);
    assert.equal((await a.post(`/api/admin/users/${v.id}/verify`)).data.emailVerified, true);
    assert.equal((await new Client(s.base).post('/api/auth/login', { email: 'v@x.test', password: 'Vvv12345678' })).status, 200);
    // the setting can be turned off by the administrator
    await a.put('/api/admin/platform', { emailVerification: 'off' });
    const W = new Client(s.base); assert.ok((await W.post('/api/auth/register', { email: 'w@x.test', name: 'W', password: 'Www12345678' })).data.user);
  } finally { await s.app.close(); }
  const s2 = await mk({ send: async () => { throw new Error('must not be called'); } });
  try {
    const r = await new Client(s2.base).post('/api/auth/register', { email: 'q@x.test', name: 'Q', password: 'Qqq12345678' });
    assert.deepEqual(r.data.activation, { sent: false, reason: 'mail_not_configured' }); assert.equal(r.data.pendingActivation, true);
  } finally { await s2.app.close(); }
});

test('anti-abuse: temporary email refused at sign-up (with subdomains and admin extras); free trial once per device and a few times per network', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    // disposable addresses
    for (const e of ['x@mailinator.com', 'y@YOPMAIL.com', 'z@sub.guerrillamail.com', 'w@mohmal.com']) {
      const r = await s.client().post('/api/auth/register', { email: e, name: 'T', password: 'Temp12345678' });
      assert.equal(r.status, 400, e); assert.equal(r.data.code, 'disposable_email');
    }
    assert.equal((await s.client().post('/api/auth/register', { email: 'real@gmail.com', name: 'R', password: 'Real12345678' })).status, 201);
    await a.put('/api/admin/platform', { antiAbuse: { extraDomains: 'spammy.example, @junk.test' } });
    assert.deepEqual((await a.get('/api/admin/platform')).data.antiAbuse.extraDomains, ['spammy.example', 'junk.test']);
    assert.equal((await s.client().post('/api/auth/register', { email: 'q@junk.test', name: 'Q', password: 'Junk12345678' })).data.code, 'disposable_email');
    // trial: a device cookie is given on the first page load
    const trial = (await a.post('/api/admin/plans', { name: 'تجريبية', price: 0, periodDays: 2 })).data;
    const page = await fetch(s.base + '/'); const dev = (page.headers.get('set-cookie') || '').match(/bannaa_dev=([\w-]+)/)[1];
    const onDevice = async (email) => { const c = s.client(); await c.signup(email, 'Pass12345678', 'U'); c.cookie += '; bannaa_dev=' + dev; return c; };
    const A = await onDevice('a1@gmail.com');
    assert.equal((await A.post('/api/subscriptions', { planId: trial.id })).status, 201);
    const B = await onDevice('a2@gmail.com');
    const rb = await B.post('/api/subscriptions', { planId: trial.id }); assert.equal(rb.status, 409); assert.equal(rb.data.code, 'trial_device_used');
    // network: 3 accounts per network per 30 days (A already counted on 127.0.0.1)
    for (const e of ['n1@gmail.com', 'n2@gmail.com']) { const c = s.client(); await c.signup(e, 'Pass12345678', 'N'); assert.equal((await c.post('/api/subscriptions', { planId: trial.id })).status, 201, e); }
    const N = s.client(); await N.signup('n3@gmail.com', 'Pass12345678', 'N');
    assert.equal((await N.post('/api/subscriptions', { planId: trial.id })).data.code, 'trial_network_used');
    // the administrator can still give anyone the trial, and can relax the rules
    const nId = (await N.get('/api/me')).data.user.id;
    assert.equal((await a.post(`/api/admin/users/${nId}/plan`, { planId: trial.id })).status, 200);
    await a.put('/api/admin/platform', { antiAbuse: { trialOncePerDevice: false, trialsPerNetwork: 0 } });
    assert.equal((await B.post('/api/subscriptions', { planId: trial.id })).status, 201);
    // only hashes are stored
    const row = s.app.auth.db.prepare('SELECT * FROM trial_claims LIMIT 1').get();
    assert.match(row.net_hash, /^[0-9a-f]{40}$/); assert.ok(!String(row.net_hash).includes('127.0.0.1'));
    assert.ok(s.app.auth.security(50, 'trial_refused').length >= 2);
  } finally { await s.close(); }
});
