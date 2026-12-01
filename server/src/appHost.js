// Bannaa app host: serves published apps. Designed to run in its own locked-down
// container with READ-ONLY access to data/sites/ only (no database, no secrets,
// no access to the platform). Two listeners:
//   public  :8090  -> apps by Host header (<slug>.<appsDomain> or a verified custom domain)
//   internal:8091  -> /ask?domain=... for Caddy on-demand TLS, /stats, /health (never exposed)
// Isolation of user apps from each other and from the platform:
//   - each app has its own origin (subdomain) on a domain separate from the platform;
//   - Content-Security-Policy "sandbox" gives every page an opaque origin: no cookies,
//     no storage shared with other apps, no access to other origins;
//   - connect-src 'none' and form-action 'none': a page cannot send data anywhere;
//   - nothing runs on the server: files are served as-is, GET/HEAD only.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { RateLimiter } = require('./rateLimit');

const APP_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "sandbox allow-scripts allow-forms allow-modals allow-popups; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

const page = (title, body) => `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:17px/1.6 system-ui,sans-serif;background:#f4f5f7;color:#0f1217;text-align:center;padding:24px}b{font-size:22px;display:block;margin-bottom:6px}small{color:#5b6370}</style></head><body><div>${body}</div></body></html>`;
const PAGES = {
  stopped: page('Stopped', '<b>هذا التطبيق متوقف مؤقتاً</b>This app is temporarily stopped by its owner.<br><small>Bannaa Cloud</small>'),
  suspended: page('Unavailable', '<b>هذا التطبيق غير متاح</b>This app is unavailable.<br><small>Bannaa Cloud</small>'),
  notFound: page('Not found', '<b>لا يوجد تطبيق على هذا العنوان</b>No app is published at this address.<br><small>Bannaa Cloud</small>'),
  limited: page('Slow down', '<b>طلبات كثيرة</b>Too many requests. Try again in a minute.'),
};

/**
 * Serving core shared by the host-name app host and the /apps/{id} path route.
 * serve(req, res, route, ip, pathname) sends one published app (or its status page).
 */
function createSiteServer({ sitesDir, perIpPerMinute = 300 }) {
  const routesFile = path.join(sitesDir, 'routes.json');
  let routes = { hosts: {}, sites: {} }, routesMtime = 0, lastCheck = 0;
  const stats = { started: Date.now(), requests: 0, bySite: {}, errors: 0 };
  const limiter = new RateLimiter();
  const cache = new Map(); // site:rev -> Buffer

  function loadRoutes() {
    if (Date.now() - lastCheck < 1000) return routes;
    lastCheck = Date.now();
    try { const m = fs.statSync(routesFile).mtimeMs; if (m !== routesMtime) { routes = JSON.parse(fs.readFileSync(routesFile, 'utf8')); routes.hosts ||= {}; routes.sites ||= {}; routesMtime = m; } } catch { /* keep last good table */ }
    return routes;
  }
  const send = (res, code, body, extra = {}) => { res.writeHead(code, { ...APP_HEADERS, 'cache-control': 'no-store', ...extra }); res.end(body); };

  function serve(req, res, r, ip, pathname) {
    stats.requests++;
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '', { allow: 'GET, HEAD' });
      if (!r) return send(res, 404, PAGES.notFound);
      if (!limiter.hit(`${ip}:${r.site}`, perIpPerMinute, 60000).ok) return send(res, 429, PAGES.limited, { 'retry-after': '60' });
      const s = (stats.bySite[r.site] ||= { requests: 0, bytes: 0, last: 0 });
      s.requests++; s.last = Date.now();
      if (r.status === 'suspended') return send(res, 451, PAGES.suspended);
      if (r.status !== 'running') return send(res, 503, PAGES.stopped, { 'retry-after': '3600' });
      if (pathname === '/robots.txt') return send(res, 200, 'User-agent: *\nAllow: /\n', { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      if (pathname !== '/' && pathname !== '/index.html') return send(res, 404, PAGES.notFound);
      const key = `${r.site}:${r.rev}`;
      let buf = cache.get(key);
      if (!buf) {
        buf = fs.readFileSync(path.join(sitesDir, String(r.site).replace(/[^a-z0-9]/g, ''), `${Number(r.rev)}.html`));
        cache.set(key, buf); if (cache.size > 500) cache.delete(cache.keys().next().value);
      }
      const etag = `"${key}"`;
      if (req.headers['if-none-match'] === etag) return send(res, 304, '', { etag, 'cache-control': 'public, max-age=60' });
      s.bytes += buf.length;
      res.writeHead(200, { ...APP_HEADERS, etag, 'cache-control': 'public, max-age=60', 'content-length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
    } catch (e) { stats.errors++; send(res, 500, page('Error', '<b>خطأ</b>Something went wrong.')); }
  }
  return { serve, send, stats, loadRoutes };
}

/**
 * Path mode for single-port hosts (e.g. Render): /apps/{id} on the platform's own address.
 * The id is checked strictly (letters and digits only) before anything touches the disk,
 * so "..", "/", "%2e" and similar path tricks never reach the file system.
 * The page still gets the sandbox CSP: an opaque origin, no access to platform cookies or APIs.
 */
function createPathHost({ sitesDir, perIpPerMinute = 300 }) {
  const core = createSiteServer({ sitesDir, perIpPerMinute });
  const RE = /^\/apps\/([^/]*)(\/.*)?$/;
  function handle(req, res, ip) {
    const raw = String(req.url || '').split('?')[0];
    const m = raw.match(RE);
    const id = m ? m[1] : '';
    if (!m) return core.send(res, 404, PAGES.notFound);
    // Like Python's str.isalnum() on ASCII: anything else is refused before the disk is touched.
    if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return core.send(res, 400, page('Invalid App ID', '<b>معرّف التطبيق غير صالح</b>Invalid App ID'));
    const r = core.loadRoutes().sites[id.toLowerCase()];
    // /apps/{id} and /apps/{id}/ both serve the app
    return core.serve(req, res, r ? { site: id.toLowerCase(), rev: r.rev, status: r.status } : null, ip, m[2] === undefined ? '/' : m[2]);
  }
  return { handle, stats: core.stats, loadRoutes: core.loadRoutes };
}

function createAppHost({ sitesDir, perIpPerMinute = 300 }) {
  const core = createSiteServer({ sitesDir, perIpPerMinute });
  const { stats, loadRoutes } = core;
  const hostOf = (req) => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  const server = http.createServer((req, res) => {
    const r = loadRoutes().hosts[hostOf(req)];
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { pathname = '/x'; }
    core.serve(req, res, r, req.socket.remoteAddress || '?', pathname);
  });

  // Internal listener: never published to the internet (compose keeps it on the private network).
  const internal = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/health') return json(200, { ok: true, routes: Object.keys(loadRoutes().hosts).length });
    if (url.pathname === '/stats') return json(200, stats);
    if (url.pathname === '/ask') {
      // Caddy asks before issuing a certificate: only hosts we serve get one.
      const d = String(url.searchParams.get('domain') || '').toLowerCase();
      return json(loadRoutes().hosts[d] ? 200 : 404, { domain: d });
    }
    json(404, {});
  });
  return { server, internal, stats, loadRoutes };
}

module.exports = { createAppHost, createPathHost, createSiteServer, APP_HEADERS };
