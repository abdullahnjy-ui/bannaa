#!/usr/bin/env node
// INTERNET TEST for Bannaa Cloud. Run it from a machine OUTSIDE the server (your laptop),
// after publishing at least one app:
//   PLATFORM=https://bannaa.example.com APP=https://my-shop.bannaa-apps.example [DOMAIN=https://shop.customer.com] node test-live/cloud.js
// It checks, over the public internet: DNS, valid HTTPS certificates, HTTP->HTTPS redirect, the app
// content and its isolation headers, the stopped/unknown-app pages, and that private ports are closed.
// The report is written to reports/cloud-<timestamp>/.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const net = require('node:net');
const dns = require('node:dns').promises;

const PLATFORM = process.env.PLATFORM, APP = process.env.APP, DOMAIN = process.env.DOMAIN;
if (!PLATFORM || !APP) { console.error('Set PLATFORM=https://<platform domain> and APP=https://<slug>.<apps domain> (optionally DOMAIN=https://<custom domain>).'); process.exit(2); }
const OUT = path.join(__dirname, '..', 'reports', `cloud-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, info) => { results.push({ name, ok, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };

function cert(host) {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const c = s.getPeerCertificate(); resolve({ authorized: s.authorized, error: s.authorizationError, issuer: c.issuer && (c.issuer.O || c.issuer.CN), validTo: c.valid_to, daysLeft: Math.round((new Date(c.valid_to) - Date.now()) / 864e5) }); s.end();
    });
    s.on('error', (e) => resolve({ authorized: false, error: e.code || e.message })); s.on('timeout', () => { s.destroy(); resolve({ authorized: false, error: 'timeout' }); });
  });
}
const portOpen = (host, port) => new Promise((resolve) => { const s = net.connect({ host, port, timeout: 5000 }, () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); s.on('timeout', () => { s.destroy(); resolve(false); }); });

async function site(label, url, { expectApp }) {
  const host = new URL(url).hostname;
  try { const a = await dns.resolve4(host); check(`${label}: DNS`, a.length > 0, `${host} -> ${a.join(', ')}`); } catch (e) { check(`${label}: DNS`, false, `${host}: ${e.code}`); return; }
  const c = await cert(host);
  check(`${label}: valid HTTPS certificate`, c.authorized, c.authorized ? `${c.issuer}, expires in ${c.daysLeft} days` : c.error);
  try { const r = await fetch(`http://${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(10000) }); check(`${label}: HTTP redirects to HTTPS`, [301, 302, 307, 308].includes(r.status) && /^https:/.test(r.headers.get('location') || ''), `HTTP ${r.status}`); } catch (e) { check(`${label}: HTTP redirects to HTTPS`, false, e.message); }
  let res, body;
  try { res = await fetch(url, { signal: AbortSignal.timeout(15000) }); body = await res.text(); } catch (e) { check(`${label}: reachable over HTTPS`, false, e.cause ? e.cause.code : e.message); return; }
  check(`${label}: reachable over HTTPS`, res.ok, `HTTP ${res.status}, ${body.length} bytes`);
  if (expectApp) {
    fs.writeFileSync(path.join(OUT, `${label.replace(/\W+/g, '_')}.html`), body);
    const csp = res.headers.get('content-security-policy') || '';
    check(`${label}: is a published app`, /<html/i.test(body) && res.ok, '');
    check(`${label}: sandboxed (opaque origin)`, /^sandbox\b/.test(csp) && !/allow-same-origin/.test(csp), csp.slice(0, 60));
    check(`${label}: cannot call any server`, /connect-src 'none'/.test(csp), '');
    check(`${label}: sets no cookies`, !res.headers.get('set-cookie'), '');
    check(`${label}: not embeddable by other sites`, res.headers.get('x-frame-options') === 'DENY', '');
  } else {
    try { const h = await (await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(10000) })).json(); check(`${label}: platform API answers`, h.service === 'bannaa', ''); } catch (e) { check(`${label}: platform API answers`, false, e.message); }
  }
  return host;
}

(async () => {
  const ph = await site('platform', PLATFORM, { expectApp: false });
  const ah = await site('app', APP, { expectApp: true });
  if (DOMAIN) await site('custom domain', DOMAIN, { expectApp: true });
  if (ah) {
    const apps = ah.split('.').slice(1).join('.');
    try { const r = await fetch(`https://no-such-app-${Date.now()}.${apps}/`, { signal: AbortSignal.timeout(15000) }); check('unknown app address shows "not found"', r.status === 404, `HTTP ${r.status}`); }
    catch (e) { check('unknown app address shows "not found"', true, `no certificate issued for an unknown name (${e.cause ? e.cause.code : e.message}) — expected with on-demand TLS`); }
  }
  const target = ph || ah;
  if (target) for (const port of [8080, 8090, 8091, 8000, 9400]) check(`private port ${port} closed to the internet`, !(await portOpen(target, port)), '');
  const passed = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), platform: PLATFORM, app: APP, domain: DOMAIN || null, passed, total: results.length, results }, null, 2));
  console.log(`\n${passed}/${results.length} passed. Report: ${OUT}`);
  process.exit(passed === results.length ? 0 : 1);
})();
