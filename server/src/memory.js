// Experience memory: what Bannaa learned from earlier work, kept in the central
// SQLite database and searched (full text, Arabic-aware) before new tasks.
//   kinds: template (a whole working app), component (a section/form/table that worked),
//          fix (errors -> what fixed them), settings (project settings), test (review results)
//   model performance per task role is kept separately (no user content in it).
// Privacy: an item belongs to the user whose project produced it and is only
// offered back to that user. An administrator can mark an item "shared" so all
// users benefit from it.
'use strict';
const { ownerColumnToUserId } = require('./dbutil');
const crypto = require('node:crypto');

const KINDS = ['template', 'component', 'fix', 'settings', 'test'];

/** Normalise Arabic and Latin text for indexing and search. */
function normalize(text) {
  const AR = /^[؀-ۿ]/;
  return String(text || '')
    .toLowerCase()
    .replace(/ًا(?=\s|$)|اً(?=\s|$)/g, '')          // tanween alef: "متجرًا" -> "متجر"
    .replace(/[ً-ٰٟـ]/g, '')                         // tashkeel, superscript alef, tatweel
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ').filter(Boolean)
    // light stemming: drop the article and attached particles ("ال", "وال", "بال", "فال", "كال", "لل", "ولل")
    .map((w) => (AR.test(w) && w.length > 4 ? w.replace(/^(?:[وفبك]?ال|و?لل)(?=[؀-ۿ]{2,})/, '') : w))
    .join(' ');
}

const STOP = new Set(normalize('أريد اريد تطبيق موقع صفحة لي مع في من على الى إلى عن و او أو هذا هذه the a an and or for with to of in on app page website make build create want need i me my please').split(' '));

function ftsQuery(text, max = 12) {
  const words = [...new Set(normalize(text).split(' ').filter((w) => w.length > 1 && !STOP.has(w)))].slice(0, max);
  return words.length ? words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ') : null;
}

/** Pull reusable parts out of a finished HTML app. */
function extractComponents(html, max = 6) {
  const out = [];
  const re = /<(section|form|table|nav|header|dialog)\b[^>]*>[\s\S]*?<\/\1>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < max) {
    const block = m[0];
    if (block.length < 200 || block.length > 6000) continue;
    const heading = (block.match(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i) || [])[1];
    const id = (block.match(/\bid="([^"]+)"/) || [])[1];
    const title = `${m[1].toLowerCase()}: ${String(heading || id || '').replace(/<[^>]+>/g, '').trim().slice(0, 80)}`;
    out.push({ title, content: block });
  }
  return out;
}

class Memory {
  constructor({ db }) {
    this.db = db;
    ownerColumnToUserId(db, ['memory_items']);
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}', user_id TEXT, project_id TEXT, shared INTEGER NOT NULL DEFAULT 0,
        uses INTEGER NOT NULL DEFAULT 0, score REAL, created INTEGER NOT NULL, last_used INTEGER, hash TEXT NOT NULL UNIQUE);
      CREATE INDEX IF NOT EXISTS memory_owner ON memory_items(user_id, kind);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title, tags, body, tokenize='unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS model_perf (
        role TEXT NOT NULL, model_id TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0,
        score_sum REAL NOT NULL DEFAULT 0, ms_sum INTEGER NOT NULL DEFAULT 0, last INTEGER, PRIMARY KEY (role, model_id));
    `);
    // Tenant isolation: a subscriber's items are never shared with other subscribers (only platform items can be).
    db.exec('UPDATE memory_items SET shared=0 WHERE shared=1 AND user_id IS NOT NULL');
  }

  /** Add an item; identical content for the same owner is stored once (its use count rises instead). */
  add({ kind, title, tags = '', content, meta = {}, ownerId = null, projectId = null, shared = false, score = null, searchText = '' }) {
    if (!KINDS.includes(kind)) throw new Error(`unknown memory kind ${kind}`);
    content = String(content || '');
    if (!content.trim()) return null;
    const hash = crypto.createHash('sha256').update(`${kind}\0${ownerId || ''}\0${content}`).digest('hex');
    const old = this.db.prepare('SELECT id FROM memory_items WHERE hash=?').get(hash);
    if (old) { this.db.prepare('UPDATE memory_items SET uses=uses+1, last_used=? WHERE id=?').run(Date.now(), old.id); return old.id; }
    const r = this.db.prepare('INSERT INTO memory_items(kind,title,tags,content,meta,user_id,project_id,shared,score,created,hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(kind, String(title).slice(0, 200), String(tags).slice(0, 500), content.slice(0, 300000), JSON.stringify(meta), ownerId, projectId, shared ? 1 : 0, score, Date.now(), hash);
    const id = Number(r.lastInsertRowid);
    const body = normalize(`${searchText} ${kind === 'template' || kind === 'component' ? content.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ') : content}`).slice(0, 20000);
    this.db.prepare('INSERT INTO memory_fts(rowid,title,tags,body) VALUES(?,?,?,?)').run(id, normalize(title), normalize(tags), body);
    return id;
  }

  /** Full-text search over the items this user may see: their own + platform items (no owner) marked shared. Never another subscriber's. */
  search(text, { ownerId = null, kinds = null, limit = 5, admin = false } = {}) {
    const q = ftsQuery(text);
    if (!q) return [];
    const kindSql = kinds && kinds.length ? `AND m.kind IN (${kinds.map(() => '?').join(',')})` : '';
    const scope = admin ? '' : 'AND ((m.shared=1 AND m.user_id IS NULL) OR m.user_id IS ?)';
    const rows = this.db.prepare(`SELECT m.*, bm25(memory_fts, 4.0, 2.0, 1.0) AS rank FROM memory_fts JOIN memory_items m ON m.id = memory_fts.rowid
      WHERE memory_fts MATCH ? ${kindSql} ${scope} ORDER BY rank LIMIT ?`)
      .all(q, ...(kinds || []), ...(admin ? [] : [ownerId]), limit);
    return rows.map((r) => ({ ...this.view(r), rank: r.rank }));
  }

  markUsed(ids) { const st = this.db.prepare('UPDATE memory_items SET uses=uses+1, last_used=? WHERE id=?'); for (const id of ids) st.run(Date.now(), id); }
  get(id) { const r = this.db.prepare('SELECT * FROM memory_items WHERE id=?').get(id); return r ? { ...this.view(r), content: r.content } : null; }
  view(r) { return { id: r.id, kind: r.kind, title: r.title, tags: r.tags, meta: JSON.parse(r.meta || '{}'), ownerId: r.user_id, projectId: r.project_id, shared: !!r.shared, uses: r.uses, score: r.score, created: r.created, lastUsed: r.last_used, size: (r.content || '').length, content: r.content }; }
  list({ kind = null, limit = 100 } = {}) {
    const rows = kind ? this.db.prepare('SELECT * FROM memory_items WHERE kind=? ORDER BY id DESC LIMIT ?').all(kind, limit) : this.db.prepare('SELECT * FROM memory_items ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => { const v = this.view(r); v.content = v.content.slice(0, 400); return v; });
  }
  // Only platform items (no owner) can be shared; a subscriber's item stays private to them.
  setShared(id, shared) { return this.db.prepare('UPDATE memory_items SET shared=? WHERE id=? AND (user_id IS NULL OR ?=0)').run(shared ? 1 : 0, id, shared ? 1 : 0).changes > 0; }
  remove(id) { this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(id); return this.db.prepare('DELETE FROM memory_items WHERE id=?').run(id).changes > 0; }
  stats() {
    const byKind = Object.fromEntries(this.db.prepare('SELECT kind, COUNT(*) n, SUM(uses) uses, SUM(LENGTH(content)) bytes FROM memory_items GROUP BY kind').all().map((r) => [r.kind, { items: r.n, reuses: r.uses || 0, bytes: r.bytes || 0 }]));
    const t = this.db.prepare('SELECT COUNT(*) n, SUM(uses) uses, SUM(shared) shared FROM memory_items').get();
    return { items: t.n, reuses: t.uses || 0, shared: t.shared || 0, byKind };
  }

  // ---------- model performance per role ----------
  recordPerf(role, modelId, { ok, score = null, ms = 0 }) {
    if (!role || !modelId) return;
    this.db.prepare(`INSERT INTO model_perf(role,model_id,runs,ok,score_sum,ms_sum,last) VALUES(?,?,1,?,?,?,?)
      ON CONFLICT(role,model_id) DO UPDATE SET runs=runs+1, ok=ok+excluded.ok, score_sum=score_sum+excluded.score_sum, ms_sum=ms_sum+excluded.ms_sum, last=excluded.last`)
      .run(role, modelId, ok ? 1 : 0, score == null ? (ok ? 1 : 0) : score, Math.round(ms), Date.now());
  }
  perf() {
    return this.db.prepare('SELECT * FROM model_perf ORDER BY role, model_id').all().map((r) => ({ role: r.role, modelId: r.model_id, runs: r.runs, successRate: r.runs ? +(r.ok / r.runs).toFixed(2) : 0, avgScore: r.runs ? +(r.score_sum / r.runs).toFixed(2) : 0, avgMs: r.runs ? Math.round(r.ms_sum / r.runs) : 0, last: r.last }));
  }
  /** The model that proved best for a role, among the given candidates (needs at least minRuns runs). */
  bestFor(role, candidates, { minRuns = 3, minSuccess = 0.6 } = {}) {
    const rows = this.perf().filter((p) => p.role === role && candidates.includes(p.modelId) && p.runs >= minRuns && p.successRate >= minSuccess);
    rows.sort((a, b) => b.avgScore - a.avgScore || b.successRate - a.successRate || a.avgMs - b.avgMs);
    return rows[0] || null;
  }
}

module.exports = { Memory, normalize, ftsQuery, extractComponents, KINDS };
