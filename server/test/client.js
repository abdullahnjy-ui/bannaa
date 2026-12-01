// Minimal HTTP client for tests: keeps the session cookie and sends the CSRF header like the web app does.
'use strict';
const path = require('node:path');
const { createApp } = require('../src/app');
const { APP, anthropicStub, openaiStub, tmpDir, modelsFor } = require('./helpers');

class Client {
  constructor(base) { this.base = base; this.cookie = ''; }
  async req(method, p, body, { csrf = true, headers = {} } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (csrf) h['x-bannaa'] = '1';
    if (this.cookie) h.cookie = this.cookie;
    const res = await fetch(this.base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = /Max-Age=0/.test(sc) ? '' : sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    let data;
    if (ct.includes('event-stream')) data = (await res.text()).split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)));
    else if (ct.includes('json')) data = await res.json();
    else data = await res.text();
    return { status: res.status, data, headers: res.headers, setCookie: sc };
  }
  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b = {}, o) { return this.req('POST', p, b, o); }
  put(p, b = {}, o) { return this.req('PUT', p, b, o); }
  async signup(email, password = 'pass12345', name = email.split('@')[0]) {
    const r = await this.post('/api/auth/register', { email, password, name });
    if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.user;
  }
}

const ADMIN = { email: 'admin@bannaa.test', password: 'Admin12345' };

async function startServer({ extMode = {}, intMode = {}, dataDir = tmpDir(), stubs = null } = {}) {
  const ext = stubs ? stubs.ext : await anthropicStub(Object.assign(extMode, { calls: [], answer: extMode.answer || APP('Ext') }));
  const int = stubs ? stubs.int : await openaiStub(Object.assign(intMode, { calls: [], model: intMode.model || 'qwen', answer: intMode.answer || APP('Int') }));
  const app = createApp({ emailVerification: 'off',
    models: modelsFor(ext, int), dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), adminToken: 'secret',
    env: { TEST_KEY: 'k' }, healthLoop: false, bootstrapAdmin: { ...ADMIN, name: 'Admin' }, publicUrl: 'http://bannaa.test',
  });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {
    app, base, ext, int, dataDir, extMode, intMode,
    client: () => new Client(base),
    admin: async () => { const c = new Client(base); const r = await c.post('/api/auth/login', ADMIN); if (r.status !== 200) throw new Error('admin login failed'); return c; },
    close: async ({ keepStubs = false } = {}) => { await app.close(); if (!keepStubs) { await ext.close(); await int.close(); } },
  };
}

module.exports = { Client, startServer, ADMIN };
