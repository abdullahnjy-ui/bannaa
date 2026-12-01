// HTTP API for Bannaa: build endpoints for the web app, admin endpoints for the
// AI Control Center, and the static web files. No external dependencies.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('./store');
const { ModelManager } = require('./modelManager');
const { ModelRouter } = require('./router');
const { BuildEngine } = require('./buildEngine');
const system = require('./system');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function createApp({ models, dataDir, webDir, adminToken, env = process.env, healthLoop = true }) {
  const store = new Store(dataDir);
  // Models added from the Control Center are kept in data/models.custom.json.
  const custom = store.readJSON(store.p('models.custom.json'), []);
  const manager = new ModelManager({ models: [...models, ...custom.filter((c) => !models.some((m) => m.id === c.id))], store, env });
  const router = new ModelRouter({ manager, store });
  const engine = new BuildEngine({ router, store });
  if (healthLoop) manager.startHealthLoop();

  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const body = (req, limit = 8 * 1048576) => new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
  const isAdmin = (req) => {
    if (!adminToken) return true;
    const h = String(req.headers.authorization || '');
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    const a = Buffer.from(t), b = Buffer.from(adminToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const sse = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let last = 0, pending = null, timer = null;
    const flushText = () => { timer = null; if (pending) { res.write(`data: ${JSON.stringify(pending)}\n\n`); pending = null; last = Date.now(); } };
    return (ev) => {
      if (res.writableEnded) return;
      // Text events carry the whole answer so far; throttle them to ~5 per second.
      if (ev.type === 'text') {
        pending = ev;
        if (Date.now() - last > 200) flushText(); else if (!timer) timer = setTimeout(flushText, 200);
        return;
      }
      if (timer) { clearTimeout(timer); flushText(); }
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;

    // ---------- public ----------
    if (p === '/api/health') return json(res, 200, { ok: true, service: 'bannaa', models: manager.snapshot().map((x) => ({ id: x.id, type: x.type, status: x.status, usable: x.usable })) });

    if (p === '/api/build' && m === 'POST') {
      const b = await body(req);
      if (!b.request || !b.project || !b.project.id) return json(res, 400, { error: 'request and project.id are required' });
      const send = sse(res);
      let closed = false;
      res.on('close', () => { closed = true; });
      const ev = (e) => { if (!closed) send(e); };
      try {
        await engine.start({ project: b.project, request: String(b.request).slice(0, 20000), isFix: !!b.isFix, lang: b.lang === 'en' ? 'en' : 'ar', currentHtml: b.currentHtml || null, rebuild: !!b.rebuild, confirmRebuild: !!b.confirmRebuild }, ev);
      } catch (e) {
        ev({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false });
      }
      return res.end();
    }
    let mm;
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/resume$/)) && m === 'POST') {
      const send = sse(res);
      try { await engine.resume(mm[1], send); } catch (e) { send({ type: 'error', kind: e.code || 'error', message: e.message, resumable: false }); }
      return res.end();
    }
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/)) && m === 'POST') return json(res, 200, { cancelled: engine.cancel(mm[1]) });
    if ((mm = p.match(/^\/api\/jobs\/([\w-]+)$/)) && m === 'GET') {
      const j = store.getJob(mm[1]); if (!j) return json(res, 404, { error: 'not found' });
      const { prompt, ...rest } = j; return json(res, 200, rest);
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/jobs$/)) && m === 'GET') {
      return json(res, 200, store.listJobs((j) => j.projectId === mm[1] && j.status !== 'done').map(({ prompt, partial, ...j }) => ({ ...j, keptChars: (partial || '').length })));
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)\/versions\/(\d+)$/)) && m === 'GET') {
      const h = store.getVersion(mm[1], +mm[2]); if (h == null) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(h);
    }
    if ((mm = p.match(/^\/api\/projects\/([\w-]+)$/)) && m === 'GET') {
      const pr = store.getProject(mm[1]); return pr ? json(res, 200, pr) : json(res, 404, { error: 'not found' });
    }

    // ---------- admin (AI Control Center) ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'admin token required' });
      if (p === '/api/admin/overview' && m === 'GET') {
        const snap = manager.snapshot();
        const active = manager.candidates()[0] || null;
        const sys = await system.snapshot(snap.filter((x) => x.type === 'internal' && x.kind === 'openai').map((x) => ({ id: x.id, baseUrl: x.baseUrl })));
        const jobs = store.listJobs();
        return json(res, 200, {
          active, settings: manager.settings, models: snap, system: sys,
          jobs: { total: jobs.length, done: jobs.filter((j) => j.status === 'done').length, failed: jobs.filter((j) => j.status === 'failed').length, interrupted: jobs.filter((j) => j.status === 'interrupted').length, running: jobs.filter((j) => j.status === 'running').length },
          recentJobs: jobs.slice(0, 15).map(({ prompt, partial, ...j }) => ({ ...j, keptChars: (partial || '').length })),
          switches: store.tail('switches', 50), errors: store.tail('errors', 30), tasks: store.tail('tasks', 50),
        });
      }
      if (p === '/api/admin/settings' && m === 'PUT') {
        try { return json(res, 200, manager.updateSettings(await body(req))); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/admin/models' && m === 'POST') {
        const b = await body(req);
        try {
          if (!/^[\w-]{1,40}$/.test(b.id || '')) throw new Error('id: letters, digits, - and _ only');
          if (manager.get(b.id)) throw new Error('a model with this id already exists');
          if (!['internal', 'external'].includes(b.type)) throw new Error('type must be internal or external');
          if (!['openai', 'anthropic'].includes(b.kind)) throw new Error('kind must be openai or anthropic');
          if (b.kind === 'openai' && !/^https?:\/\//.test(b.baseUrl || '')) throw new Error('baseUrl must start with http:// or https://');
          const cfg = { id: b.id, label: b.label || b.id, type: b.type, kind: b.kind, baseUrl: b.baseUrl, model: b.model, apiKeyEnv: b.apiKeyEnv || undefined, license: b.license || undefined };
          manager.add(cfg, env);
          store.writeJSON(store.p('models.custom.json'), [...store.readJSON(store.p('models.custom.json'), []), cfg]);
          if (!manager.settings.fallbackOrder.includes(cfg.id)) manager.updateSettings({ fallbackOrder: [...manager.settings.fallbackOrder, cfg.id] });
          await manager.check(cfg.id);
          return json(res, 200, manager.snapshot().find((x) => x.id === cfg.id));
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if ((mm = p.match(/^\/api\/admin\/models\/([\w-]+)\/(check|resume|enable|disable|test|remove)$/)) && m === 'POST') {
        const id = mm[1], act = mm[2];
        const e = manager.get(id); if (!e) return json(res, 404, { error: 'unknown model' });
        if (act === 'check') return json(res, 200, await manager.check(id));
        if (act === 'resume') { manager.resume(id); await manager.check(id); return json(res, 200, { ok: true }); }
        if (act === 'enable' || act === 'disable') { manager.setEnabled(id, act === 'enable'); await manager.check(id); return json(res, 200, { ok: true }); }
        if (act === 'remove') {
          const cust = store.readJSON(store.p('models.custom.json'), []);
          if (!cust.some((c) => c.id === id)) return json(res, 400, { error: 'only models added from the Control Center can be removed here; edit config/models.json for the others' });
          if (manager.settings.defaultModel === id) return json(res, 400, { error: 'choose another default model first' });
          manager.models.delete(id);
          store.writeJSON(store.p('models.custom.json'), cust.filter((c) => c.id !== id));
          manager.updateSettings({ fallbackOrder: manager.settings.fallbackOrder.filter((x) => x !== id), disabled: manager.settings.disabled.filter((x) => x !== id) });
          return json(res, 200, { ok: true });
        }
        if (act === 'test') {
          const b = await body(req);
          // Testing an external model spends a few tokens of credit, so it needs explicit consent.
          if (e.cfg.type === 'external' && !b.allowSpend) return json(res, 400, { error: 'testing an external model uses a few tokens of credit; resend with allowSpend: true' });
          const t0 = Date.now();
          try {
            const r = await e.provider.stream([{ role: 'user', content: String(b.prompt || 'Reply with exactly: OK') }], { maxTokens: 64 });
            manager.markSuccess(id, { ms: Date.now() - t0, usage: r.usage });
            store.append('tasks', { event: 'model_test', model: id, ok: true, ms: Date.now() - t0 });
            return json(res, 200, { ok: true, ms: Date.now() - t0, reply: r.text.slice(0, 500), usage: r.usage });
          } catch (err) {
            store.append('tasks', { event: 'model_test', model: id, ok: false, kind: err.kind, message: String(err.message).slice(0, 300) });
            return json(res, 200, { ok: false, ms: Date.now() - t0, kind: err.kind, message: String(err.message).slice(0, 500) });
          }
        }
      }
      return json(res, 404, { error: 'not found' });
    }

    // ---------- static web app ----------
    if (m === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? 'index.html' : p === '/control' ? 'control.html' : p.slice(1);
      const file = path.resolve(webDir, rel);
      if (!file.startsWith(path.resolve(webDir) + path.sep)) return json(res, 403, { error: 'forbidden' });
      fs.readFile(file, (err, data) => {
        if (err) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
        res.end(data);
      });
      return;
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, e.status || 500, { error: e.message });
      else res.end();
    });
  });
  return { server, store, manager, router, engine, close: () => { manager.stopHealthLoop(); return new Promise((r) => server.close(r)); } };
}

module.exports = { createApp };
