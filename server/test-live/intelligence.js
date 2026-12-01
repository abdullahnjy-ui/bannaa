#!/usr/bin/env node
// REAL proof of Bannaa AI Intelligence on the machine you run it on. No stand-ins:
// it uses the real Ollama (or llama.cpp) on this machine and real model files.
// It runs a Bannaa server in this process with NO external model configured, so every
// result below comes from internal models only.
//
//   1. download a real model (license + hardware checked first) and save it permanently
//   2. stop it, start it again from the saved files, and check nothing was downloaded again
//   3. build a complete Arabic app with that internal model through the AI Core
//   4. use more than one model in one project (general model for requirements, coder for code)
//   5. memory: a second, similar build finds and reuses the first one
//   6. (SELFDEV=1) self-development: sandbox test of a real proposal, approve, apply, roll back
//   7. the review of each generated app (mechanical checks) and the saved files are in the report
//
//   PULL=1 node test-live/intelligence.js                 # downloads the models it needs (asks nothing else)
//   PULL=1 SELFDEV=1 node test-live/intelligence.js       # also the self-development check (runs the full suite twice, ~10 min)
//   CODER=qwen2.5-coder-7b-q4 GENERAL=qwen2.5-7b-q4 ...   # choose the models (default: what fits this machine)
//
// Without PULL=1 nothing is downloaded: models already installed are used, otherwise the test stops and says why.
// Reports go to reports/intelligence-<timestamp>/. The script never claims a step passed that it did not run.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(process.env.REPORT_DIR || path.join(__dirname, '..', 'reports'), `intelligence-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });
const save = (name, obj) => fs.writeFileSync(path.join(OUT, name), typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
const results = [];
const record = (id, title, ok, detail = {}) => { results.push({ id, title, status: ok === null ? 'not run' : ok ? 'passed' : 'failed', ...detail }); console.log(`${ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${id}. ${title}${detail.note ? ' — ' + detail.note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dataDir = process.env.BANNAA_DATA || path.join(__dirname, '..', 'data-intel-proof');
  fs.mkdirSync(dataDir, { recursive: true });
  // the proof admin's password is generated once and kept (mode 600) in the proof data folder
  const pwFile = path.join(dataDir, 'proof-admin.json');
  const ADMIN = fs.existsSync(pwFile) ? JSON.parse(fs.readFileSync(pwFile, 'utf8')) : { email: 'proof@bannaa.local', password: 'Proof-' + require('node:crypto').randomBytes(9).toString('base64url') };
  fs.writeFileSync(pwFile, JSON.stringify(ADMIN), { mode: 0o600 });
  const app = createApp({
    models: [], dataDir, webDir: path.resolve(__dirname, '..', '..', 'web'), healthLoop: false,
    bootstrapAdmin: { ...ADMIN, name: 'Proof' }, intelligence: { coreEnabled: true, preferInternal: true },
  });
  await app.ready;
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let cookie = '';
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-bannaa': '1', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('event-stream')) return { status: r.status, events: (await r.text()).split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6))) };
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
  };
  const login = await call('POST', '/api/auth/login', ADMIN);
  if (login.status !== 200) { console.error(login.status, JSON.stringify(login.data)); console.error('Could not sign in the proof admin. Delete', dataDir, 'and run again.'); process.exit(2); }
  await call('PUT', '/api/admin/intel/settings', { routing: { externalEnabled: false, preferInternal: true }, core: { enabled: true, analysisStep: true, reviewStep: true, autoFix: true, useMemory: true, learn: true } });

  try {
    // ---------- choose models ----------
    let ov = (await call('GET', '/api/admin/local?refresh=1')).data;
    save('hardware.json', ov.hardware);
    const row = (id) => ov.rows.find((r) => r.id === id);
    const usable = (r) => r && ['installed', 'downloadable'].includes(r.status) && r.licenseAllowed;
    const coderId = process.env.CODER || (ov.rows.filter((r) => r.roles[0] === 'code' && usable(r)).sort((a, b) => b.tier - a.tier || b.sizeGB - a.sizeGB).find((r) => r.fit.mode !== 'cpu' || r.needGB < ov.hardware.ram.totalGB * 0.6) || ov.rows.find((r) => r.roles[0] === 'code' && usable(r)) || {}).id;
    const generalId = process.env.GENERAL || (['qwen2.5-7b-q4', 'qwen2.5-1.5b-q4'].map(row).find(usable) || {}).id;
    console.log(`Machine: RAM ${ov.hardware.ram.totalGB} GB, GPU ${ov.hardware.gpu.kind}, runtimes ${Object.entries(ov.hardware.runtimes).filter(([, v]) => v.available).map(([k]) => k).join(', ') || 'none'}`);
    console.log(`Coder model: ${coderId || 'NONE fits'} | general model: ${generalId || 'NONE fits'}\n`);
    if (!coderId) {
      record(1, 'Download a real model and save it', false, { note: 'no coder model can be installed here', blockers: ov.rows.filter((r) => r.roles[0] === 'code').map((r) => ({ id: r.id, status: r.status, blockers: r.blockers })) });
      throw new Error('stop');
    }

    // ---------- 1. download + save ----------
    const ensure = async (id) => {
      if (row(id).status === 'installed') return { already: true };
      if (process.env.PULL !== '1') throw new Error(`${id} is not installed; run with PULL=1 to download it (${row(id).sizeGB} GB)`);
      const r = await call('POST', `/api/admin/local/${id}/download`, { confirm: true });
      if (r.status !== 202) throw new Error(`download refused: ${JSON.stringify(r.data)}`);
      let last = -1;
      for (;;) {
        await sleep(3000);
        ov = (await call('GET', '/api/admin/local')).data;
        const d = row(id).download;
        if (row(id).status === 'installed') return { downloaded: true };
        if (d && d.status === 'failed') throw new Error(`download failed: ${d.error}`);
        const pc = d && d.total ? Math.floor(d.done / d.total * 100) : 0;
        if (pc !== last && pc % 10 === 0) { console.log(`  downloading ${id}: ${pc}%`); last = pc; }
      }
    };
    try {
      const t0 = Date.now(); const how = await ensure(coderId);
      ov = (await call('GET', '/api/admin/local')).data;
      const rec = row(coderId).record, sto = ov.storage.perModel[coderId];
      record(1, 'Download a real model and save it permanently', !!rec && sto && sto.current > 1e8, { model: coderId, how, ms: Date.now() - t0, record: rec, bytesOnDisk: sto && sto.current, dir: ov.storage.dir, note: `${coderId} ${rec ? 'version ' + String(rec.version).slice(0, 19) : ''} · ${sto ? (sto.current / 1e9).toFixed(2) + ' GB on disk' : ''}` });
    } catch (e) { record(1, 'Download a real model and save it permanently', false, { note: e.message }); throw new Error('stop'); }

    // ---------- 2. stop + start from saved files ----------
    {
      const before = (await call('GET', '/api/admin/local')).data; const recBefore = before.rows.find((r) => r.id === coderId).record;
      const dlEvents = () => app.auth.security(1000, 'model_download_started').length;
      const n0 = dlEvents();
      await call('POST', `/api/admin/local/${coderId}/stop`);
      const t0 = Date.now(); const st = await call('POST', `/api/admin/local/${coderId}/start`);
      const startMs = Date.now() - t0;
      const after = (await call('GET', '/api/admin/local')).data; const r2 = after.rows.find((r) => r.id === coderId);
      const test = r2.running ? await call('POST', `/api/admin/local/${coderId}/test`) : null;
      const ok = st.status === 200 && r2.running && dlEvents() === n0 && r2.record.version === recBefore.version && r2.record.installedAt === recBefore.installedAt && test && test.status === 200;
      save('quality-test.json', test ? test.data : null);
      record(2, 'Stop, then start again from the saved files without downloading', ok, { startMs, noNewDownload: dlEvents() === n0, sameVersion: r2.record.version === recBefore.version, qualityScore: test && test.data.score, tokensPerSec: test && test.data.tokensPerSec, note: `started in ${(startMs / 1000).toFixed(1)} s, quality test ${test ? test.data.score + '/100' : 'n/a'}` });
    }

    // ---------- 3. Arabic app with the internal model ----------
    const build = async (id, request) => {
      const t0 = Date.now();
      const r = await call('POST', '/api/build', { project: { id, name: id, base: '' }, request, lang: 'ar' });
      const done = r.events.find((e) => e.type === 'done'); const err = r.events.find((e) => e.type === 'error');
      if (done) save(`${id}.html`, done.html);
      return { done, err, ms: Date.now() - t0 };
    };
    const A = await build('proof-flowers', 'أريد تطبيق متجر ورد عربي: يعرض الباقات بأسعارها، وسلة مشتريات، ونموذج طلب فيه الاسم والهاتف وموعد التوصيل، ورسالة تأكيد داخل الصفحة، وصفحة لصاحب المحل يرى فيها الطلبات.');
    {
      const d = A.done; const types = d ? [...new Set(d.core.plan.filter((t) => t.model).map((t) => app.manager.get(t.model)?.cfg.type || (t.model.startsWith('local-') ? 'internal' : '?')))] : [];
      const ok = !!d && d.model.type === 'internal' && /dir\s*=\s*["']rtl/i.test(d.html) && /[؀-ۿ]/.test(d.html) && d.core.review && d.core.review.errors === 0 && !types.includes('external');
      save('build-arabic.json', d ? { model: d.model, core: d.core, version: d.version, bytes: d.html.length } : A.err);
      record(3, 'Build a complete Arabic app with a real internal model (AI Core, no external provider)', ok, { ms: A.ms, model: d && d.model.id, review: d && d.core.review, note: d ? `${d.model.label || d.model.id}, review ${Math.round(d.core.review.score * 100)}% (${d.core.review.errors} errors, ${d.core.review.warnings} warnings), ${(A.ms / 1000).toFixed(0)} s` : A.err && A.err.message });
    }

    // ---------- 4. more than one model in one project ----------
    if (!generalId) record(4, 'Use more than one model in one project', null, { note: 'no second (general) model fits this machine' });
    else {
      try {
        await ensure(generalId);
        const B = await build('proof-clinic', 'أريد تطبيق حجز مواعيد لعيادة أسنان: قائمة الأطباء، اختيار اليوم والساعة، نموذج بيانات المريض، وقائمة بالحجوزات مع إمكانية الإلغاء.');
        const d = B.done; const plan = d ? d.core.plan : [];
        const req = plan.find((t) => t.role === 'requirements'), code = plan.find((t) => t.role === 'code');
        const ok = !!d && req && code && req.status === 'done' && req.model && code.model && req.model !== code.model;
        save('build-multi-model.json', d ? { core: d.core, model: d.model } : B.err);
        record(4, 'Use more than one model in one project', ok, { plan: plan.map(({ role, model, status }) => ({ role, model, status })), note: d ? `requirements ← ${req && req.model} (${req && req.status}), code ← ${code && code.model}` : B.err && B.err.message });
      } catch (e) { record(4, 'Use more than one model in one project', false, { note: e.message }); }
    }

    // ---------- 5. memory ----------
    {
      const C = await build('proof-flowers-2', 'متجر ورود بسيط بسلة مشتريات وطلب توصيل');
      const d = C.done; const prompt = app.store.listJobs((j) => j.projectId === 'proof-flowers-2')[0]?.prompt || '';
      const ok = !!d && d.core.memoryHits.length > 0 && /<reference kind="(template|component)"/.test(prompt);
      record(5, 'Memory: a similar build finds and reuses earlier work', ok, { hits: d && d.core.memoryHits, memory: app.memory.stats(), note: d ? `${d.core.memoryHits.length} item(s) from memory given to the model` : C.err && C.err.message });
    }

    // ---------- 6. self-development ----------
    if (process.env.SELFDEV !== '1') record(6, 'Self-development: sandbox, approval, apply, rollback', null, { note: 'run with SELFDEV=1 (runs the full test suite twice in a sandbox, about 10 minutes)' });
    else {
      const rule = `Proof rule ${stamp}: keep button labels short.`;
      const file = path.join(__dirname, '..', 'src', 'promptRules.json');
      const original = fs.readFileSync(file, 'utf8');
      const cur = JSON.parse(original).rules || [];
      const p = await call('POST', '/api/admin/selfdev/proposals', { title: 'proof: add a build rule', rationale: 'live proof', changes: [{ path: 'server/src/promptRules.json', op: 'write', content: JSON.stringify({ rules: [...cur, rule] }, null, 2) + '\n' }] });
      const id = p.data.id;
      await call('POST', `/api/admin/selfdev/proposals/${id}/test`);
      let pr; for (;;) { await sleep(5000); pr = (await call('GET', `/api/admin/selfdev/proposals/${id}`)).data; if (pr.status !== 'testing') break; process.stdout.write('.'); }
      console.log('');
      let applied = false, restored = false, res = null;
      if (pr.status === 'tested') {
        await call('POST', `/api/admin/selfdev/proposals/${id}/approve`);
        res = (await call('POST', `/api/admin/selfdev/proposals/${id}/apply`, { confirm: true })).data;
        applied = fs.readFileSync(file, 'utf8').includes(rule);
        await call('POST', `/api/admin/selfdev/releases/${res.releaseId}/rollback`);
        restored = fs.readFileSync(file, 'utf8') === original;
      }
      if (!restored) fs.writeFileSync(file, original); // never leave the proof rule behind
      record(6, 'Self-development: sandbox, approval, apply, rollback', pr.status === 'tested' && applied && restored, { sandbox: pr.result, note: `sandbox ${pr.result && pr.result.candidate ? pr.result.candidate.pass + '/' + pr.result.candidate.tests + ' passed' : pr.status}, applied ${applied}, rolled back ${restored}` });
    }
  } catch (e) { if (e.message !== 'stop') { console.error(e); record('x', 'unexpected error', false, { note: e.message }); } }
  finally {
    const passed = results.filter((r) => r.status === 'passed').length, failed = results.filter((r) => r.status === 'failed').length;
    const proved = results.find((r) => r.id === 1)?.status === 'passed' && results.find((r) => r.id === 3)?.status === 'passed';
    save('report.json', { at: new Date().toISOString(), host: require('node:os').hostname(), results, summary: { passed, failed, notRun: results.length - passed - failed, provedInternalBuild: proved } });
    console.log(`\n${passed} passed, ${failed} failed, ${results.length - passed - failed} not run. Report: ${OUT}`);
    console.log(proved ? 'PROVED: a real internal model was downloaded, run, and built a working Arabic app without any external provider.' : 'NOT PROVED on this machine (see the failures above).');
    await call('POST', '/api/auth/logout').catch(() => {});
    await app.close();
    process.exit(failed ? 1 : 0);
  }
})();
