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

  // ---- projects & versions (append-only), one folder per owner ----
  projectDir(owner, id) { return this.p('projects', this.safeId(owner || 'local'), this.safeId(id)); }
  getProject(owner, id) { return this.readJSON(path.join(this.projectDir(owner, id), 'project.json'), null); }
  listProjects(owner, { includeArchived = false } = {}) {
    const dir = this.p('projects', this.safeId(owner || 'local'));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).map((id) => this.getProject(owner, id)).filter((p) => p && (includeArchived || !p.archived)).sort((a, b) => b.updated - a.updated);
  }
  /** Does a project with this id exist in an account other than `owner`? (used to answer 403 instead of 404) */
  existsForOther(owner, id) {
    const root = this.p('projects'); const sid = this.safeId(id); const so = this.safeId(owner || 'local');
    if (!fs.existsSync(root)) return false;
    return fs.readdirSync(root).some((o) => o !== so && fs.existsSync(path.join(root, o, sid, 'project.json')));
  }
  listAllProjects() {
    const out = [];
    for (const owner of fs.readdirSync(this.p('projects'))) {
      if (fs.existsSync(path.join(this.p('projects', owner), 'project.json'))) continue; // legacy layout, not migrated yet
      out.push(...this.listProjects(owner, { includeArchived: true }));
    }
    return out.sort((a, b) => b.updated - a.updated);
  }
  saveProject(pr) {
    pr.ownerId = pr.ownerId || 'local';
    fs.mkdirSync(path.join(this.projectDir(pr.ownerId, pr.id), 'versions'), { recursive: true });
    this.writeJSON(path.join(this.projectDir(pr.ownerId, pr.id), 'project.json'), pr);
  }
  addVersion(owner, id, { html, note, model }) {
    const pr = this.getProject(owner, id);
    if (!pr) throw new Error('project not found');
    const n = (pr.versions || []).length + 1;
    const file = path.join(this.projectDir(owner, id), 'versions', `${String(n).padStart(4, '0')}.html`);
    if (fs.existsSync(file)) throw new Error('version already exists'); // never overwrite
    fs.writeFileSync(file, html);
    pr.versions = [...(pr.versions || []), { n, note, model, at: Date.now(), bytes: Buffer.byteLength(html) }];
    pr.cur = n;
    pr.updated = Date.now();
    this.saveProject(pr);
    return n;
  }
  getVersion(owner, id, n) {
    try { return fs.readFileSync(path.join(this.projectDir(owner, id), 'versions', `${String(n).padStart(4, '0')}.html`), 'utf8'); } catch { return null; }
  }
  /** Phase 1 stored projects at projects/<id>/. Move them under an owner without deleting anything. */
  migrateLegacyProjects(ownerId) {
    let moved = 0;
    for (const id of fs.readdirSync(this.p('projects'))) {
      const legacy = this.p('projects', id);
      if (!fs.existsSync(path.join(legacy, 'project.json'))) continue;
      const pr = this.readJSON(path.join(legacy, 'project.json'), null);
      const dest = this.projectDir(ownerId, id);
      if (!pr || fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = this.p('projects', `.${id}.migrating`);
      fs.renameSync(legacy, tmp);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(tmp, dest);
      pr.ownerId = ownerId; this.saveProject(pr);
      for (const j of this.listJobs((x) => x.projectId === id && !x.ownerId)) { j.ownerId = ownerId; this.saveJob(j); }
      moved++;
    }
    return moved;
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
