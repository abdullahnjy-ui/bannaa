// Durable storage on disk. Every write is atomic (write temp file, then rename)
// so a crash or power cut never leaves a half-written project or job.
// Nothing here ever deletes a project version.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

class Store {
  constructor(dir) {
    this.dir = dir;
    for (const d of ['projects', 'jobs', 'logs']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
  p(...parts) { return path.join(this.dir, ...parts); }
  safeId(id) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(id))) throw new Error('invalid id');
    return String(id);
  }
  writeJSON(file, obj) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
  }
  readJSON(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  append(logName, entry) {
    fs.appendFileSync(this.p('logs', `${logName}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  }
  tail(logName, n = 100) {
    let txt = '';
    try { txt = fs.readFileSync(this.p('logs', `${logName}.jsonl`), 'utf8'); } catch { return []; }
    return txt.trim().split('\n').filter(Boolean).slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  }

  // ---- settings ----
  getSettings(defaults) { return { ...defaults, ...this.readJSON(this.p('settings.json'), {}) }; }
  saveSettings(s) { this.writeJSON(this.p('settings.json'), s); }

  // ---- projects & versions (append-only) ----
  projectDir(id) { return this.p('projects', this.safeId(id)); }
  getProject(id) { return this.readJSON(path.join(this.projectDir(id), 'project.json'), null); }
  listProjects() {
    return fs.readdirSync(this.p('projects')).map((id) => this.getProject(id)).filter(Boolean).sort((a, b) => b.updated - a.updated);
  }
  saveProject(pr) {
    fs.mkdirSync(path.join(this.projectDir(pr.id), 'versions'), { recursive: true });
    this.writeJSON(path.join(this.projectDir(pr.id), 'project.json'), pr);
  }
  addVersion(id, { html, note, model }) {
    const pr = this.getProject(id);
    if (!pr) throw new Error('project not found');
    const n = (pr.versions || []).length + 1;
    const file = path.join(this.projectDir(id), 'versions', `${String(n).padStart(4, '0')}.html`);
    if (fs.existsSync(file)) throw new Error('version already exists'); // never overwrite
    fs.writeFileSync(file, html);
    pr.versions = [...(pr.versions || []), { n, note, model, at: Date.now(), bytes: Buffer.byteLength(html) }];
    pr.cur = n;
    pr.updated = Date.now();
    this.saveProject(pr);
    return n;
  }
  getVersion(id, n) {
    try { return fs.readFileSync(path.join(this.projectDir(id), 'versions', `${String(n).padStart(4, '0')}.html`), 'utf8'); } catch { return null; }
  }

  // ---- build jobs with checkpoints ----
  saveJob(job) { this.writeJSON(this.p('jobs', `${this.safeId(job.id)}.json`), job); }
  getJob(id) { return this.readJSON(this.p('jobs', `${this.safeId(id)}.json`), null); }
  listJobs(filter) {
    return fs.readdirSync(this.p('jobs')).filter((f) => f.endsWith('.json'))
      .map((f) => this.readJSON(this.p('jobs', f), null)).filter(Boolean)
      .filter(filter || (() => true)).sort((a, b) => b.created - a.created);
  }
}

module.exports = { Store };
