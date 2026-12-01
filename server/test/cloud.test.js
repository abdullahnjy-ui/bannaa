'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { startServer } = require('./client');
const { createAppHost } = require('../src/appHost');
const { tmpDir } = require('./helpers');

const open = [];
test.after(async () => { for (const x of open) await x.close().catch(() => {}); });

/** Fake DNS for domain checks (the real one is node:dns). */
function fakeDns() {
  const z = { txt: {}, cname: {}, a: {} };
  const miss = () => Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return { z, resolveTxt: async (n) => { if (!z.txt[n]) throw miss(); return z.txt[n].map((v) => [v]); }, resolveCname: async (n) => { if (!z.cname[n]) throw miss(); return [z.cname[n]]; }, resolve4: async (n) => { if (!z.a[n]) throw miss(); return z.a[n]; } };
}

async function setup(opts = {}) {
  const dns = fakeDns();
  const s = await startServer({ ...opts });
  // re-create the app with cloud options (startServer uses defaults); simplest: patch the live cloud instance
  s.app.cloud.appsDomain = 'apps.test'; s.app.cloud.resolver = dns; s.app.cloud.targets = { cname: 'edge.apps.test', ipv4: ['203.0.113.7'] }; s.app.cloud.platformDomain = 'bannaa.test';
  s.app.cloud.writeRoutes();
  const host = createAppHost({ sitesDir: s.app.store.p('sites'), perIpPerMinute: opts.rate || 300 });
  await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
  await new Promise((r) => host.internal.listen(0, '127.0.0.1', r));
  const H = `http://127.0.0.1:${host.server.address().port}`, I = `http://127.0.0.1:${host.internal.address().port}`;
  const x = { ...s, dns, host, H, I, close: async () => { host.server.close(); host.internal.close(); await s.close(); } };
  open.push(x);
  return x;
}
const http = require('node:http');
/** Request with a custom Host header (fetch() does not allow overriding Host). */
function hreq(base, host, p = '/', method = 'GET') {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: p, method, headers: { host } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, text: b, headers: { get: (k) => res.headers[k.toLowerCase()] ?? null } })); });
    r.on('error', reject); r.end();
  });
}
const get = async (base, host, p = '/') => { await new Promise((r) => setTimeout(r, 1100)); return hreq(base, host, p); };
async function userWithApp(s, email, pid = 'p1') {
  const c = s.client(); const u = await c.signup(email);
  const r = await c.post('/api/build', { project: { id: pid }, request: 'app' });
  assert.ok(r.data.some((e) => e.type === 'done'));
  return { c, u };
}

test('publish -> served by the isolated app host with sandbox headers, no cookies, immutable copy', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'pub@x.test');
  const r = await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'my-shop' });
  assert.equal(r.status, 201);
  assert.equal(r.data.url, 'https://my-shop.apps.test');
  const page = await get(s.H, 'my-shop.apps.test');
  assert.equal(page.status, 200);
  assert.equal(page.text, (await c.get('/api/projects/p1/versions/1')).data, 'serves exactly the published version');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /^sandbox allow-scripts/);
  assert.match(csp, /connect-src 'none'/);
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  // editing the project does not change the live site until publishing again
  await c.post('/api/build', { project: { id: 'p1' }, request: 'change' });
  assert.equal((await get(s.H, 'my-shop.apps.test')).text, page.text);
  const r2 = await c.post('/api/cloud/sites', { projectId: 'p1' });
  assert.equal(r2.data.rev, 2);
  assert.equal(r2.data.projectVersion, 2);
  // rollback
  await c.post(`/api/cloud/sites/${r.data.id}/rollback`, { rev: 1 });
  assert.equal((await get(s.H, 'my-shop.apps.test')).text, page.text);
  assert.equal((await get(s.H, 'my-shop.apps.test', '/../../etc/passwd')).status, 404);
  assert.equal((await hreq(s.H, 'my-shop.apps.test', '/', 'POST')).status, 405);
  assert.equal((await get(s.H, 'nothing-here.apps.test')).status, 404);
});

test('addresses: invalid, reserved and taken slugs are refused', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'slug@x.test');
  for (const [slug, code] of [['A_B', 'bad_slug'], ['ab', 'bad_slug'], ['admin', 'slug_reserved'], ['-x-', 'bad_slug']]) assert.equal((await c.post('/api/cloud/sites', { projectId: 'p1', slug })).data.code, code);
  await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'taken-name' });
  const { c: c2 } = await userWithApp(s, 'slug2@x.test');
  assert.equal((await c2.post('/api/cloud/sites', { projectId: 'p1', slug: 'taken-name' })).data.code, 'slug_taken');
});

test('stop / start by the owner; suspend / resume by an admin only', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'ops@x.test');
  const site = (await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'ops-app' })).data;
  await c.post(`/api/cloud/sites/${site.id}/stop`);
  assert.equal((await get(s.H, 'ops-app.apps.test')).status, 503);
  await c.post(`/api/cloud/sites/${site.id}/start`);
  assert.equal((await get(s.H, 'ops-app.apps.test')).status, 200);
  const a = await s.admin();
  assert.equal((await a.post(`/api/admin/cloud/sites/${site.id}/suspend`, { reason: 'abuse report' })).data.status, 'suspended');
  assert.equal((await get(s.H, 'ops-app.apps.test')).status, 451);
  assert.equal((await c.post(`/api/cloud/sites/${site.id}/start`)).data.code, 'suspended', 'owner cannot undo a suspension');
  assert.equal((await c.post('/api/cloud/sites', { projectId: 'p1' })).data.code, 'suspended', 'nor republish around it');
  await a.post(`/api/admin/cloud/sites/${site.id}/resume`);
  assert.equal((await get(s.H, 'ops-app.apps.test')).status, 200);
  assert.ok(s.app.auth.security(50, 'site_suspend').length === 1);
});

test('isolation: another user cannot see, manage or publish someone else\'s app', async () => {
  const s = await setup();
  const { c: A } = await userWithApp(s, 'iso-a@x.test');
  const site = (await A.post('/api/cloud/sites', { projectId: 'p1', slug: 'alice-app' })).data;
  const B = s.client(); await B.signup('iso-b@x.test');
  // someone else's app id -> 403 Forbidden (IDOR), and every attempt is logged
  assert.equal((await B.get(`/api/cloud/sites/${site.id}`)).status, 403);
  for (const act of ['stop', 'unpublish', 'rollback']) assert.equal((await B.post(`/api/cloud/sites/${site.id}/${act}`, { rev: 1 })).status, 403);
  assert.equal((await B.post(`/api/cloud/sites/${site.id}/domains`, { domain: 'evil.example.com' })).status, 403);
  assert.equal((await B.post('/api/cloud/sites', { projectId: 'p1', slug: 'steal' })).data.code, 'not_found');
  assert.equal((await B.get('/api/cloud')).data.sites.length, 0);
  assert.equal((await s.client().post('/api/cloud/sites', { projectId: 'p1', slug: 'anon' })).status, 401);
});

test('quotas and permission: number of apps, storage, publish permission', async () => {
  const s = await setup();
  const { c, u } = await userWithApp(s, 'q@x.test');
  await c.post('/api/build', { project: { id: 'p2' }, request: 'second' });
  const a = await s.admin();
  await a.put(`/api/admin/users/${u.id}`, { limits: { maxSites: 1 } });
  assert.equal((await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'q-one' })).status, 201);
  assert.equal((await c.post('/api/cloud/sites', { projectId: 'p2', slug: 'q-two' })).data.code, 'quota_sites');
  await a.put(`/api/admin/users/${u.id}`, { limits: { maxSites: 5, storageMB: 0 } });
  assert.equal((await c.post('/api/cloud/sites', { projectId: 'p2', slug: 'q-two' })).data.code, 'quota_storage');
  await a.put(`/api/admin/users/${u.id}`, { limits: null, canPublish: false });
  assert.equal((await c.post('/api/cloud/sites', { projectId: 'p2', slug: 'q-two' })).data.code, 'no_permission');
  const cl = (await c.get('/api/cloud')).data;
  assert.ok(cl.usage.projects > 0 && cl.usage.sites > 0);
});

test('custom domain: ownership (TXT) and routing (CNAME/A) checked before it is served or gets a certificate', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'dom@x.test');
  const site = (await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'dom-app' })).data;
  assert.equal((await c.post(`/api/cloud/sites/${site.id}/domains`, { domain: 'x.apps.test' })).data.code, 'bad_domain');
  assert.equal((await c.post(`/api/cloud/sites/${site.id}/domains`, { domain: 'bannaa.test' })).data.code, 'bad_domain');
  const d = (await c.post(`/api/cloud/sites/${site.id}/domains`, { domain: 'Shop.Example.com' })).data.domains[0];
  assert.equal(d.domain, 'shop.example.com');
  // not yet configured
  let v = (await c.post(`/api/cloud/sites/${site.id}/domains/verify`, { domain: 'shop.example.com' })).data.domains[0];
  assert.equal(v.verified, false);
  assert.equal((await fetch(`${s.I}/ask?domain=shop.example.com`)).status, 404, 'no certificate for an unverified domain');
  assert.equal((await get(s.H, 'shop.example.com')).status, 404);
  // right TXT but not pointing yet
  s.dns.z.txt['_bannaa-challenge.shop.example.com'] = [d.txtValue];
  v = (await c.post(`/api/cloud/sites/${site.id}/domains/verify`, { domain: 'shop.example.com' })).data.domains[0];
  assert.equal(v.verified, false); assert.match(v.lastError, /does not point/);
  // CNAME to our edge
  s.dns.z.cname['shop.example.com'] = 'edge.apps.test.';
  v = (await c.post(`/api/cloud/sites/${site.id}/domains/verify`, { domain: 'shop.example.com' })).data.domains[0];
  assert.equal(v.verified, true);
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await fetch(`${s.I}/ask?domain=shop.example.com`)).status, 200);
  assert.equal((await fetch(`${s.I}/ask?domain=dom-app.apps.test`)).status, 200);
  assert.equal((await fetch(`${s.I}/ask?domain=random.example.org`)).status, 404);
  assert.equal((await get(s.H, 'shop.example.com')).status, 200);
  // a second user cannot take the same domain
  const { c: c2 } = await userWithApp(s, 'dom2@x.test');
  const s2 = (await c2.post('/api/cloud/sites', { projectId: 'p1', slug: 'dom-two' })).data;
  assert.equal((await c2.post(`/api/cloud/sites/${s2.id}/domains`, { domain: 'shop.example.com' })).data.code, 'domain_taken');
  // A record alternative
  const d2 = (await c2.post(`/api/cloud/sites/${s2.id}/domains`, { domain: 'two.example.net' })).data.domains[0];
  s.dns.z.txt['_bannaa-challenge.two.example.net'] = [d2.txtValue]; s.dns.z.a['two.example.net'] = ['203.0.113.7'];
  assert.equal((await c2.post(`/api/cloud/sites/${s2.id}/domains/verify`, { domain: 'two.example.net' })).data.domains[0].verified, true);
});

test('backups: project backup and restore into a new project; owner only; nothing overwritten', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'bk@x.test');
  await c.post('/api/build', { project: { id: 'p1' }, request: 'v2' });
  const b = (await c.post('/api/cloud/backups', { projectId: 'p1' })).data;
  assert.ok(b.bytes > 0);
  const B = s.client(); await B.signup('bk-other@x.test');
  assert.equal((await B.post(`/api/cloud/backups/${b.id}/restore`)).status, 404);
  const r = (await c.post(`/api/cloud/backups/${b.id}/restore`)).data;
  assert.equal(r.versions, 2);
  const orig = (await c.get('/api/projects/p1')).data, copy = (await c.get(`/api/projects/${r.projectId}`)).data;
  assert.equal(copy.versions, 2);
  assert.equal((await c.get(`/api/projects/${r.projectId}/versions/2`)).data, (await c.get('/api/projects/p1/versions/2')).data);
  assert.equal(orig.versions, 2, 'original untouched');
  for (let i = 0; i < 11; i++) await c.post('/api/cloud/backups', { projectId: 'p1' });
  assert.equal((await c.get('/api/cloud')).data.backups.filter((x) => x.projectId === 'p1').length, 10, 'keeps the newest 10');
});

test('full platform backup: consistent database copy, files, manifest, retention; restore tool refuses non-empty targets', async () => {
  const s = await setup();
  await userWithApp(s, 'full@x.test');
  const a = await s.admin();
  const b = (await a.post('/api/admin/cloud/backup')).data;
  const dir = path.join(s.app.store.p('platform-backups'), b.name);
  const db = new DatabaseSync(path.join(dir, 'bannaa.db'), { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 2);
  db.close();
  assert.ok(fs.existsSync(path.join(dir, 'projects')));
  const target = tmpDir();
  fs.writeFileSync(path.join(target, 'x'), '1');
  const bad = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'restorePlatform.js'), dir, target]);
  assert.equal(bad.status, 3);
  const ok = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'restorePlatform.js'), dir, path.join(tmpDir(), 'new')]);
  assert.equal(ok.status, 0, String(ok.stderr));
  for (let i = 0; i < 8; i++) s.app.cloud.platformBackup({ keep: 3 });
  assert.equal(s.app.cloud.listPlatformBackups().length, 3);
});

test('unpublish removes the live app but keeps the project; app host rate-limits floods', async () => {
  const s = await setup({ rate: 3 });
  const { c } = await userWithApp(s, 'un@x.test');
  const site = (await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'gone-app' })).data;
  await new Promise((r) => setTimeout(r, 1100));
  const codes = []; for (let i = 0; i < 5; i++) codes.push((await hreq(s.H, 'gone-app.apps.test')).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  await c.post(`/api/cloud/sites/${site.id}/unpublish`);
  assert.equal((await get(s.H, 'gone-app.apps.test')).status, 404);
  assert.equal((await c.get('/api/projects/p1')).status, 200);
  assert.ok(!fs.existsSync(path.join(s.app.store.p('sites'), site.id)));
});

test('admin cloud overview: storage per user, sites, backups, server resources', async () => {
  const s = await setup();
  const { c } = await userWithApp(s, 'ov@x.test');
  await c.post('/api/cloud/sites', { projectId: 'p1', slug: 'ov-app' });
  const o = (await (await s.admin()).get('/api/admin/cloud')).data;
  assert.equal(o.totals.sites, 1);
  assert.ok(o.users.find((u) => u.email === 'ov@x.test').usage.total > 0);
  assert.ok(o.system.ram.totalMB > 0 && o.disk.freeGB > 0);
  assert.equal((await c.get('/api/admin/cloud')).status, 403);
});
