// Self-development: Bannaa looks at its own results, proposes changes to its own
// code or build rules, tests them in an isolated copy, and applies them only after
// an administrator approves. Every applied change is a release that can be rolled
// back at once.
//
// Safety rules (enforced here, not only in the UI):
//   - nothing is written to the running platform unless the proposal was tested in a
//     sandbox copy with ALL tests passing and no fewer tests than the current code,
//     AND an administrator approved it (sensitive changes need a second confirmation);
//   - only files under server/src, server/test and web may change; never data/, secrets,
//     deployment files or dependencies;
//   - sandbox tests run in a separate process, in a copy, without API keys;
//   - a proposal made against files that changed since is refused (stale).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ALLOWED = [/^server\/src\/[\w.-]+\.(js|json)$/, /^server\/test\/[\w.-]+\.js$/, /^server\/test\/fixtures\/[\w.-]+\.js$/, /^web\/[\w.-]+\.(html|css|js)$/];
const SENSITIVE_FILES = [
  [/^server\/src\/(auth|store|cloud)\.js$/, 'accounts, data or storage'],
  [/^server\/src\/(app|appHost|appHostMain|index|restorePlatform)\.js$/, 'API routes, hosting or start-up'],
  [/^server\/src\/(selfDev|rateLimit|mailer|providers)\.js$/, 'security controls or credentials'],
  [/^server\/test\//, 'changes the tests themselves'],
];
const SENSITIVE_TEXT = [
  [/\b(CREATE|ALTER|DROP)\s+TABLE\b|\bDELETE\s+FROM\b|\bPRAGMA\b/i, 'database schema or data'],
  [/\brole\b|isAdmin|can_?(publish|use_internal|use_external|build)|canPublish|canUse(Internal|External)|permission/i, 'user permissions'],
  [/child_process|\bspawn\(|\bexec(Sync)?\(|\beval\(|new Function\(|process\.env|require\(['"](node:)?(net|dgram|tls|https?)['"]\)/, 'runs processes, evaluates code, reads secrets or opens network connections'],
];
const RULE_TEXT = {
  rtl: 'For Arabic apps put dir="rtl" and lang="ar" on the <html> element itself.',
  storage: 'Never use localStorage, sessionStorage, indexedDB or document.cookie: published apps run sandboxed and these calls throw. Keep state in JavaScript variables.',
  external: 'Never reference any external URL (CDN scripts, web fonts, remote images); everything must be inline.',
  syntax: 'Before answering, re-read every <script> block and make sure the JavaScript has no syntax errors and every bracket is closed.',
  incomplete: 'Keep the app compact enough to finish: always end with </html>.',
  dialogs: 'Do not call alert, confirm or prompt; show messages and confirmations inside the page.',
  missing_ids: 'Every element used with getElementById must exist in the HTML with exactly that id.',
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();

class SelfDev {
  /**
   * root: the folder that holds server/ and web/ (the running code).
   * testFiles(dir): which test files to run inside a sandbox copy (default: server/test/*.test.js).
   */
  constructor({ db, root, dataDir, log = () => {}, router = null, memory = null, store = null, testFiles = null, testTimeoutMs = 15 * 60000 }) {
    Object.assign(this, { db, root: path.resolve(root), dataDir, log, router, memory, store, testTimeoutMs });
    this.testFiles = testFiles || ((dir) => fs.readdirSync(path.join(dir, 'server', 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f)));
    this.work = path.join(dataDir, 'selfdev');
    fs.mkdirSync(path.join(this.work, 'releases'), { recursive: true });
    this.jobs = new Map(); // proposalId -> promise of a running sandbox test
    db.exec(`
      CREATE TABLE IF NOT EXISTS selfdev_proposals (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, rationale TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, changes TEXT NOT NULL,
        base_hashes TEXT NOT NULL, status TEXT NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0, sensitive_reasons TEXT NOT NULL DEFAULT '[]',
        result TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL, created_by TEXT, approved_by TEXT, release_id TEXT);
      CREATE TABLE IF NOT EXISTS selfdev_releases (
        id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, files TEXT NOT NULL, needs_restart INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, applied_by TEXT, rolled_back INTEGER NOT NULL DEFAULT 0, rolled_back_at INTEGER, rolled_back_by TEXT);
    `);
    // A server restart during a sandbox run leaves it "testing": mark it so it can be re-run.
    db.prepare("UPDATE selfdev_proposals SET status='draft', updated=? WHERE status='testing'").run(now());
  }

  // ---------------------------------------------------------------- analysis
  /** Look at recent builds, reviews and model results and list weak points, with a concrete proposal where possible. */
  analyze() {
    const findings = [];
    const runs = this.db.prepare("SELECT review, status FROM core_runs ORDER BY created DESC LIMIT 60").all();
    const reviewed = runs.map((r) => JSON.parse(r.review || 'null')).filter(Boolean);
    const counts = {};
    for (const rv of reviewed) for (const code of new Set(rv.issues.map((i) => i.code))) counts[code] = (counts[code] || 0) + 1;
    const rules = this.currentRules();
    for (const [code, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
      const share = n / reviewed.length;
      if (n < 3 || share < 0.2) continue;
      const rule = RULE_TEXT[code];
      findings.push({
        id: `review:${code}`, area: 'build quality', severity: share > 0.5 ? 'high' : 'medium',
        title: `"${code}" problem in ${n} of the last ${reviewed.length} reviewed builds (${Math.round(share * 100)}%)`,
        detail: 'The automatic review finds the same problem again and again: the build rules do not prevent it well enough.',
        proposal: rule && !rules.includes(rule) ? { title: `Add a build rule against "${code}"`, rationale: `Seen in ${Math.round(share * 100)}% of recent builds. Adding an explicit rule to the build prompt should prevent it.`, changes: [this.ruleChange([...rules, rule])] } : null,
      });
    }
    if (this.memory) {
      for (const p of this.memory.perf()) {
        if (p.runs >= 5 && p.successRate < 0.5) findings.push({ id: `model:${p.role}:${p.modelId}`, area: 'models', severity: 'medium', title: `${p.modelId} succeeds only ${Math.round(p.successRate * 100)}% of the time as "${p.role}" (${p.runs} runs)`, detail: 'Pin a better model for this role in the routing settings, or install a larger model.', proposal: null });
      }
    }
    if (this.store) {
      const jobs = this.store.listJobs().slice(0, 100);
      const failed = jobs.filter((j) => j.status === 'failed');
      if (jobs.length >= 10 && failed.length / jobs.length > 0.2) {
        const kinds = {}; for (const j of failed) kinds[j.error?.kind || 'error'] = (kinds[j.error?.kind || 'error'] || 0) + 1;
        findings.push({ id: 'jobs:failures', area: 'reliability', severity: 'high', title: `${failed.length} of the last ${jobs.length} builds failed`, detail: `By cause: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}.`, proposal: null });
      }
      const done = jobs.filter((j) => j.status === 'done' && j.updated && j.created);
      if (done.length >= 5) {
        const avg = Math.round(done.reduce((a, j) => a + (j.updated - j.created), 0) / done.length / 1000);
        if (avg > 300) findings.push({ id: 'jobs:slow', area: 'speed', severity: 'low', title: `Builds take ${avg} s on average`, detail: 'Consider a faster model for simple tasks (route by complexity) or a GPU server.', proposal: null });
      }
    }
    return { at: now(), reviewedBuilds: reviewed.length, findings };
  }
  currentRules() { try { return JSON.parse(fs.readFileSync(path.join(this.root, 'server/src/promptRules.json'), 'utf8')).rules || []; } catch { return []; } }
  ruleChange(rules) { return { path: 'server/src/promptRules.json', op: 'write', content: JSON.stringify({ rules }, null, 2) + '\n' }; }

  // ---------------------------------------------------------------- proposals
  checkPath(p) {
    const n = path.posix.normalize(String(p || '').replace(/\\/g, '/'));
    if (n.startsWith('..') || path.isAbsolute(n) || !ALLOWED.some((re) => re.test(n))) throw Object.assign(new Error(`not allowed to change "${p}": only server/src, server/test and web files`), { status: 400, code: 'path' });
    return n;
  }
  readLive(p) { const f = path.join(this.root, p); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; }
  /** Apply changes to file contents in memory. Each edit must match exactly once. */
  applyTo(read, changes) {
    const out = new Map();
    for (const c of changes) {
      const cur = out.has(c.path) ? out.get(c.path) : read(c.path);
      if (c.op === 'write') { out.set(c.path, String(c.content)); continue; }
      if (c.op === 'delete') { out.set(c.path, null); continue; }
      if (cur == null) throw Object.assign(new Error(`${c.path} does not exist`), { status: 400, code: 'missing' });
      const n = cur.split(c.find).length - 1;
      if (!c.find || n !== 1) throw Object.assign(new Error(`${c.path}: the text to replace was found ${n} times (must be exactly once)`), { status: 400, code: 'edit' });
      out.set(c.path, cur.replace(c.find, () => String(c.replace)));
    }
    return out;
  }
  assess(changes, after) {
    const reasons = new Set();
    for (const c of changes) {
      for (const [re, why] of SENSITIVE_FILES) if (re.test(c.path)) reasons.add(why);
      const added = c.op === 'write' ? c.content : c.op === 'replace' ? c.replace : '';
      for (const [re, why] of SENSITIVE_TEXT) if (re.test(String(added || ''))) reasons.add(why);
      if (c.op === 'delete') reasons.add('deletes a file');
    }
    for (const [p, txt] of after) if (/^server\/test\//.test(p)) {
      const before = this.readLive(p) || '';
      if (((txt || '').match(/\btest\(/g) || []).length < (before.match(/\btest\(/g) || []).length) reasons.add('removes tests');
    }
    return [...reasons];
  }
  create({ title, rationale = '', changes, source = 'admin', by = null }) {
    if (!title || !Array.isArray(changes) || !changes.length || changes.length > 20) throw Object.assign(new Error('title and 1-20 changes are required'), { status: 400 });
    const clean = changes.map((c) => {
      const p = this.checkPath(c.path); const op = c.op || 'replace';
      if (!['replace', 'write', 'delete'].includes(op)) throw Object.assign(new Error(`unknown op ${op}`), { status: 400 });
      if (op === 'write' && typeof c.content !== 'string') throw Object.assign(new Error('write needs content'), { status: 400 });
      if (op === 'replace' && (typeof c.find !== 'string' || typeof c.replace !== 'string')) throw Object.assign(new Error('replace needs find and replace'), { status: 400 });
      if (String(c.content || c.replace || '').length > 400000) throw Object.assign(new Error('change too large'), { status: 400 });
      return op === 'write' ? { path: p, op, content: c.content } : op === 'delete' ? { path: p, op } : { path: p, op, find: c.find, replace: c.replace };
    });
    const after = this.applyTo((p) => this.readLive(p), clean); // validates edits now
    const base = Object.fromEntries([...new Set(clean.map((c) => c.path))].map((p) => { const t = this.readLive(p); return [p, t == null ? null : sha(t)]; }));
    const reasons = this.assess(clean, after);
    const id = 'p' + now().toString(36) + crypto.randomBytes(3).toString('hex');
    this.db.prepare('INSERT INTO selfdev_proposals(id,title,rationale,source,changes,base_hashes,status,sensitive,sensitive_reasons,created,updated,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, String(title).slice(0, 200), String(rationale).slice(0, 2000), source, JSON.stringify(clean), JSON.stringify(base), 'draft', reasons.length ? 1 : 0, JSON.stringify(reasons), now(), now(), by);
    this.log('selfdev_proposed', { detail: { id, title, source, files: Object.keys(base), sensitive: reasons } });
    return this.get(id);
  }
  /** Ask the code model for a change to one file. The result is only a proposal: it still has to pass the sandbox and be approved. */
  async generate({ goal, file, by = null, allowedTypes = null, prefer = null }) {
    if (!this.router) throw Object.assign(new Error('no model router'), { status: 500 });
    const p = this.checkPath(file);
    const src = this.readLive(p);
    if (src == null) throw Object.assign(new Error(`${p} does not exist`), { status: 400 });
    if (src.length > 60000) throw Object.assign(new Error(`${p} is too large to send to a model (${src.length} chars, limit 60000)`), { status: 400 });
    const prompt = `You improve the source code of the "Bannaa" platform. Goal:\n${goal}\n\nFile ${p}:\n<file>\n${src}\n</file>\n\n` +
      'Return ONLY JSON, no other text: {"title":"short title","rationale":"why","edits":[{"find":"exact text copied from the file (must occur exactly once)","replace":"new text"}]}. Keep the change small and keep every existing feature.';
    const r = await this.router.generate([{ role: 'user', content: prompt }], { allowedTypes, prefer, task: 'selfdev' });
    const m = String(r.text).replace(/```[a-z]*\n?/gi, '').match(/\{[\s\S]*\}/);
    let j = null; try { j = JSON.parse(m ? m[0] : ''); } catch { /* invalid */ }
    if (!j || !Array.isArray(j.edits) || !j.edits.length) throw Object.assign(new Error(`the model (${r.model.id}) did not return usable edits`), { status: 422, code: 'model_output', raw: String(r.text).slice(0, 1000) });
    return this.create({ title: j.title || goal.slice(0, 80), rationale: `${j.rationale || ''}\n(model: ${r.model.label || r.model.id})`.trim(), changes: j.edits.map((e) => ({ path: p, op: 'replace', find: e.find, replace: e.replace })), source: `model:${r.model.id}`, by });
  }
  get(id) {
    const r = this.db.prepare('SELECT * FROM selfdev_proposals WHERE id=?').get(id);
    if (!r) return null;
    return { id: r.id, title: r.title, rationale: r.rationale, source: r.source, changes: JSON.parse(r.changes), baseHashes: JSON.parse(r.base_hashes), status: r.status, sensitive: !!r.sensitive, sensitiveReasons: JSON.parse(r.sensitive_reasons), result: JSON.parse(r.result || 'null'), created: r.created, updated: r.updated, createdBy: r.created_by, approvedBy: r.approved_by, releaseId: r.release_id };
  }
  list() { return this.db.prepare('SELECT id FROM selfdev_proposals ORDER BY created DESC LIMIT 100').all().map((r) => { const p = this.get(r.id); p.changes = p.changes.map((c) => ({ path: c.path, op: c.op, size: (c.content || c.replace || '').length })); return p; }); }
  set(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE selfdev_proposals SET ${keys.map((k) => `${k}=?`).join(', ')}, updated=? WHERE id=?`).run(...keys.map((k) => fields[k]), now(), id);
  }
  /** A unified-style diff for review in the dashboard. */
  diff(id) {
    const p = this.get(id); if (!p) return null;
    const after = this.applyTo((x) => this.readLive(x), p.changes);
    return [...after].map(([file, txt]) => ({ file, before: this.readLive(file), after: txt }));
  }

  // ---------------------------------------------------------------- sandbox
  copyTree(src, dst) {
    fs.cpSync(src, dst, { recursive: true, filter: (s) => !/[\\/](data|node_modules|reports|\.git)([\\/]|$)/.test(path.relative(this.root, s)) || path.relative(this.root, s) === '' });
  }
  sourceHash() {
    const h = crypto.createHash('sha256');
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) { if (!['data', 'node_modules', 'reports'].includes(e.name)) walk(f); } else { h.update(path.relative(this.root, f)); h.update(fs.readFileSync(f)); } } };
    for (const d of ['server/src', 'server/test', 'web']) if (fs.existsSync(path.join(this.root, d))) walk(path.join(this.root, d));
    return h.digest('hex');
  }
  makeCopy(tag) {
    const dir = path.join(this.work, 'sandbox', `${tag}-${now().toString(36)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const d of ['server', 'web']) if (fs.existsSync(path.join(this.root, d))) this.copyTree(path.join(this.root, d), path.join(dir, d));
    fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
    return dir;
  }
  /** Run the test suite of a sandbox copy in its own process, without API keys or the platform's data. */
  runTests(dir) {
    const files = this.testFiles(dir);
    const t0 = now();
    return new Promise((resolve) => {
      const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: dir, TMPDIR: path.join(dir, 'tmp'), NODE_ENV: 'test', BANNAA_SANDBOX: '1', NODE_NO_WARNINGS: '1' };
      const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-timeout=120000', ...files], { cwd: path.join(dir, 'server'), env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-2e6); });
      child.stderr.on('data', (d) => { out += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), this.testTimeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        const num = (k) => { const m = out.match(new RegExp(`^# ${k} (\\d+)`, 'm')); return m ? +m[1] : null; };
        const failures = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]).slice(0, 50);
        resolve({ tests: num('tests'), pass: num('pass'), fail: num('fail'), exitCode: code, timedOut: code === null, ms: now() - t0, failures, files: files.length, tail: out.slice(-3000) });
      });
    });
  }
  async baseline() {
    const hash = this.sourceHash();
    const cached = this.db.prepare("SELECT v FROM kv WHERE k='selfdev_baseline'").get();
    const c = cached ? JSON.parse(cached.v) : null;
    if (c && c.hash === hash && c.result.fail === 0) return c.result;
    const dir = this.makeCopy('baseline');
    try {
      const result = await this.runTests(dir);
      this.db.prepare("INSERT INTO kv(k,v) VALUES('selfdev_baseline',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify({ hash, result, at: now() }));
      return result;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  /** Test a proposal in a sandbox copy and compare with the current code. Runs in the background. */
  test(id) {
    const p = this.get(id);
    if (!p) throw Object.assign(new Error('not found'), { status: 404 });
    if (!['draft', 'tested', 'failed', 'stale'].includes(p.status)) throw Object.assign(new Error(`cannot test a proposal that is ${p.status}`), { status: 409 });
    if (this.jobs.size) throw Object.assign(new Error('another sandbox test is running; try again when it finishes'), { status: 409, code: 'busy' });
    this.set(id, { status: 'testing', result: null });
    this.log('selfdev_test_started', { detail: { id } });
    const job = (async () => {
      let result;
      try {
        if (this.stale(p)) { this.set(id, { status: 'stale' }); return this.get(id); }
        const base = await this.baseline();
        const dir = this.makeCopy(id);
        try {
          const after = this.applyTo((x) => { const f = path.join(dir, x); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; }, p.changes);
          for (const [file, txt] of after) { const f = path.join(dir, file); if (txt == null) fs.rmSync(f, { force: true }); else { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, txt); } }
          const cand = await this.runTests(dir);
          const baseFail = new Set(base.failures);
          result = {
            at: now(), baseline: { tests: base.tests, pass: base.pass, fail: base.fail, ms: base.ms },
            candidate: { tests: cand.tests, pass: cand.pass, fail: cand.fail, ms: cand.ms, failures: cand.failures, timedOut: cand.timedOut, tail: cand.fail ? cand.tail : '' },
            newFailures: cand.failures.filter((f) => !baseFail.has(f)),
            fewerTests: (cand.tests || 0) < (base.tests || 0),
          };
          result.passed = cand.fail === 0 && cand.exitCode === 0 && !result.fewerTests && cand.tests > 0;
          result.verdict = !result.passed ? 'worse' : (cand.tests > base.tests ? 'better (more tests)' : 'same tests, all passing');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
        this.set(id, { status: result.passed ? 'tested' : 'failed', result: JSON.stringify(result) });
        this.log('selfdev_tested', { detail: { id, passed: result.passed, pass: result.candidate.pass, fail: result.candidate.fail } });
      } catch (e) {
        this.set(id, { status: 'failed', result: JSON.stringify({ at: now(), error: e.message }) });
      } finally { this.jobs.delete(id); }
      return this.get(id);
    })();
    this.jobs.set(id, job);
    return { started: true, wait: job };
  }
  stale(p) { return Object.entries(p.baseHashes).some(([f, h]) => { const t = this.readLive(f); return (t == null ? null : sha(t)) !== h; }); }

  // ---------------------------------------------------------------- approval, apply, rollback
  approve(id, by, { confirmSensitive = false } = {}) {
    const p = this.get(id);
    if (!p) throw Object.assign(new Error('not found'), { status: 404 });
    if (p.status !== 'tested' || !p.result || !p.result.passed) throw Object.assign(new Error('only a proposal that passed the sandbox tests can be approved'), { status: 409, code: 'not_tested' });
    if (p.sensitive && !confirmSensitive) throw Object.assign(new Error(`sensitive change (${p.sensitiveReasons.join('; ')}): confirm explicitly`), { status: 409, code: 'confirm_sensitive' });
    this.set(id, { status: 'approved', approved_by: by });
    this.log('selfdev_approved', { detail: { id, by, sensitive: p.sensitiveReasons } });
    return this.get(id);
  }
  reject(id, by) {
    const p = this.get(id); if (!p) throw Object.assign(new Error('not found'), { status: 404 });
    if (['applied', 'testing'].includes(p.status)) throw Object.assign(new Error(`cannot reject a proposal that is ${p.status}`), { status: 409 });
    this.set(id, { status: 'rejected' }); this.log('selfdev_rejected', { detail: { id, by } }); return this.get(id);
  }
  apply(id, by) {
    const p = this.get(id);
    if (!p) throw Object.assign(new Error('not found'), { status: 404 });
    if (p.status !== 'approved') throw Object.assign(new Error('a proposal must be tested and approved before it is applied'), { status: 409, code: 'not_approved' });
    if (this.stale(p)) { this.set(id, { status: 'stale' }); throw Object.assign(new Error('the files changed since this proposal was tested; test it again'), { status: 409, code: 'stale' }); }
    const after = this.applyTo((x) => this.readLive(x), p.changes);
    for (const file of after.keys()) {
      const dir = path.dirname(path.join(this.root, file));
      try { fs.accessSync(fs.existsSync(path.join(this.root, file)) ? path.join(this.root, file) : dir, fs.constants.W_OK); }
      catch { throw Object.assign(new Error(`the running code is read-only here (${file}); deploy the change from the source repository instead`), { status: 409, code: 'read_only' }); }
    }
    const rid = 'r' + now().toString(36) + crypto.randomBytes(3).toString('hex');
    const rdir = path.join(this.work, 'releases', rid);
    const files = [];
    for (const file of after.keys()) {
      const before = this.readLive(file);
      if (before != null) { fs.mkdirSync(path.dirname(path.join(rdir, 'before', file)), { recursive: true }); fs.writeFileSync(path.join(rdir, 'before', file), before); }
      files.push({ path: file, existed: before != null, beforeHash: before == null ? null : sha(before), afterHash: after.get(file) == null ? null : sha(after.get(file)) });
    }
    fs.writeFileSync(path.join(rdir, 'manifest.json'), JSON.stringify({ id: rid, proposal: id, files, at: now() }, null, 2));
    for (const [file, txt] of after) { const f = path.join(this.root, file); if (txt == null) fs.rmSync(f, { force: true }); else { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, txt); } }
    const needsRestart = files.some((f) => /\.js$/.test(f.path) && f.path.startsWith('server/'));
    this.db.prepare('INSERT INTO selfdev_releases(id,proposal_id,files,needs_restart,created,applied_by) VALUES(?,?,?,?,?,?)').run(rid, id, JSON.stringify(files), needsRestart ? 1 : 0, now(), by);
    this.set(id, { status: 'applied', release_id: rid });
    this.log('selfdev_applied', { detail: { id, release: rid, by, files: files.map((f) => f.path), needsRestart } });
    return { applied: true, releaseId: rid, needsRestart, files: files.map((f) => f.path) };
  }
  releases() {
    return this.db.prepare('SELECT * FROM selfdev_releases ORDER BY created DESC LIMIT 100').all().map((r) => ({ id: r.id, proposalId: r.proposal_id, files: JSON.parse(r.files).map((f) => f.path), needsRestart: !!r.needs_restart, created: r.created, appliedBy: r.applied_by, rolledBack: !!r.rolled_back, rolledBackAt: r.rolled_back_at, rolledBackBy: r.rolled_back_by }));
  }
  /** Put every file of a release back as it was before. */
  rollback(rid, by) {
    const r = this.db.prepare('SELECT * FROM selfdev_releases WHERE id=?').get(rid);
    if (!r) throw Object.assign(new Error('release not found'), { status: 404 });
    if (r.rolled_back) throw Object.assign(new Error('already rolled back'), { status: 409 });
    const files = JSON.parse(r.files);
    const rdir = path.join(this.work, 'releases', rid);
    const conflicts = files.filter((f) => { const t = this.readLive(f.path); return (t == null ? null : sha(t)) !== f.afterHash; }).map((f) => f.path);
    for (const f of files) {
      const live = path.join(this.root, f.path);
      if (f.existed) { fs.mkdirSync(path.dirname(live), { recursive: true }); fs.copyFileSync(path.join(rdir, 'before', f.path), live); } else fs.rmSync(live, { force: true });
    }
    this.db.prepare('UPDATE selfdev_releases SET rolled_back=1, rolled_back_at=?, rolled_back_by=? WHERE id=?').run(now(), by, rid);
    this.set(r.proposal_id, { status: 'rolled_back' });
    this.log('selfdev_rolled_back', { detail: { release: rid, by, files: files.map((f) => f.path), changedSince: conflicts } });
    return { rolledBack: true, files: files.map((f) => f.path), needsRestart: !!r.needs_restart, changedSince: conflicts };
  }
}

module.exports = { SelfDev, RULE_TEXT, ALLOWED };
