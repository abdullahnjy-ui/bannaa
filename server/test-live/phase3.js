#!/usr/bin/env node
// PHASE 3 LIVE TESTS: real builds on the REAL internal model served by vLLM.
// Run on (or next to) the GPU server once vLLM reports the model loaded:
//
//   VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-Coder-Next-FP8 [VLLM_API_KEY=...] npm run test:phase3
//
// No external credit is spent: the "external" model in tests 6 and 7 is either the real Anthropic API
// called with a deliberately INVALID key (it rejects the request before any generation, so nothing is
// billed) or an unreachable address. Every result, generated app, screenshot and GPU reading is saved in
// reports/phase3-<timestamp>/. If Playwright is installed, each app is also opened in headless Chromium
// and its JavaScript errors are counted; otherwise that check is reported as "skipped", never as passed.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { Client } = require('../test/client');
const system = require('../src/system');

const VLLM_URL = process.env.VLLM_URL;
const VLLM_MODEL = process.env.VLLM_MODEL;
if (!VLLM_URL || !VLLM_MODEL) {
  console.error('Set VLLM_URL (e.g. http://localhost:8000/v1) and VLLM_MODEL (the served model name).');
  process.exit(2);
}
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean).map(Number);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(process.env.REPORT_DIR || path.join(__dirname, '..', 'reports'), `phase3-${stamp}`);
fs.mkdirSync(path.join(OUT, 'apps'), { recursive: true });

let browser = null;
async function getBrowser() {
  if (browser !== null) return browser;
  try { const { chromium } = require('playwright'); browser = await chromium.launch(); } catch { browser = false; }
  return browser;
}
/** Open the generated app in headless Chromium: real runtime errors, interactive elements, screenshot. */
async function runInBrowser(html, name) {
  const b = await getBrowser();
  if (!b) return { ran: false, reason: 'playwright not installed (npm i playwright && npx playwright install chromium)' };
  const page = await b.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.setContent(html, { waitUntil: 'load', timeout: 30000 }).catch((e) => errors.push('load: ' + e.message));
  await page.waitForTimeout(800);
  // click every button once to surface handler errors
  const buttons = await page.$$('button');
  for (const btn of buttons.slice(0, 25)) { await btn.click({ timeout: 1000 }).catch(() => {}); await page.waitForTimeout(60); }
  const counts = await page.evaluate(() => ({ buttons: document.querySelectorAll('button').length, inputs: document.querySelectorAll('input,select,textarea').length, dir: document.documentElement.dir || document.body.dir || '', lang: document.documentElement.lang || '', textLen: document.body.innerText.length }));
  const shot = path.join(OUT, 'apps', `${name}.png`);
  await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
  await page.close();
  return { ran: true, errors, ...counts, screenshot: path.relative(OUT, shot) };
}

const arabicChars = (s) => (s.match(/[؀-ۿ]/g) || []).length;
const complete = (h) => /<!DOCTYPE html/i.test(h) && /<\/html>\s*$/i.test(h.trim());
const results = [];
function record(n, name, ok, info) {
  results.push({ n, name, ok, ...info });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}. ${name}  ${info.summary || ''}`);
}

async function boot({ externalBaseUrl, externalKey }) {
  const models = [];
  if (externalBaseUrl) models.push({ id: 'external', label: 'External (test, no credit)', type: 'external', kind: 'anthropic', baseUrl: externalBaseUrl, model: 'claude-sonnet-5-5', apiKeyEnv: 'P3_EXT_KEY' });
  models.push({ id: 'internal', label: `Internal: ${VLLM_MODEL}`, type: 'internal', kind: 'openai', baseUrl: VLLM_URL, model: VLLM_MODEL, apiKeyEnv: process.env.VLLM_API_KEY ? 'VLLM_API_KEY' : undefined, maxTokens: +(process.env.MAX_TOKENS || 16000), timeoutMs: 1800000 });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bannaa-p3-'));
  const app = createApp({ models, dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), healthLoop: false, env: { ...process.env, P3_EXT_KEY: externalKey || '' }, bootstrapAdmin: { email: 'admin@p3.test', password: 'Admin12345', name: 'Admin' } });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const c = new Client(`http://127.0.0.1:${app.server.address().port}`);
  await c.signup(`tester${Date.now()}@p3.test`, 'Tester12345', 'Tester');
  return { app, c, dataDir };
}

async function build(c, body, { cancelAfterChars } = {}) {
  const t0 = Date.now();
  if (!cancelAfterChars) {
    const r = await c.post('/api/build', body);
    const ev = Array.isArray(r.data) ? r.data : [];
    return { status: r.status, ev, done: ev.find((e) => e.type === 'done'), err: ev.find((e) => e.type === 'error') || (r.status !== 200 ? r.data : null), ms: Date.now() - t0 };
  }
  // stream manually so we can stop mid-build like a real outage / user stop
  const res = await fetch(c.base + '/api/build', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bannaa': '1', cookie: c.cookie }, body: JSON.stringify(body) });
  const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = '', jobId = null, chars = 0; const ev = [];
  for (;;) {
    const x = await rd.read(); if (x.done) break;
    buf += dec.decode(x.value, { stream: true }); let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const blk = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!blk.startsWith('data: ')) continue;
      const e = JSON.parse(blk.slice(6)); ev.push(e);
      if (e.type === 'job') jobId = e.jobId;
      if (e.type === 'text') chars = e.text.length;
      if (chars >= cancelAfterChars && jobId) { await c.post(`/api/jobs/${jobId}/cancel`); }
    }
  }
  return { ev, jobId, chars, ms: Date.now() - t0 };
}

(async () => {
  const gpuBefore = await system.gpu();
  const vBefore = await system.vllmMetrics(VLLM_URL);
  console.log(`Report folder: ${OUT}`);
  console.log(`GPU: ${gpuBefore.available ? gpuBefore.gpus.map((g) => `${g.name} ${g.memUsedMB}/${g.memTotalMB} MB`).join('; ') : gpuBefore.reason}`);

  // ---- preliminary: the model really answers (not a stand-in) ----
  const { app, c } = await boot({});
  const health = await app.manager.check('internal');
  const pre = { vllmUp: health.status === 'up', loaded: health.loaded, message: health.message };
  if (!pre.vllmUp) {
    record(0, 'vLLM reachable and model loaded', false, { summary: health.message });
    return finish();
  }
  const t0 = Date.now();
  const probe = await app.manager.get('internal').provider.stream([{ role: 'user', content: 'What is 17*23? Reply with the number only.' }], { maxTokens: 20 });
  pre.probe = { reply: probe.text.trim().slice(0, 50), ms: Date.now() - t0, timing: probe.timing, correct: /391/.test(probe.text) };
  record(0, 'Real model answers (17×23)', pre.probe.correct, { summary: `reply="${pre.probe.reply}" in ${pre.probe.ms} ms` });

  const want = (n) => !ONLY.length || ONLY.includes(n);
  const saveApp = (name, html) => { fs.writeFileSync(path.join(OUT, 'apps', `${name}.html`), html); return `apps/${name}.html`; };

  // ---- 1. Arabic app ----
  let arProject = null, arHtml = null;
  if (want(1) || want(4)) {
    const req = 'تطبيق متكامل لإدارة مواعيد عيادة أسنان: قائمة المواعيد اليوم، نموذج لإضافة موعد (اسم المريض، الجوال، الخدمة، الوقت) مع التحقق من المدخلات، تعديل الموعد وإلغاؤه بنافذة تأكيد داخل الصفحة، بحث وتصفية حسب الحالة، وإحصاءات في الأعلى. الواجهة بالعربية.';
    const r = await build(c, { project: { id: 'p3-ar', name: 'عيادة', base: req }, request: req, lang: 'ar' });
    if (r.done) {
      arProject = 'p3-ar'; arHtml = r.done.html;
      const b = await runInBrowser(arHtml, '1-arabic-app');
      const rtl = /dir\s*=\s*["']rtl["']/i.test(arHtml);
      const ok = complete(arHtml) && rtl && arabicChars(arHtml) > 150 && (!b.ran || b.errors.length === 0);
      record(1, 'Arabic app built on the internal model', ok, { summary: `${(r.ms / 1000).toFixed(0)} s, ${arHtml.length} chars, ${r.done.timing ? r.done.timing.tokensPerSec + ' tok/s' : ''}, rtl=${rtl}, arabic chars=${arabicChars(arHtml)}, browser=${b.ran ? b.errors.length + ' JS errors, ' + b.buttons + ' buttons, ' + b.inputs + ' inputs' : 'skipped'}`, model: r.done.model, timing: r.done.timing, file: saveApp('1-arabic-app', arHtml), browser: b });
    } else record(1, 'Arabic app built on the internal model', false, { summary: JSON.stringify(r.err).slice(0, 300) });
  }

  // ---- 2. English website ----
  if (want(2)) {
    const req = 'A complete marketing website for "Nakhla Coffee Roasters": sticky header with navigation, hero, our story, product grid of 6 coffees with prices and an add-to-cart counter, brewing guide tabs, testimonials marked as sample content, FAQ accordion, contact form with validation, footer. English, left-to-right.';
    const r = await build(c, { project: { id: 'p3-en', name: 'Nakhla', base: req }, request: req, lang: 'en' });
    if (r.done) {
      const h = r.done.html; const b = await runInBrowser(h, '2-english-site');
      const sections = (h.match(/<section\b/gi) || []).length + (h.match(/<h2\b/gi) || []).length;
      const ltr = !/dir\s*=\s*["']rtl["']/i.test(h);
      const ok = complete(h) && ltr && sections >= 4 && (!b.ran || b.errors.length === 0);
      record(2, 'English website built on the internal model', ok, { summary: `${(r.ms / 1000).toFixed(0)} s, ${h.length} chars, ${r.done.timing ? r.done.timing.tokensPerSec + ' tok/s' : ''}, sections/h2=${sections}, browser=${b.ran ? b.errors.length + ' JS errors' : 'skipped'}`, model: r.done.model, timing: r.done.timing, file: saveApp('2-english-site', h), browser: b });
    } else record(2, 'English website built on the internal model', false, { summary: JSON.stringify(r.err).slice(0, 300) });
  }

  // ---- 3. Fix a real bug ----
  if (want(3)) {
    const broken = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>فاتورة</title></head><body>
<h1>حاسبة الفاتورة</h1><input id="price" type="number" value="100"><input id="qty" type="number" value="2">
<button id="calc">احسب</button><p>الإجمالي: <span id="total"></span></p>
<script>
document.getElementById('total').textContent = calcTotal(100, 2);
document.getElementById('calc').addEventListener('click', function () {
  const p = +document.getElementById('price').value, q = +document.getElementById('qty').value;
  document.getElementById('totl').textContent = (p * q * 1.15).toFixed(2);
});
<\/script></body></html>`.replace('<\\/script>', '</script>');
    const before = await runInBrowser(broken, '3-before-fix');
    const imp = await c.post('/api/projects/import', { id: 'p3-fix', name: 'فاتورة', base: 'حاسبة فاتورة مع ضريبة 15%', html: broken });
    const errText = before.ran && before.errors.length ? before.errors.join('\n') : 'ReferenceError: calcTotal is not defined (line 1)\nTypeError: Cannot set properties of null (setting \'textContent\') when clicking #calc';
    const r = await build(c, { project: { id: imp.data.id }, request: errText, isFix: true, lang: 'ar' });
    if (r.done) {
      const b = await runInBrowser(r.done.html, '3-after-fix');
      const keeps = /id=["']price["']/.test(r.done.html) && /id=["']calc["']/.test(r.done.html);
      const ok = complete(r.done.html) && keeps && (b.ran ? b.errors.length === 0 : !/calcTotal\(100/.test(r.done.html));
      record(3, 'Fix runtime errors', ok, { summary: `before: ${before.ran ? before.errors.length + ' errors' : 'browser skipped'}; after: ${b.ran ? b.errors.length + ' errors' : 'browser skipped (static check)'}; kept inputs=${keeps}`, model: r.done.model, file: saveApp('3-after-fix', r.done.html), before, browser: b });
    } else record(3, 'Fix runtime errors', false, { summary: JSON.stringify(r.err).slice(0, 300) });
  }

  // ---- 4. Modify an existing project ----
  if (want(4)) {
    if (!arProject) record(4, 'Modify an existing project', false, { summary: 'skipped: test 1 produced no project' });
    else {
      const req = 'أضف زراً للتبديل بين الوضع الفاتح والداكن، وأضف قسماً للأسئلة الشائعة يحتوي على 4 أسئلة قابلة للطي. حافظ على كل الوظائف الحالية.';
      const r = await build(c, { project: { id: arProject }, request: req, lang: 'ar' });
      if (r.done) {
        const h = r.done.html; const b = await runInBrowser(h, '4-modified');
        const dark = /dark|داكن|ليلي/i.test(h), faq = /الأسئلة الشائعة|faq/i.test(h);
        const kept = /موعد/.test(h) && /<form\b|<input\b/i.test(h);
        const ok = complete(h) && dark && faq && kept && r.done.version === 2 && (!b.ran || b.errors.length === 0);
        record(4, 'Modify an existing project', ok, { summary: `version ${r.done.version}, dark toggle=${dark}, FAQ=${faq}, kept appointments+form=${kept}, browser=${b.ran ? b.errors.length + ' JS errors' : 'skipped'}`, model: r.done.model, file: saveApp('4-modified', h), browser: b });
      } else record(4, 'Modify an existing project', false, { summary: JSON.stringify(r.err).slice(0, 300) });
    }
  }

  // ---- 5. Resume an interrupted build ----
  if (want(5)) {
    const req = 'تطبيق قائمة مهام بسيط مع إضافة وحذف وتعليم المهمة كمنجزة وعدّاد للمهام.';
    const stop = await build(c, { project: { id: 'p3-resume', base: req }, request: req, lang: 'ar' }, { cancelAfterChars: 600 });
    const job = (await c.get(`/api/jobs/${stop.jobId}`)).data;
    const r = await c.post(`/api/jobs/${stop.jobId}/resume`);
    const done = Array.isArray(r.data) && r.data.find((e) => e.type === 'done');
    const resumedFrom = Array.isArray(r.data) && (r.data.find((e) => e.type === 'job') || {}).resumedFrom;
    const ok = job.status === 'interrupted' && job.keptChars >= 400 && !!done && complete(done.html) && resumedFrom >= 400;
    record(5, 'Resume an interrupted build from its checkpoint', ok, { summary: `stopped at ${stop.chars} chars → status=${job.status}, kept=${job.keptChars}, resumed from ${resumedFrom}, finished=${!!done}`, file: done ? saveApp('5-resumed', done.html) : null });
  }
  await app.close();

  // ---- 6. External -> internal switch (real API, invalid key: rejected before generation, no credit) ----
  if (want(6)) {
    const s6 = await boot({ externalBaseUrl: process.env.EXTERNAL_URL || 'https://api.anthropic.com', externalKey: 'sk-ant-invalid-key-for-bannaa-failover-test' });
    const req = 'Simple unit converter app (length, weight, temperature) with live results.';
    const r = await build(s6.c, { project: { id: 'p3-switch', base: req }, request: req, lang: 'en' });
    const sw = r.ev.find((e) => e.type === 'switch');
    const ok = !!r.done && r.done.model.id === 'internal' && !!sw && sw.from === 'external';
    record(6, 'Switch from external to internal', ok, { summary: `external rejected with "${sw ? sw.reason : '?'}" (${sw ? String(sw.message).slice(0, 80) : ''}) → built on ${r.done ? r.done.model.label : 'nothing'}`, switch: sw || null });
    await s6.app.close();
  }

  // ---- 7. External outage: platform keeps working ----
  if (want(7)) {
    const s7 = await boot({ externalBaseUrl: 'http://127.0.0.1:9', externalKey: 'unused' });
    const a = await build(s7.c, { project: { id: 'p3-out-1' }, request: 'A countdown timer app with start, pause and reset.', lang: 'en' });
    const b2 = await build(s7.c, { project: { id: 'p3-out-2' }, request: 'تطبيق آلة حاسبة بسيطة.', lang: 'ar' });
    const sw1 = a.ev.filter((e) => e.type === 'switch').length, sw2 = b2.ev.filter((e) => e.type === 'switch').length;
    const ok = !!a.done && !!b2.done && a.done.model.id === 'internal' && b2.done.model.id === 'internal' && sw1 === 1 && sw2 === 0;
    record(7, 'Platform keeps building while the external service is down', ok, { summary: `build 1: ${a.done ? 'ok' : 'failed'} (switched ${sw1}×); build 2: ${b2.done ? 'ok' : 'failed'} (switched ${sw2}× — external skipped during cooldown)` });
    await s7.app.close();
  }
  finish();

  async function finish() {
    const gpuAfter = await system.gpu();
    const vAfter = await system.vllmMetrics(VLLM_URL);
    const report = {
      at: new Date().toISOString(), host: os.hostname(), vllmUrl: VLLM_URL, model: VLLM_MODEL,
      preliminary: pre, gpuBefore, gpuAfter, vllmBefore: vBefore, vllmAfter: vAfter,
      passed: results.filter((r) => r.ok).length, total: results.length, results,
      note: 'Tests 6/7 use an invalid API key / unreachable address for the external model, so no external credit is spent.',
    };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    const md = [`# تقرير اختبارات المرحلة الثالثة`, '', `- الوقت: ${report.at}`, `- الخادم: ${report.host}`, `- النموذج: \`${VLLM_MODEL}\` على \`${VLLM_URL}\``,
      `- GPU: ${gpuBefore.available ? gpuBefore.gpus.map((g) => `${g.name} (${(g.memTotalMB / 1024).toFixed(0)} GB)`).join('، ') : 'غير مرئي من هذا الجهاز: ' + gpuBefore.reason}`,
      `- النتيجة: **${report.passed} / ${report.total}**`, '', '| # | الاختبار | النتيجة | التفاصيل |', '|---|---|---|---|',
      ...results.map((r) => `| ${r.n} | ${r.name} | ${r.ok ? 'نجح' : 'فشل'} | ${(r.summary || '').replace(/\|/g, '/')} |`), '',
      'التطبيقات المولّدة ولقطاتها في مجلد `apps/`. افتحها في المتصفح للحكم على جودتها.'].join('\n');
    fs.writeFileSync(path.join(OUT, 'report.md'), md);
    if (browser) await browser.close();
    console.log(`\n${report.passed}/${report.total} passed. Report: ${path.join(OUT, 'report.md')}`);
    process.exit(report.total && report.passed === report.total ? 0 : 1);
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
