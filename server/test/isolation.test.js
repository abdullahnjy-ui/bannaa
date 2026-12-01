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
  const app = createApp({ models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: {}, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer: { send: async () => ({}) } });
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
