'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, Client, ADMIN } = require('./client');
const { APP, tmpDir } = require('./helpers');

const open = [];
test.after(async () => { for (const s of open) await s.close().catch(() => {}); });
const start = async (o) => { const s = await startServer(o); open.push(s); return s; };

// ---------------------------------------------------------------- accounts
test('register, session cookie, /api/me, logout', async () => {
  const s = await start();
  const c = s.client();
  const r = await c.post('/api/auth/register', { email: 'Sara@Example.test', name: 'Sara', password: 'pass12345' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.email, 'sara@example.test');
  assert.equal(r.data.user.role, 'subscriber');
  assert.equal(r.data.user.pass, undefined, 'password hash never leaves the server');
  assert.match(r.setCookie, /HttpOnly/);
  assert.match(r.setCookie, /SameSite=Lax/);
  const me = await c.get('/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.user.name, 'Sara');
  assert.equal(me.data.limits.buildsPerDay, 40);
  assert.equal((await c.post('/api/auth/logout')).status, 200);
  assert.equal((await c.get('/api/me')).status, 401);
});

test('registration validation: duplicate email, weak password, bad email, honeypot', async () => {
  const s = await start();
  await s.client().signup('dup@x.test');
  assert.equal((await s.client().post('/api/auth/register', { email: 'DUP@x.test', name: 'D', password: 'pass12345' })).status, 409);
  assert.equal((await s.client().post('/api/auth/register', { email: 'w@x.test', name: 'W', password: 'short1' })).data.code, 'weak_password');
  assert.equal((await s.client().post('/api/auth/register', { email: 'w@x.test', name: 'W', password: 'onlyletters' })).data.code, 'weak_password');
  assert.equal((await s.client().post('/api/auth/register', { email: 'not-an-email', name: 'W', password: 'pass12345' })).data.code, 'bad_email');
  const bot = s.client();
  const r = await bot.post('/api/auth/register', { email: 'bot@x.test', name: 'B', password: 'pass12345', website: 'http://spam' });
  assert.equal(r.status, 200);
  assert.equal((await bot.get('/api/me')).status, 401, 'honeypot sign-up creates no account');
  assert.ok(s.app.auth.security(50, 'bot_blocked').length >= 1);
});

test('login: wrong password, then lockout after 5 failures, logged in the security log', async () => {
  const s = await start();
  await s.client().signup('lock@x.test', 'right1234');
  const c = s.client();
  assert.equal((await c.post('/api/auth/login', { email: 'lock@x.test', password: 'wrong1234' })).status, 401);
  for (let i = 0; i < 4; i++) await c.post('/api/auth/login', { email: 'lock@x.test', password: 'wrong1234' });
  const locked = await c.post('/api/auth/login', { email: 'lock@x.test', password: 'right1234' });
  assert.equal(locked.status, 429, 'even the right password is refused while locked');
  assert.ok(+locked.headers.get('retry-after') > 0);
  assert.equal(s.app.auth.security(50, 'login_failed').length, 5);
  assert.ok(s.app.auth.security(50, 'login_locked').length >= 1);
  // unknown email gets the same answer as a wrong password
  const u = await s.client().post('/api/auth/login', { email: 'nobody@x.test', password: 'whatever1' });
  assert.equal(u.status, 401);
  assert.equal(u.data.code, 'bad_credentials');
});

test('password reset: same answer for unknown email, link works once, old sessions are signed out', async () => {
  const s = await start();
  const c = s.client(); await c.signup('reset@x.test', 'old12345');
  const other = s.client(); await other.post('/api/auth/login', { email: 'reset@x.test', password: 'old12345' });
  const unknown = await s.client().post('/api/auth/forgot', { email: 'ghost@x.test' });
  const known = await s.client().post('/api/auth/forgot', { email: 'reset@x.test' });
  assert.deepEqual(unknown.data, known.data, 'no account enumeration');
  const files = fs.readdirSync(path.join(s.dataDir, 'outbox'));
  assert.equal(files.length, 1, 'exactly one email, only for the real account');
  const mail = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'outbox', files[0]), 'utf8'));
  const token = mail.text.match(/reset=([\w-]+)/)[1];
  assert.equal((await s.client().post('/api/auth/reset', { token, password: 'new12345' })).status, 200);
  assert.equal((await s.client().post('/api/auth/reset', { token, password: 'again1234' })).data.code, 'bad_token', 'link is single-use');
  assert.equal((await other.get('/api/me')).status, 401, 'existing sessions were revoked');
  assert.equal((await s.client().post('/api/auth/login', { email: 'reset@x.test', password: 'old12345' })).status, 401);
  assert.equal((await s.client().post('/api/auth/login', { email: 'reset@x.test', password: 'new12345' })).status, 200);
});

test('profile: update name and language, change password', async () => {
  const s = await start();
  const c = s.client(); await c.signup('prof@x.test', 'first1234');
  const r = await c.put('/api/me', { name: 'New Name', lang: 'en' });
  assert.equal(r.data.user.name, 'New Name');
  assert.equal(r.data.user.lang, 'en');
  assert.equal((await c.post('/api/me/password', { current: 'wrong0000', next: 'second1234' })).status, 403);
  assert.equal((await c.post('/api/me/password', { current: 'first1234', next: 'second1234' })).status, 200);
  assert.equal((await c.get('/api/me')).status, 200, 'current session survives its own password change');
  assert.equal((await s.client().post('/api/auth/login', { email: 'prof@x.test', password: 'second1234' })).status, 200);
});

// ---------------------------------------------------------------- permissions
test('roles: users are refused from the admin API; admins and the admin token are allowed', async () => {
  const s = await start();
  const u = s.client(); await u.signup('plain@x.test');
  assert.equal((await u.get('/api/admin/users')).status, 403);
  assert.equal((await u.put('/api/admin/platform', { registration: 'closed' })).status, 403);
  assert.equal((await s.client().get('/api/admin/users')).status, 401);
  assert.ok(s.app.auth.security(50, 'admin_denied').length >= 2);
  const a = await s.admin();
  const list = await a.get('/api/admin/users');
  assert.equal(list.status, 200);
  assert.ok(list.data.some((x) => x.email === ADMIN.email && x.role === 'admin'));
  assert.equal((await fetch(`${s.base}/api/admin/users`, { headers: { authorization: 'Bearer secret' } })).status, 200);
});

test('admin: disable an account (signs it out, blocks login), promote, protect the last admin', async () => {
  const s = await start();
  const u = s.client(); const me = await u.signup('target@x.test');
  const a = await s.admin();
  assert.equal((await a.put(`/api/admin/users/${me.id}`, { status: 'disabled' })).data.status, 'disabled');
  assert.equal((await u.get('/api/me')).status, 401, 'live session ended');
  assert.equal((await s.client().post('/api/auth/login', { email: 'target@x.test', password: 'pass12345' })).status, 403);
  await a.put(`/api/admin/users/${me.id}`, { status: 'active', role: 'admin' });
  const u2 = s.client(); await u2.post('/api/auth/login', { email: 'target@x.test', password: 'pass12345' });
  assert.equal((await u2.get('/api/admin/users')).status, 200, 'promoted user can use the admin API');
  // the original admin cannot demote themself; demoting the other admin is fine
  const adminId = (await a.get('/api/me')).data.user.id;
  assert.equal((await a.put(`/api/admin/users/${adminId}`, { role: 'user' })).status, 409);
  assert.equal((await a.put(`/api/admin/users/${me.id}`, { role: 'user' })).status, 200);
  assert.equal((await u2.get('/api/admin/users')).status, 403);
  const log = s.app.auth.security(50, 'user_updated');
  assert.ok(log.length >= 3 && JSON.parse(log[0].detail).by === adminId, 'every change is logged with who made it');
});

test('permissions: canBuild=false refuses builds; canUseExternal=false keeps the user on internal models', async () => {
  const s = await start();
  const u = s.client(); const me = await u.signup('perm@x.test');
  const a = await s.admin();
  await a.put(`/api/admin/users/${me.id}`, { canBuild: false });
  const r = await u.post('/api/build', { project: { id: 'p1' }, request: 'x' });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'no_permission');
  await a.put(`/api/admin/users/${me.id}`, { canBuild: true, canUseExternal: false });
  const b = await u.post('/api/build', { project: { id: 'p1' }, request: 'x' });
  assert.equal(b.data.find((e) => e.type === 'done').model.id, 'qwen', 'external was healthy but not allowed for this account');
  assert.equal(s.extMode.calls.length, 0);
});

// ---------------------------------------------------------------- isolation
test('project isolation: users cannot see, read, resume or cancel each other\'s work', async () => {
  const s = await start();
  const A = s.client(); await A.signup('alice@x.test');
  const B = s.client(); await B.signup('bob@x.test');
  const ra = await A.post('/api/build', { project: { id: 'shop', name: 'Alice shop' }, request: 'alice app' });
  const jobA = ra.data.find((e) => e.type === 'job').jobId;
  assert.equal((await B.get('/api/projects')).data.length, 0);
  assert.equal((await B.get('/api/projects/shop')).status, 403);
  assert.equal((await B.get('/api/projects/shop/versions/1')).status, 403);
  // job ids are global: someone else's -> 403 Forbidden (logged)
  assert.equal((await B.get(`/api/jobs/${jobA}`)).status, 403);
  assert.equal((await B.post(`/api/jobs/${jobA}/resume`)).status, 403);
  assert.equal((await B.post(`/api/jobs/${jobA}/cancel`)).status, 403);
  assert.equal((await B.get('/api/me/jobs')).data.length, 0);
  // Bob can use the same project id without touching Alice's project
  await B.post('/api/build', { project: { id: 'shop', name: 'Bob shop' }, request: 'bob app' });
  const pa = (await A.get('/api/projects/shop')).data, pb = (await B.get('/api/projects/shop')).data;
  assert.equal(pa.msgs.find((m) => m.r === 'user').t, 'alice app', "Alice's project untouched by Bob's build");
  assert.equal(pb.msgs.find((m) => m.r === 'user').t, 'bob app');
  assert.equal((await A.get('/api/projects/shop')).data.versions, 1);
  assert.equal((await B.get('/api/projects/shop')).data.versions, 1);
  assert.equal((await A.get('/api/me/jobs')).data.length, 1, 'build history shows only own builds');
  // the admin sees both, with owners
  const all = (await (await s.admin()).get('/api/admin/projects')).data.filter((p) => p.id === 'shop');
  assert.deepEqual(all.map((p) => p.ownerEmail).sort(), ['alice@x.test', 'bob@x.test']);
});

test('archiving a project hides it from its owner without deleting files', async () => {
  const s = await start();
  const A = s.client(); const me = await A.signup('arch@x.test');
  await A.post('/api/build', { project: { id: 'old' }, request: 'x' });
  assert.equal((await A.post('/api/projects/old/archive')).status, 200);
  assert.equal((await A.get('/api/projects')).data.length, 0);
  assert.ok(fs.existsSync(path.join(s.dataDir, 'projects', me.id, 'old', 'versions', '0001.html')), 'version file kept');
});

// ---------------------------------------------------------------- build API protection
test('build API: no session -> 401, missing CSRF header -> 403, bad project id -> 400', async () => {
  const s = await start();
  assert.equal((await s.client().post('/api/build', { project: { id: 'p' }, request: 'x' })).status, 401);
  const c = s.client(); await c.signup('csrf@x.test');
  assert.equal((await c.req('POST', '/api/build', { project: { id: 'p' }, request: 'x' }, { csrf: false })).status, 403);
  assert.equal((await c.post('/api/build', { project: { id: '../etc' }, request: 'x' })).status, 400);
  assert.equal((await s.client().get('/api/projects')).status, 401);
  assert.equal((await s.client().post('/api/jobs/jx/resume')).status, 401);
  assert.equal(s.extMode.calls.length + s.intMode.calls.length, 0, 'no model was called');
});

test('secrets: API keys never appear in any response', async () => {
  const s = await start();
  const a = await s.admin();
  const all = JSON.stringify([(await a.get('/api/admin/overview')).data, (await fetch(`${s.base}/api/health`).then((r) => r.json()))]);
  assert.ok(!all.includes('"k"') && !all.includes('TEST_KEY":'), 'key value not exposed');
  assert.ok(!all.includes('scrypt$'), 'no password hashes');
});

// ---------------------------------------------------------------- limits
test('limits: hourly build quota per account', async () => {
  const s = await start();
  const u = s.client(); const me = await u.signup('quota@x.test');
  await (await s.admin()).put(`/api/admin/users/${me.id}`, { limits: { buildsPerHour: 2 } });
  for (let i = 0; i < 2; i++) assert.ok((await u.post('/api/build', { project: { id: 'q' }, request: 'x' + i })).data.some((e) => e.type === 'done'));
  const r = await u.post('/api/build', { project: { id: 'q' }, request: 'x3' });
  assert.equal(r.status, 429);
  assert.equal(r.data.code, 'quota_hour');
  assert.equal(s.extMode.calls.length, 2, 'refused build never reached a model');
  // another user is unaffected
  const v = s.client(); await v.signup('free@x.test');
  assert.ok((await v.post('/api/build', { project: { id: 'q' }, request: 'x' })).data.some((e) => e.type === 'done'));
});

test('limits: monthly token budget counts tokens from both external and internal models', async () => {
  const s = await start();
  const u = s.client(); const me = await u.signup('tokens@x.test');
  await (await s.admin()).put(`/api/admin/users/${me.id}`, { limits: { tokensPerMonth: 100 } });
  await u.post('/api/build', { project: { id: 't' }, request: 'x' }); // stub reports 100 in + 50 out
  const m = (await u.get('/api/me')).data;
  assert.equal(m.usage.extTokensMonth, 150);
  const r = await u.post('/api/build', { project: { id: 't' }, request: 'y' });
  assert.equal(r.data.code, 'quota_month');
});

test('limits: one concurrent build per user and a platform-wide cap', async () => {
  const s = await start({ intMode: { delayMs: 400 } });
  const a = await s.admin();
  await a.put('/api/admin/settings', { defaultModel: 'qwen', fallbackOrder: ['claude'] }); // slow internal model first
  const u = s.client(); await u.signup('conc@x.test');
  const first = u.post('/api/build', { project: { id: 'c1' }, request: 'x' });
  await new Promise((r) => setTimeout(r, 100));
  const second = await u.post('/api/build', { project: { id: 'c2' }, request: 'y' });
  assert.equal(second.status, 429);
  assert.equal(second.data.code, 'quota_concurrent');
  assert.ok((await first).data.some((e) => e.type === 'done'));
  // platform cap = 1: a different user is refused while someone else is building
  await a.put('/api/admin/platform', { maxConcurrentBuilds: 1 });
  const v = s.client(); await v.signup('conc2@x.test');
  const p1 = u.post('/api/build', { project: { id: 'c3' }, request: 'x' });
  await new Promise((r) => setTimeout(r, 100));
  const p2 = await v.post('/api/build', { project: { id: 'c4' }, request: 'x' });
  assert.equal(p2.status, 503);
  assert.equal(p2.data.code, 'capacity');
  await p1;
});

test('abuse: sign-up flood from one network is throttled; registration can be closed', async () => {
  const s = await start();
  for (let i = 0; i < 5; i++) assert.equal((await s.client().post('/api/auth/register', { email: `f${i}@x.test`, name: 'F', password: 'pass12345' })).status, 201);
  const r = await s.client().post('/api/auth/register', { email: 'f6@x.test', name: 'F', password: 'pass12345' });
  assert.equal(r.status, 429);
  await (await s.admin()).put('/api/admin/platform', { registration: 'closed' });
  assert.equal((await s.client().post('/api/auth/register', { email: 'z@x.test', name: 'Z', password: 'pass12345' })).data.code, 'registration_closed');
});

// ---------------------------------------------------------------- restart
test('server crash mid-build: sessions survive, the job is interrupted, its owner resumes it from the checkpoint', async () => {
  const answer = APP('Survivor App').replace('<h1>', '<h1>' + 'x'.repeat(3000)); // long enough for a checkpoint
  const intMode = { answer, stallAfter: 2600 };
  const s1 = await start({ extMode: { fail: 'billing' }, intMode });
  const u = s1.client(); await u.signup('crash@x.test');
  const other = s1.client(); await other.signup('intruder@x.test');
  const pending = u.post('/api/build', { project: { id: 'big' }, request: 'big app' });
  // wait for the checkpoint to reach disk, then copy the disk exactly as a crash would leave it
  let job;
  for (let i = 0; i < 100 && !job; i++) {
    await new Promise((r) => setTimeout(r, 50));
    job = s1.app.store.listJobs((j) => j.status === 'running' && (j.partial || '').length >= 2000)[0];
  }
  assert.ok(job, 'checkpoint written while the build was running');
  const dir2 = tmpDir();
  fs.cpSync(s1.dataDir, dir2, { recursive: true });

  // "restart": a new server process on the copied disk, same model servers
  intMode.stallAfter = null;
  intMode.answer = (body) => { const m = body.messages.at(-1).content.match(/<partial>\n([\s\S]*)\n<\/partial>/); return m ? answer.slice(m[1].length) : answer; };
  const s2 = await start({ dataDir: dir2, stubs: { ext: s1.ext, int: s1.int }, extMode: s1.extMode, intMode });
  s2.extMode = s1.extMode; s2.intMode = intMode;
  const u2 = new Client(s2.base); u2.cookie = u.cookie;
  assert.equal((await u2.get('/api/me')).status, 200, 'session cookie still valid after restart');
  const j2 = (await u2.get(`/api/jobs/${job.id}`)).data;
  assert.equal(j2.status, 'interrupted');
  assert.ok(j2.keptChars >= 2000, 'partial output survived the crash');
  const o2 = new Client(s2.base); o2.cookie = other.cookie;
  assert.equal((await o2.post(`/api/jobs/${job.id}/resume`)).status, 403, 'another user cannot resume it');
  const r = await u2.post(`/api/jobs/${job.id}/resume`);
  const done = r.data.find((e) => e.type === 'done');
  assert.ok(done, 'resumed build finished');
  assert.ok(done.html.includes('x'.repeat(3000)) && done.html.endsWith('</html>'));
  assert.equal((await u2.get('/api/projects/big')).data.versions, 1);

  // clean up the stalled first server
  s1.app.engine.cancel(job.id, { isAdmin: true });
  await pending.catch(() => {});
});

test('upgrade: phase-1 projects are moved to the admin account without losing versions', async () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'projects', 'oldp', 'versions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'oldp', 'project.json'), JSON.stringify({ id: 'oldp', name: 'From phase 1', versions: [{ n: 1 }], cur: 1, updated: 1 }));
  fs.writeFileSync(path.join(dir, 'projects', 'oldp', 'versions', '0001.html'), '<!DOCTYPE html><html>old</html>');
  const s = await start({ dataDir: dir });
  const a = await s.admin();
  const list = (await a.get('/api/projects')).data;
  assert.equal(list[0].name, 'From phase 1');
  assert.equal((await a.get('/api/projects/oldp/versions/1')).data, '<!DOCTYPE html><html>old</html>');
  assert.ok(s.app.auth.security(10, 'legacy_projects_migrated').length === 1);
});

test('owner admin from ADMIN_EMAIL: created; an existing regular account is promoted and gets ADMIN_PASSWORD; an admin keeps their own password unless ADMIN_RESET_PASSWORD=1', async () => {
  const path = require('node:path');
  const { createApp } = require('../src/app');
  const { tmpDir } = require('./helpers');
  const { Client } = require('./client');
  const dataDir = tmpDir();
  const boot = async (env, bootstrapAdmin) => {
    const app = createApp({ emailVerification: 'off', models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env, healthLoop: false, billingSweep: false, bootstrapAdmin });
    await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    return { app, c: () => new Client(`http://127.0.0.1:${app.server.address().port}`) };
  };
  // dummy test passwords only
  let s = await boot({}, { email: 'first@x.test', password: 'TestFirst111', name: 'First' });
  let u = s.c(); await u.signup('owner@x.test', 'TestUser222', 'Owner');
  assert.equal((await u.get('/api/admin/overview')).status, 403, 'regular user at first');
  await s.app.close();
  s = await boot({}, { email: 'Owner@X.test', password: 'TestOwner333', name: 'Owner' });
  u = s.c();
  assert.equal((await u.post('/api/auth/login', { email: 'owner@x.test', password: 'TestUser222' })).status, 401, 'old password replaced');
  assert.equal((await u.post('/api/auth/login', { email: 'owner@x.test', password: 'TestOwner333' })).status, 200);
  assert.equal((await u.get('/api/admin/overview')).status, 200, 'promoted to administrator');
  await s.app.close();
  s = await boot({}, { email: 'owner@x.test', password: 'TestOther444' });
  assert.equal((await s.c().post('/api/auth/login', { email: 'owner@x.test', password: 'TestOwner333' })).status, 200, 'an admin keeps their password on restart');
  assert.deepEqual(s.app.auth.listUsers('').filter((x) => x.role === 'admin').map((x) => x.email).sort(), ['first@x.test', 'owner@x.test']);
  await s.app.close();
  s = await boot({ ADMIN_RESET_PASSWORD: '1' }, { email: 'owner@x.test', password: 'TestReset555' });
  assert.equal((await s.c().post('/api/auth/login', { email: 'owner@x.test', password: 'TestReset555' })).status, 200, 'ADMIN_RESET_PASSWORD=1 resets it');
  await s.app.close();
});
