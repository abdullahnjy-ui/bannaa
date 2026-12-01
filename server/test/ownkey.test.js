'use strict';
// Subscriber's own AI key: checked and stored encrypted, never shown again, builds use it and never the
// platform's key (even when it fails), its tokens do not use the plan's AI limit, own-key plans need it.
// The "Anthropic" here is a local stand-in that records which key each request carried. No credit is spent.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createApp } = require('../src/app');
const { parseYaml } = require('../src/engines');
const { Client, ADMIN } = require('./client');
const { tmpDir, listen } = require('./helpers');

const APPHTML = 'Name: متجر\nSummary: تم.\n<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>x</title></head><body><h1>متجر</h1><button id="b">+</button><script>document.getElementById("b").onclick=()=>{}</script></body></html>';
const OWNER_KEY = 'sk-ant-platform-owner-key-000000000000';
const SUB_KEY = 'sk-ant-api03-subscriber-key-11111111111111111111';
const BROKE_KEY = 'sk-ant-api03-subscriber-broke-2222222222222222222';

async function setup() {
  const seen = [];
  const anth = await listen((req, res) => {
    const key = req.headers['x-api-key'];
    if (req.url.startsWith('/v1/models')) {
      const ok = [OWNER_KEY, SUB_KEY, BROKE_KEY].includes(key);
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }); return res.end(ok ? '{"data":[]}' : '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
    }
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      seen.push({ key, model: JSON.parse(b).model });
      if (key === BROKE_KEY) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const w = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      w({ type: 'message_start', message: { usage: { input_tokens: 1000 } } });
      w({ type: 'content_block_delta', delta: { type: 'text_delta', text: APPHTML } });
      w({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4000 } }); w({ type: 'message_stop' }); res.end();
    });
  });
  const cfg = { ...parseYaml(fs.readFileSync(path.resolve(__dirname, '..', 'config', 'models_config.yaml'), 'utf8')), providers: { anthropic: { kind: 'anthropic', baseUrl: anth.url, apiKeyEnv: 'ANTHROPIC_API_KEY' } } };
  const dataDir = tmpDir();
  const app = createApp({ emailVerification: 'off', models: [], engines: cfg, dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), env: { ANTHROPIC_API_KEY: OWNER_KEY }, healthLoop: false, billingSweep: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, mailer: { send: async () => ({}) } });
  await app.ready; await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, seen, dataDir, client: () => new Client(base), admin: async () => { const c = new Client(base); await c.post('/api/auth/login', ADMIN); return c; }, close: async () => { await app.close(); await anth.close(); } };
}
const build = (c, id, extra = {}) => c.post('/api/build', { project: { id, name: id }, request: 'متجر', engine: 'benaa_flash', ...extra });

test('own key: checked, stored encrypted, never returned; builds use it, never the platform key; tokens not counted', async () => {
  const s = await setup();
  try {
    const u = s.client(); await u.signup('sub@x.test', 'Sub123456', 'مشترك');
    assert.equal((await u.get('/api/me/key')).data.hasKey, false);
    // wrong format, rejected by "Anthropic"
    assert.equal((await u.req('PUT', '/api/me/key', { key: 'hello' })).data.code, 'bad_key');
    assert.equal((await u.req('PUT', '/api/me/key', { key: 'sk-ant-api03-not-a-real-key-99999999999999' })).data.code, 'key_rejected');
    // saved
    let r = await u.req('PUT', '/api/me/key', { key: SUB_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.hint, '…1111'); assert.equal(r.data.ok, true);
    const all = JSON.stringify([(await u.get('/api/me/key')).data, (await u.get('/api/me')).data]);
    assert.ok(!all.includes(SUB_KEY), 'key never returned');
    // encrypted at rest: neither the database nor any file holds the key in clear
    const row = s.app.auth.db.prepare('SELECT enc FROM user_keys').get();
    assert.ok(!row.enc.includes('subscriber-key'));
    const grep = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((f) => f.isDirectory() ? grep(path.join(dir, f.name)) : fs.readFileSync(path.join(dir, f.name)).includes(SUB_KEY));
    assert.equal(grep(s.dataDir), false, 'no file contains the key in clear');
    // building: on the subscriber's key only
    const before = s.seen.length;
    r = await build(u, 'p1');
    assert.ok(r.data.some((e) => e.type === 'byok')); assert.ok(r.data.find((e) => e.type === 'done'));
    const calls = s.seen.slice(before);
    assert.ok(calls.length >= 1 && calls.every((c) => c.key === SUB_KEY), 'every call used the subscriber key');
    // their tokens are not counted against the plan
    assert.equal((await u.get('/api/me')).data.usage.tokensMonth, 0);
    // without their key, the platform's key is used and counted
    assert.equal((await u.req('DELETE', '/api/me/key')).data.removed, true);
    const b2 = s.seen.length;
    await build(u, 'p2');
    assert.ok(s.seen.slice(b2).every((c) => c.key === OWNER_KEY));
    assert.ok((await u.get('/api/me')).data.usage.tokensMonth > 0);
    // admin sees who has a key, never the key
    const a = await s.admin();
    const m = (await a.get('/api/admin/members?q=sub')).data.members[0];
    assert.equal(m.ownKey, false);
  } finally { await s.close(); }
});

test('own key out of credit: the build stops with a clear message and never falls back to the platform key', async () => {
  const s = await setup();
  try {
    const u = s.client(); await u.signup('broke@x.test', 'Broke12345', 'b');
    await u.req('PUT', '/api/me/key', { key: BROKE_KEY });
    const before = s.seen.length;
    const r = await build(u, 'b1');
    const err = r.data.find((e) => e.type === 'error');
    assert.ok(err, JSON.stringify(r.data.slice(-2))); assert.equal(err.kind, 'own_key_failed'); assert.match(err.message, /console\.anthropic\.com/);
    assert.ok(s.seen.slice(before).every((c) => c.key === BROKE_KEY), 'platform key never used');
    assert.equal((await u.get('/api/me/key')).data.ok, false);
  } finally { await s.close(); }
});

test('own-key plan: needs the key to build; any engine; key survives a restart (encryption secret kept on disk)', async () => {
  const s = await setup();
  try {
    const a = await s.admin();
    const plan = (await a.post('/api/admin/plans', { name: 'بمفتاحك الخاص', price: 15, ownKey: true })).data;
    assert.equal(plan.ownKey, true);
    const u = s.client(); const me = await u.signup('own@x.test', 'Own123456', 'o');
    await a.post(`/api/admin/users/${me.id}/plan`, { planId: plan.id });
    let r = await build(u, 'o1');
    assert.equal(r.status, 402); assert.equal(r.data.code, 'own_key_required');
    await u.req('PUT', '/api/me/key', { key: SUB_KEY });
    r = await build(u, 'o2', { engine: 'benaa_pro_x' });
    assert.ok(r.data.find((e) => e.type === 'done'));
    assert.equal(s.seen[s.seen.length - 1].model, 'claude-opus-4-5'); assert.equal(s.seen[s.seen.length - 1].key, SUB_KEY);
    // a restart (same data folder) can still decrypt the key
    const k2 = new (require('../src/userkeys').UserKeys)({ db: s.app.auth.db, dataDir: s.dataDir, env: {}, engines: s.app.engines });
    assert.ok(k2.routerFor(me.id), 'decryptable after restart');
  } finally { await s.close(); }
});
