'use strict';
// Bannaa Publish (Publish Center) tests. The app host here is the REAL app host code, listening
// on a local port; the live check reaches it over HTTP exactly as Caddy does on a server.
// What these tests cannot prove: DNS, HTTPS certificates and access from the internet
// (that is test-live/publish.js, run from another computer against a real server).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/app');
const { createAppHost } = require('../src/appHost');
const { tmpDir, anthropicStub } = require('./helpers');
const { Client, ADMIN } = require('./client');

const GOOD = (title, extra = '') => `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${extra}<button id="b">زر</button><b id="n">0</b><script>let n=0;document.getElementById("b").onclick=()=>{n++;document.getElementById("n").textContent=n}</script></body></html>`;
const BROKEN = '<!DOCTYPE html><html lang="ar"><body><h1>متجر</h1><button id="b">x</button><script>localStorage.x=1</script></body></html>';

function hget(base, host, p = '/') {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ hostname: u.hostname, port: u.port, path: p, headers: { host } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
    r.on('error', reject); r.end();
  });
}

async function setup() {
  const dataDir = tmpDir();
  const ext = await anthropicStub({ calls: [], answer: 'x' });
  // the real app host, on the same data folder
  const host = createAppHost({ sitesDir: path.join(dataDir, 'sites') });
  await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
  await new Promise((r) => host.internal.listen(0, '127.0.0.1', r));
  const H = `http://127.0.0.1:${host.server.address().port}`;
  const app = createApp({ emailVerification: 'off',
    models: [{ id: 'claude', type: 'external', kind: 'anthropic', baseUrl: ext.url, model: 'x', apiKeyEnv: 'K' }], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: { K: 'k' }, healthLoop: false,
    bootstrapAdmin: { ...ADMIN, name: 'Admin' },
    cloud: { appsDomain: 'apps.test', platformDomain: 'bannaa.test', appHostUrl: H, appHostInternalUrl: `http://127.0.0.1:${host.internal.address().port}` },
  });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, H, client: () => new Client(base), close: async () => { host.server.close(); host.internal.close(); await app.close(); await ext.close(); } };
}
const importApp = (c, id, html, name = 'تطبيق') => c.post('/api/projects/import', { id, name, html });

test('publish center: publish after checks, unique link served by the app host, update keeps the link, versions and rollback, stop/start, delete; every step logged and live-checked', async () => {
  const s = await setup();
  try {
    const c = s.client(); await c.signup('owner@x.test');
    await importApp(c, 'shop', GOOD('متجر الورد'));
    const pre = await c.post('/api/publish/check', { projectId: 'shop' });
    assert.equal(pre.data.ok, true, JSON.stringify(pre.data));
    // publish
    const r = await c.post('/api/publish', { projectId: 'shop', slug: 'ward-shop' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.url, 'https://ward-shop.apps.test');
    assert.equal(r.data.health.ok, true, JSON.stringify(r.data.health));
    let page = await hget(s.H, 'ward-shop.apps.test');
    assert.equal(page.status, 200); assert.match(page.body, /متجر الورد/);
    assert.match(page.headers['content-security-policy'], /sandbox/); assert.equal(page.headers['set-cookie'], undefined);
    // a new project version (saved code), then "update": same link, new revision
    const sv = await c.post('/api/projects/shop/versions', { html: GOOD('متجر الورد ٢'), note: 'v2' });
    assert.equal(sv.status, 201); assert.equal(sv.data.version, 2);
    assert.equal((await s.client().post('/api/projects/shop/versions', { html: 'x' })).status, 401, 'needs the owner');
    let ov = (await c.get('/api/publish')).data;
    assert.equal(ov.sites[0].updateAvailable, true);
    const site = ov.sites[0].id;
    const up = await c.post(`/api/publish/${site}/update`);
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.url, 'https://ward-shop.apps.test', 'link kept');
    assert.equal(up.data.rev, 2); assert.equal(up.data.health.ok, true);
    assert.match((await hget(s.H, 'ward-shop.apps.test')).body, /متجر الورد ٢/);
    assert.equal(up.data.revisions.length, 2); assert.ok(up.data.revisions.every((x) => x.check && x.check.errors === 0));
    // rollback to revision 1
    const rb = await c.post(`/api/publish/${site}/rollback`, { rev: 1 });
    assert.equal(rb.data.rev, 1); assert.equal(rb.data.health.ok, true);
    page = await hget(s.H, 'ward-shop.apps.test'); assert.ok(!/٢/.test(page.body));
    // stop -> 503 page, start -> back
    const st = await c.post(`/api/publish/${site}/stop`);
    assert.equal(st.data.status, 'stopped'); assert.equal(st.data.health.ok, true, 'live check expects 503 for a stopped app');
    assert.equal((await hget(s.H, 'ward-shop.apps.test')).status, 503);
    assert.equal((await c.post(`/api/publish/${site}/start`)).data.health.ok, true);
    // delete needs confirmation; the project stays
    assert.equal((await c.post(`/api/publish/${site}/delete`)).status, 400);
    assert.equal((await c.post(`/api/publish/${site}/delete`, { confirm: true })).status, 200);
    await new Promise((r) => setTimeout(r, 1100)); // the app host re-reads its routing table at most once a second
    assert.equal((await hget(s.H, 'ward-shop.apps.test')).status, 404);
    assert.equal((await c.get('/api/projects/shop')).status, 200, 'project kept');
    // the log has every step
    const log = (await c.get('/api/publish/log')).data;
    const acts = log.map((l) => l.action).reverse();
    for (const a of ['publish', 'update', 'rollback', 'stop', 'start', 'delete']) assert.ok(acts.includes(a), a);
    assert.ok(log.every((l) => l.ok));
  } finally { await s.close(); }
});

test('publish center: a version that would break once published is refused with the reasons, and the refusal is logged; nothing is hosted', async () => {
  const s = await setup();
  try {
    const c = s.client(); await c.signup('b@x.test');
    await importApp(c, 'bad', BROKEN);
    const pre = (await c.post('/api/publish/check', { projectId: 'bad' })).data;
    assert.equal(pre.ok, false);
    assert.deepEqual(pre.blockers.map((b) => b.code).sort(), ['rtl', 'storage']);
    const r = await c.post('/api/publish', { projectId: 'bad', slug: 'bad-app' });
    assert.equal(r.status, 409); assert.equal(r.data.code, 'checks_failed'); assert.equal(r.data.blockers.length, 2);
    // the editor's old endpoint goes through the same gate
    assert.equal((await c.post('/api/cloud/sites', { projectId: 'bad', slug: 'bad-app' })).data.code, 'checks_failed');
    assert.equal((await c.get('/api/publish')).data.sites.length, 0);
    assert.equal((await hget(s.H, 'bad-app.apps.test')).status, 404);
    const log = (await c.get('/api/publish/log')).data;
    assert.equal(log[0].ok, false); assert.match(log[0].message, /right-to-left|storage/);
    // a build still running for the project also blocks publishing
    const uid = s.app.auth.listUsers('b@x.test')[0].id;
    await importApp(c, 'busy', GOOD('مشغول'));
    s.app.store.saveJob({ id: 'jbusy', ownerId: uid, projectId: 'busy', status: 'running', created: Date.now(), updated: Date.now(), partial: '' });
    const busy = await c.post('/api/publish', { projectId: 'busy', slug: 'busy-app' });
    assert.equal(busy.data.code, 'build_running');
  } finally { await s.close(); }
});

test('publish center: account permission and quota apply, other users see nothing, admin sees all with failures', async () => {
  const s = await setup();
  try {
    const a = s.client(); const ua = await a.signup('a@x.test');
    const b = s.client(); await b.signup('b2@x.test');
    await importApp(a, 'p1', GOOD('أ'));
    const site = (await a.post('/api/publish', { projectId: 'p1', slug: 'aaa-app' })).data.id;
    // another user: no access to the app, its log or its actions
    assert.equal((await b.get(`/api/publish/${site}`)).status, 403);
    assert.equal((await b.get(`/api/publish/${site}/log`)).status, 403);
    assert.equal((await b.post(`/api/publish/${site}/stop`)).status, 403);
    assert.equal((await b.get('/api/publish')).data.sites.length, 0);
    // permission removed by an admin -> refused and logged
    const adm = s.client(); await adm.post('/api/auth/login', ADMIN);
    await adm.put(`/api/admin/users/${ua.id}`, { canPublish: false });
    await importApp(a, 'p2', GOOD('ب'));
    const r = await a.post('/api/publish', { projectId: 'p2', slug: 'bbb-app' });
    assert.equal(r.status, 403); assert.equal(r.data.code, 'no_permission');
    await adm.put(`/api/admin/users/${ua.id}`, { canPublish: true, limits: { maxSites: 1 } });
    const q = await a.post('/api/publish', { projectId: 'p2', slug: 'bbb-app' });
    assert.equal(q.data.code, 'quota_sites');
    // admin overview: all apps, the log and the failures
    const ao = (await adm.get('/api/admin/publish')).data;
    assert.equal(ao.sites.length, 1); assert.ok(ao.failures24h >= 2);
    assert.ok(ao.log.some((l) => l.code === 'no_permission'));
    // admin suspension goes through the publish center too (logged, live-checked: 451)
    const sus = await adm.post(`/api/admin/cloud/sites/${site}/suspend`, { reason: 'test' });
    assert.equal(sus.data.status, 'suspended'); assert.equal(sus.data.health.ok, true);
    assert.equal((await hget(s.H, 'aaa-app.apps.test')).status, 451);
    assert.equal((await a.post(`/api/publish/${site}/start`)).status, 403);
    // non-admins cannot read the admin view
    assert.equal((await a.get('/api/admin/publish')).status, 403);
  } finally { await s.close(); }
});
