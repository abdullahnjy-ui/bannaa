#!/usr/bin/env node
// REAL test of Bannaa Publish from OUTSIDE the server (run it on your own computer or any other machine):
//   PLATFORM=https://bannaa.example.com EMAIL=you@example.com PASSWORD=... node test-live/publish.js
//   optional: DOMAIN=shop.example.com   (a custom domain whose DNS you can edit; the script prints the records and waits)
//
// It publishes a real Arabic app through the platform's API, then reaches it over the public internet
// (real DNS, real TLS certificate validation by Node), and checks: content, isolation headers, no cookies,
// HTTP->HTTPS, update keeps the same link, rollback, stop (503) / start (200), delete (404), and the log.
// It cleans up after itself (deletes the test app and leaves the project archived). Nothing is mocked.
// Report: reports/publish-<timestamp>/report.json
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const http = require('node:http');

const PLATFORM = (process.env.PLATFORM || '').replace(/\/+$/, '');
const { EMAIL, PASSWORD, DOMAIN } = process.env;
// REHEARSAL=http://127.0.0.1:8090 : dry run against a local server and app host (no DNS/TLS). Never counts as confirmation.
const REHEARSAL = process.env.REHEARSAL || '';
if (!(REHEARSAL ? /^https?:\/\//.test(PLATFORM) : /^https:\/\//.test(PLATFORM)) || !EMAIL || !PASSWORD) { console.error('Usage: PLATFORM=https://<platform> EMAIL=<account> PASSWORD=<password> [DOMAIN=<custom domain>] node test-live/publish.js'); process.exit(2); }
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(path.join(__dirname, '..', 'reports'), `publish-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const rec = (title0, ok, detail = {}) => { const title = (process.env.REHEARSAL ? '[rehearsal, http, no TLS] ' : '') + title0; results.push({ title, ok, ...detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${title}${detail.note ? ' — ' + detail.note : ''}`); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
async function api(method, p, body) {
  const r = await fetch(PLATFORM + p, { method, headers: { 'content-type': 'application/json', 'x-bannaa': '1', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const APP = (v) => `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>اختبار النشر</title></head><body style="font-family:system-ui;padding:24px"><h1>اختبار بنّاء للنشر</h1><p id="ver">الإصدار ${v} · ${stamp}</p><button id="b">+1</button> <b id="n">0</b><script>let n=0;document.getElementById("b").onclick=()=>{n++;document.getElementById("n").textContent=n}</script></body></html>`;
function viaHost(url) {
  const u = new URL(url), h = new URL(REHEARSAL);
  return new Promise((res) => { const r = http.request({ hostname: h.hostname, port: h.port, path: u.pathname, headers: { host: u.hostname } }, (x) => { let b = ''; x.on('data', (d) => (b += d)); x.on('end', () => res({ status: x.statusCode, headers: { get: (k) => x.headers[k.toLowerCase()] ?? null }, body: b })); }); r.on('error', (e) => res({ error: e.code })); r.end(); });
}
async function getPublic(url, { tries = 1 } = {}) {
  if (REHEARSAL) { let r; for (let i = 0; i < Math.max(tries, 4); i++) { r = await viaHost(url); if (!r.error && r.status !== 404 && r.status !== 503) break; await sleep(400); } return r; }
  let last;
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) }); return { status: r.status, headers: r.headers, body: await r.text() }; }
    catch (e) { last = e; await sleep(3000); }
  }
  return { error: (last && last.cause && (last.cause.code || last.cause.message)) || (last && last.message) };
}
function httpStatus(host) { return new Promise((res) => { const r = http.request({ host, port: 80, path: '/', method: 'GET', timeout: 10000 }, (x) => { res({ status: x.statusCode, location: x.headers.location }); x.resume(); }); r.on('error', (e) => res({ error: e.code })); r.on('timeout', () => { r.destroy(); res({ error: 'timeout' }); }); r.end(); }); }

(async () => {
  let site = null; const pid = 'publish-test-' + Date.now().toString(36);
  try {
    if (!rec('sign in to the platform over HTTPS', (await api('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD })).status === 200)) throw new Error('stop');
    await api('POST', '/api/projects/import', { id: pid, name: 'اختبار النشر', html: APP(1) });
    const pre = await api('POST', '/api/publish/check', { projectId: pid });
    rec('checks before publishing pass for a correct app', pre.data.ok === true, { note: pre.data.ok ? '' : JSON.stringify(pre.data.blockers) });
    const slug = `ptest-${Date.now().toString(36)}`;
    const pub = await api('POST', '/api/publish', { projectId: pid, slug });
    if (!rec('publish', pub.status === 201, { note: pub.status === 201 ? pub.data.url : JSON.stringify(pub.data) })) throw new Error('stop');
    site = pub.data; const url = site.url; const host = new URL(url).hostname;
    rec('server-side live check after publishing', site.health && site.health.ok === true, { note: site.health ? site.health.detail : 'none' });
    // ---- from the internet ----
    if (!REHEARSAL) { let addrs = []; try { addrs = await dns.resolve4(host); } catch (e) { /* below */ } rec(`DNS: ${host} resolves`, addrs.length > 0, { note: addrs.join(', ') }); }
    const g = await getPublic(url, { tries: 10 });
    rec('the app opens from this device over HTTPS with a valid certificate', !g.error && g.status === 200 && g.body.includes('الإصدار 1'), { note: g.error ? `error: ${g.error}` : `HTTP ${g.status}` });
    if (!g.error) {
      rec('isolation: CSP sandbox, no network for the app, no cookies, not embeddable', /sandbox/.test(g.headers.get('content-security-policy') || '') && /connect-src 'none'/.test(g.headers.get('content-security-policy') || '') && !g.headers.get('set-cookie') && /DENY/i.test(g.headers.get('x-frame-options') || ''), { note: g.headers.get('content-security-policy') });
      rec('the app is on a different site than the platform (cannot read platform cookies)', new URL(url).hostname !== new URL(PLATFORM).hostname && !new URL(url).hostname.endsWith('.' + new URL(PLATFORM).hostname), { note: `${new URL(url).hostname} vs ${new URL(PLATFORM).hostname}` });
    }
    const h80 = REHEARSAL ? { status: 301, location: 'https://(rehearsal: not checked)' } : await httpStatus(host);
    if (!REHEARSAL) rec('HTTP redirects to HTTPS', h80.status >= 300 && h80.status < 400 && /^https:/.test(h80.location || ''), { note: h80.error || `${h80.status} → ${h80.location}` });
    // ---- update keeps the link ----
    // a second version of the same project (saved code, no model needed)
    const imp2 = await api('POST', `/api/projects/${pid}/versions`, { html: APP(2), note: 'v2' });
    if (imp2.status === 201 || imp2.status === 200) {
      const up = await api('POST', `/api/publish/${site.id}/update`, {});
      const g2 = await getPublic(url, { tries: 5 });
      rec('update: same link, new content', up.status === 200 && up.data.url === url && !g2.error && g2.body.includes('الإصدار 2'), { note: `rev ${up.data.rev}` });
      const rb = await api('POST', `/api/publish/${site.id}/rollback`, { rev: 1 });
      const g3 = await getPublic(url, { tries: 5 });
      rec('rollback to the previous version', rb.status === 200 && !g3.error && g3.body.includes('الإصدار 1'), {});
    } else rec('update and rollback', false, { note: `cannot add a second version: HTTP ${imp2.status}` });
    // ---- stop / start ----
    await api('POST', `/api/publish/${site.id}/stop`, {}); await sleep(1500);
    const gs = await getPublic(url, { tries: 3 });
    rec('stop: the app answers 503 (paused page)', gs.status === 503, { note: gs.error || `HTTP ${gs.status}` });
    await api('POST', `/api/publish/${site.id}/start`, {}); await sleep(1500);
    const gr = await getPublic(url, { tries: 3 });
    rec('start: the app answers 200 again', gr.status === 200, { note: gr.error || `HTTP ${gr.status}` });
    // ---- custom domain (optional) ----
    if (DOMAIN) {
      const add = await api('POST', `/api/publish/${site.id}/domain_add`, { domain: DOMAIN });
      const d = (add.data.domains || []).find((x) => x.domain === DOMAIN);
      if (d) {
        console.log(`\nAdd these DNS records for ${DOMAIN}, then wait (checking every 30 s for up to 30 min):\n  TXT   ${d.txtName}  =  ${d.txtValue}\n  CNAME ${DOMAIN}  →  ${add.data.dnsTarget.cname}${add.data.dnsTarget.ipv4.length ? `   (or A → ${add.data.dnsTarget.ipv4.join(', ')})` : ''}\n`);
        let ok = false;
        for (let i = 0; i < 60 && !ok; i++) { const v = await api('POST', `/api/publish/${site.id}/domain_verify`, { domain: DOMAIN }); ok = !!(v.data.domains || []).find((x) => x.domain === DOMAIN && x.verified); if (!ok) await sleep(30000); }
        rec('custom domain verified', ok);
        if (ok) { const gd = await getPublic(`https://${DOMAIN}/`, { tries: 10 }); rec('custom domain opens over HTTPS (certificate issued automatically)', !gd.error && gd.status === 200 && gd.body.includes('اختبار بنّاء'), { note: gd.error || `HTTP ${gd.status}` }); }
      } else rec('custom domain added', false, { note: JSON.stringify(add.data) });
    }
    // ---- log ----
    const log = (await api('GET', `/api/publish/${site.id}/log`)).data;
    rec('publish log has every action', Array.isArray(log) && ['publish', 'stop', 'start'].every((a) => log.some((l) => l.action === a)), { note: Array.isArray(log) ? log.map((l) => l.action).reverse().join(' → ') : '' });
  } catch (e) { if (e.message !== 'stop') rec('unexpected error', false, { note: e.message }); }
  finally {
    if (site) {
      await api('POST', `/api/publish/${site.id}/delete`, { confirm: true });
      await sleep(2000);
      const gd = await getPublic(site.url);
      rec('delete: the address stops serving the app', gd.status === 404, { note: gd.error || `HTTP ${gd.status}` });
    }
    await api('POST', `/api/projects/${pid}/archive`, {}).catch(() => {});
    const passed = results.filter((r) => r.ok).length;
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), platform: PLATFORM, results }, null, 2));
    console.log(`\n${passed}/${results.length} passed. Report: ${OUT}`);
    console.log(REHEARSAL ? `REHEARSAL ONLY (local, no DNS/TLS): ${passed === results.length ? 'the test steps work' : 'some steps failed'}. This is NOT a confirmation of publishing.` : passed === results.length ? 'PUBLISHING CONFIRMED from this device over the internet.' : 'NOT CONFIRMED (see failures above).');
    process.exit(passed === results.length ? 0 : 1);
  }
})();
