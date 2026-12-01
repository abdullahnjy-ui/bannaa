// Real quality test for any OpenAI-compatible model: three tasks whose answers are
// checked mechanically (code is executed against test cases in an isolated child
// process; JSON is parsed; HTML is inspected). No judgement by another model.
'use strict';
const { spawn } = require('node:child_process');

const TASKS = [
  {
    id: 'code', title: 'JavaScript function (executed against 6 test cases)',
    prompt: 'Write a JavaScript function named slugify(text) that lowercases the text, trims it, replaces every run of characters that are not a-z or 0-9 with a single hyphen, and removes leading and trailing hyphens. Return ONLY the function code, no explanation.',
    cases: [['Hello World', 'hello-world'], ['  Bannaa  Platform!! ', 'bannaa-platform'], ['a--b__c', 'a-b-c'], ['---', ''], ['Já 2026', 'j-2026'], ['MiXeD Case 42', 'mixed-case-42']],
  },
  {
    id: 'arabic', title: 'Understand an Arabic request (JSON analysis)',
    prompt: 'حلّل الطلب التالي وأعد JSON فقط بهذا الشكل بلا أي نص آخر: {"type": "...", "features": ["...", "..."], "language": "ar"}. اكتب الميزات بالعربية، ولا تقل عن 4 ميزات.\nالطلب: أريد تطبيقاً لمحل ورد يعرض الباقات بأسعارها، ويستقبل الطلبات مع اختيار موعد التوصيل، ويرسل تأكيداً للعميل، وفيه لوحة لصاحب المحل لمتابعة الطلبات.',
  },
  {
    id: 'html', title: 'Arabic HTML page (structure checks)',
    prompt: 'Return ONLY a complete HTML document (starting with <!DOCTYPE html>) for an Arabic right-to-left page titled "عداد الزوار" with a button that increases a counter shown on the page, using inline CSS and JavaScript. No explanation.',
  },
];

const stripFences = (s) => String(s || '').replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '').trim();

/** Run model-written code in a separate Node process with no environment, 3 s limit and a small heap. */
function runCode(code, cases) {
  const harness = `
    const vm = require('vm'); let src = ''; process.stdin.on('data', d => src += d); process.stdin.on('end', () => {
      const ctx = vm.createContext({}); const out = [];
      try { vm.runInContext(src + '\\n;globalThis.__f = typeof slugify === "function" ? slugify : undefined;', ctx, { timeout: 1000 }); } catch (e) { console.log(JSON.stringify({ error: String(e && e.message || e) })); return; }
      if (typeof ctx.__f !== 'function') { console.log(JSON.stringify({ error: 'slugify is not defined' })); return; }
      for (const [i, want] of ${JSON.stringify(cases)}) { let got; try { got = vm.runInContext('__f(' + JSON.stringify(i) + ')', ctx, { timeout: 500 }); } catch (e) { got = 'ERROR: ' + e.message; } out.push({ input: i, want, got, ok: got === want }); }
      console.log(JSON.stringify({ results: out }));
    });`;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--max-old-space-size=64', '-e', harness], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; const t = setTimeout(() => p.kill('SIGKILL'), 3000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: 'timed out or crashed' }); } });
    p.stdin.end(code);
  });
}

async function runQualityTest(provider, { maxTokens = 2048 } = {}) {
  const results = [];
  let tpsSum = 0, tpsN = 0;
  for (const task of TASKS) {
    const t0 = Date.now();
    let text = '', timing = null, error = null;
    try { const r = await provider.stream([{ role: 'user', content: task.prompt }], { maxTokens }); text = r.text; timing = r.timing; }
    catch (e) { error = `${e.kind || 'error'}: ${e.message}`; }
    if (timing && timing.tokensPerSec) { tpsSum += timing.tokensPerSec; tpsN++; }
    let score = 0; const checks = {};
    if (!error && task.id === 'code') {
      const run = await runCode(stripFences(text), task.cases);
      if (run.results) { const ok = run.results.filter((r) => r.ok).length; score = ok / run.results.length; checks.passed = `${ok}/${run.results.length}`; checks.cases = run.results; }
      else checks.error = run.error;
    }
    if (!error && task.id === 'arabic') {
      const m = stripFences(text).match(/\{[\s\S]*\}/);
      try {
        const j = JSON.parse(m ? m[0] : '');
        checks.validJson = true;
        checks.features = Array.isArray(j.features) ? j.features.length : 0;
        checks.arabicFeatures = Array.isArray(j.features) && j.features.every((f) => /[؀-ۿ]/.test(String(f)));
        checks.language = j.language;
        score = [checks.validJson, checks.features >= 4, checks.arabicFeatures, j.language === 'ar'].filter(Boolean).length / 4;
      } catch { checks.validJson = false; }
    }
    if (!error && task.id === 'html') {
      const h = stripFences(text);
      checks.doctype = /^<!DOCTYPE html/i.test(h); checks.closed = /<\/html>\s*$/i.test(h); checks.rtl = /dir\s*=\s*["']rtl["']/i.test(h);
      checks.button = /<button\b/i.test(h); checks.script = /<script\b/i.test(h); checks.arabic = /[؀-ۿ]/.test(h);
      score = Object.values(checks).filter(Boolean).length / 6;
    }
    results.push({ id: task.id, title: task.title, score: +score.toFixed(2), ms: Date.now() - t0, timing, error, checks, answer: text.slice(0, 1500) });
  }
  return {
    at: new Date().toISOString(),
    score: Math.round((results.reduce((a, r) => a + r.score, 0) / results.length) * 100),
    tokensPerSec: tpsN ? +(tpsSum / tpsN).toFixed(1) : null,
    results,
  };
}

module.exports = { runQualityTest, runCode, TASKS };
