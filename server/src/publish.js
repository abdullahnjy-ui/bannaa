// Bannaa Publish (Publish Center): the publishing workflow on top of Bannaa Cloud.
// Bannaa Cloud stays the only hosting system (sites, revisions, routes, app host, domains,
// HTTPS via Caddy). This layer adds what a publish needs around it:
//   - gate: a version is published only when no build is running for the project and the
//     automatic checks pass (same mechanical review the AI Core uses);
//   - live check: after every change the app host is asked for the app, and the bytes it
//     serves are compared with the published file (or the 503 page for a stopped app);
//   - log: every publish action and every refusal or error, per app and per user;
//   - one overview per user (status, address, domains, revisions, checks, traffic, quota).
'use strict';
const { ownerColumnToUserId } = require('./dbutil');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { reviewHtml } = require('./core');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
class PublishError extends Error { constructor(code, message, status = 400, extra = {}) { super(message); Object.assign(this, { code, status }, extra); } }

class PublishCenter {
  /**
   * appHostUrl: where this server reaches the app host's public listener (e.g. http://app-host:8090).
   * appHostInternalUrl: its internal listener (/stats). Both optional; without them the live check says "not checked".
   */
  constructor({ cloud, store, engine, auth, appHostUrl = '', appHostInternalUrl = '', selfUrl = '', log = () => {} }) {
    // Path mode (cloud.pathBase set): apps are checked at <selfUrl>/apps/<id>/ on this same server.
    if (cloud.pathBase && selfUrl && !appHostUrl) { appHostUrl = selfUrl; this.pathMode = true; }
    Object.assign(this, { cloud, store, engine, auth, db: auth.db, log, appHostUrl: appHostUrl.replace(/\/+$/, ''), appHostInternalUrl: appHostInternalUrl.replace(/\/+$/, '') });
    ownerColumnToUserId(this.db, ['publish_log']);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS publish_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user_id TEXT, by_id TEXT, site_id TEXT, project_id TEXT,
        action TEXT NOT NULL, ok INTEGER NOT NULL, rev INTEGER, project_version INTEGER, code TEXT, message TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS publish_log_owner ON publish_log(user_id, at);
      CREATE INDEX IF NOT EXISTS publish_log_site ON publish_log(site_id, at);
      CREATE TABLE IF NOT EXISTS publish_checks (
        site_id TEXT NOT NULL, rev INTEGER NOT NULL, score REAL, errors INTEGER, warnings INTEGER, issues TEXT, at INTEGER NOT NULL,
        PRIMARY KEY (site_id, rev));
      CREATE TABLE IF NOT EXISTS publish_health (
        site_id TEXT PRIMARY KEY, at INTEGER NOT NULL, ok INTEGER, status INTEGER, expected TEXT, detail TEXT);
    `);
  }

  record({ user, ownerId, siteId = null, projectId = null, action, ok, rev = null, projectVersion = null, code = null, message = null, detail = null }) {
    this.db.prepare('INSERT INTO publish_log(at,user_id,by_id,site_id,project_id,action,ok,rev,project_version,code,message,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(Date.now(), ownerId || (user && user.id) || null, user ? user.id : null, siteId, projectId, action, ok ? 1 : 0, rev, projectVersion, code, message ? String(message).slice(0, 500) : null, detail ? JSON.stringify(detail).slice(0, 4000) : null);
  }
  history({ ownerId = null, siteId = null, limit = 100 } = {}) {
    const where = [], args = [];
    if (ownerId) { where.push('user_id=?'); args.push(ownerId); }
    if (siteId) { where.push('site_id=?'); args.push(siteId); }
    return this.db.prepare(`SELECT * FROM publish_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit)
      .map((r) => ({ id: r.id, at: r.at, ownerId: r.user_id, byId: r.by_id, siteId: r.site_id, projectId: r.project_id, action: r.action, ok: !!r.ok, rev: r.rev, projectVersion: r.project_version, code: r.code, message: r.message, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  // ---------- checks before publishing ----------
  /** What would happen if this version were published now: blocking problems and warnings. Changes nothing. */
  preflight(user, { projectId, version }) {
    const blockers = [], warnings = [];
    const pr = this.store.getProject(user.id, projectId);
    if (!this.cloud.canPublish(user)) blockers.push({ code: 'no_permission', message: 'Your account is not allowed to publish apps.' });
    if (!pr || pr.archived) return { ok: false, blockers: [{ code: 'not_found', message: 'Project not found' }], warnings };
    const n = version ? +version : pr.cur;
    const html = n ? this.store.getVersion(user.id, projectId, n) : null;
    if (html == null) return { ok: false, blockers: [...blockers, { code: 'no_version', message: 'This project has no finished version to publish yet.' }], warnings };
    const running = this.store.listJobs((j) => j.ownerId === user.id && j.projectId === projectId && j.status === 'running');
    if (running.length) blockers.push({ code: 'build_running', message: 'A build is still running for this project. Publish when it has finished.' });
    const review = reviewHtml(html);
    for (const i of review.issues) (i.severity === 'error' ? blockers : warnings).push({ code: i.code, message: i.message, check: true });
    const bytes = Buffer.byteLength(html);
    const site = this.db.prepare('SELECT * FROM sites WHERE user_id=? AND project_id=?').get(user.id, projectId);
    const q = this.cloud.quota(user), u = this.cloud.usage(user.id, { fresh: true });
    if (u.total + bytes > q.storageMB * 1048576) blockers.push({ code: 'quota_storage', message: `Storage limit reached (${q.storageMB} MB).` });
    if (!site && this.db.prepare('SELECT COUNT(*) n FROM sites WHERE user_id=?').get(user.id).n >= q.maxSites) blockers.push({ code: 'quota_sites', message: `You can publish up to ${q.maxSites} apps.` });
    if (site && site.status === 'suspended') blockers.push({ code: 'suspended', message: 'This app was suspended by an administrator.' });
    return { ok: blockers.length === 0, version: n, bytes, review: { score: review.score, errors: review.errors, warnings: review.warnings }, blockers, warnings, site: site ? { id: site.id, slug: site.slug, rev: site.rev, projectVersion: site.project_version } : null };
  }

  // ---------- publish / update ----------
  async publish(user, { projectId, slug, version }) {
    const pre = this.preflight(user, { projectId, version });
    const action = pre.site ? 'update' : 'publish';
    if (!pre.ok) {
      const b = pre.blockers[0];
      this.record({ user, siteId: pre.site && pre.site.id, projectId, action, ok: false, projectVersion: pre.version, code: b.code, message: pre.blockers.map((x) => x.message).join(' | '), detail: { blockers: pre.blockers } });
      throw new PublishError(b.check ? 'checks_failed' : b.code, b.check ? 'The automatic checks found problems that would break the published app. Fix them (the editor\'s "Fix" can do it) and publish again.' : b.message, b.code === 'no_permission' || b.code === 'suspended' ? 403 : 409, { blockers: pre.blockers, warnings: pre.warnings });
    }
    let site;
    try { site = this.cloud.publish(user, { projectId, slug, version: pre.version }); }
    catch (e) { this.record({ user, siteId: pre.site && pre.site.id, projectId, action, ok: false, projectVersion: pre.version, code: e.code || 'error', message: e.message }); throw e; }
    const html = this.store.getVersion(user.id, projectId, pre.version);
    const rv = reviewHtml(html);
    this.db.prepare('INSERT OR REPLACE INTO publish_checks(site_id,rev,score,errors,warnings,issues,at) VALUES(?,?,?,?,?,?,?)').run(site.id, site.rev, rv.score, rv.errors, rv.warnings, JSON.stringify(rv.issues), Date.now());
    const live = await this.liveCheck(site.id);
    this.record({ user, siteId: site.id, projectId, action, ok: true, rev: site.rev, projectVersion: pre.version, message: site.url, detail: { url: site.url, bytes: pre.bytes, review: pre.review, warnings: pre.warnings.map((w) => w.code), live } });
    return { ...this.view(site.id), warnings: pre.warnings };
  }

  // ---------- other actions (all through Bannaa Cloud, all logged) ----------
  async act(user, siteId, action, arg = {}) {
    const s0 = this.cloud.getSite(siteId);
    const base = { user, ownerId: s0 && s0.user_id, siteId, projectId: s0 && s0.project_id, action };
    try {
      let out;
      if (action === 'rollback') out = this.cloud.rollback(user, siteId, +arg.rev);
      else if (['stop', 'start', 'suspend', 'resume'].includes(action)) out = this.cloud.setStatus(user, siteId, action, arg.reason);
      else if (action === 'delete') { const site = this.cloud.ownSite(user, siteId); out = this.cloud.unpublish(user, siteId); this.db.prepare('DELETE FROM publish_health WHERE site_id=?').run(site.id); this.record({ ...base, ok: true, message: `${site.slug} deleted (project kept)` }); return out; }
      else if (action === 'domain_add') out = this.cloud.addDomain(user, siteId, arg.domain);
      else if (action === 'domain_remove') out = this.cloud.removeDomain(user, siteId, arg.domain);
      else if (action === 'domain_verify') out = await this.cloud.verifyDomain(user, siteId, arg.domain);
      else if (action === 'check') out = this.cloud.siteView(this.cloud.ownSite(user, siteId));
      else throw new PublishError('bad_action', 'Unknown action');
      const live = ['rollback', 'stop', 'start', 'suspend', 'resume', 'check'].includes(action) ? await this.liveCheck(siteId) : null;
      const d = action.startsWith('domain_') ? (out.domains || []).find((x) => x.domain === String(arg.domain || '').toLowerCase()) : null;
      const ok = action === 'domain_verify' ? !!(d && d.verified) : action === 'check' ? !!(live && live.ok) : true;
      this.record({ ...base, ok, rev: out.rev || null, projectVersion: out.projectVersion || null, code: ok ? null : action === 'check' ? 'live_check_failed' : 'dns', message: action.startsWith('domain_') ? `${arg.domain}${d && d.lastError && !ok ? ': ' + d.lastError : ''}` : live && !live.ok ? live.detail : null, detail: live ? { live } : null });
      return this.view(siteId);
    } catch (e) {
      this.record({ ...base, ok: false, code: e.code || 'error', message: e.message });
      throw e;
    }
  }

  // ---------- live check through the app host ----------
  hostGet(host, urlPath = '/') {
    return new Promise((resolve) => {
      const u = new URL(this.appHostUrl + urlPath);
      const req = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname, method: 'GET', headers: { host }, timeout: 5000 }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', (e) => resolve({ error: e.code || e.message })); req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
      req.end();
    });
  }
  /** Ask the app host for the app exactly as a visitor would (by host name) and compare with what was published. */
  async liveCheck(siteId) {
    const s = this.cloud.getSite(siteId);
    if (!s) return null;
    let res;
    if (!this.appHostUrl) res = { ok: null, detail: 'not checked: APP_HOST_URL is not configured' };
    else {
      const host = `${s.slug}.${this.cloud.appsDomain}`;
      const want = s.status === 'running' ? 200 : s.status === 'stopped' ? 503 : 451;
      const file = path.join(this.cloud.sitesDir, s.id, `${s.rev}.html`);
      const wantHash = s.status === 'running' && fs.existsSync(file) ? sha(fs.readFileSync(file, 'utf8')) : null;
      // the app host reloads its routing table about once a second: give a change a few seconds to appear
      let r;
      for (let i = 0; i < 12; i++) {
        r = await this.hostGet(host, this.pathMode ? `/apps/${s.id}` : '/');
        if (!r.error && r.status === want && (!wantHash || sha(r.body) === wantHash)) break;
        await new Promise((ok) => setTimeout(ok, 400));
      }
      if (r.error) res = { ok: false, status: null, detail: `app host unreachable: ${r.error}` };
      else {
        const same = !wantHash || sha(r.body) === wantHash;
        const isolated = /sandbox/.test(String(r.headers['content-security-policy'] || '')) && !r.headers['set-cookie'];
        res = { ok: r.status === want && same && (s.status !== 'running' || isolated), status: r.status, expected: want, sameContent: same, isolated, detail: r.status !== want ? `HTTP ${r.status}, expected ${want}` : !same ? 'served content differs from the published revision' : s.status === 'running' && !isolated ? 'isolation headers missing' : 'ok' };
      }
    }
    this.db.prepare('INSERT OR REPLACE INTO publish_health(site_id,at,ok,status,expected,detail) VALUES(?,?,?,?,?,?)').run(s.id, Date.now(), res.ok == null ? null : res.ok ? 1 : 0, res.status || null, String(res.expected || ''), res.detail);
    return { ...res, at: Date.now() };
  }
  async traffic() {
    if (!this.appHostInternalUrl) return null;
    try { const r = await fetch(this.appHostInternalUrl + '/stats', { signal: AbortSignal.timeout(2000) }); return r.ok ? (await r.json()).bySite || {} : null; } catch { return null; }
  }

  // ---------- overview ----------
  view(siteId, traffic = null) {
    const s = this.cloud.getSite(siteId);
    if (!s) return null;
    const v = this.cloud.siteView(s);
    const checks = Object.fromEntries(this.db.prepare('SELECT * FROM publish_checks WHERE site_id=?').all(s.id).map((c) => [c.rev, { score: c.score, errors: c.errors, warnings: c.warnings }]));
    v.revisions = v.revisions.map((r) => ({ ...r, check: checks[r.rev] || null, live: r.rev === s.rev }));
    const h = this.db.prepare('SELECT * FROM publish_health WHERE site_id=?').get(s.id);
    v.health = h ? { at: h.at, ok: h.ok == null ? null : !!h.ok, status: h.status, detail: h.detail } : null;
    v.traffic = traffic && traffic[s.id] ? traffic[s.id] : null;
    v.lastLog = this.history({ siteId: s.id, limit: 5 });
    const pr = this.store.getProject(s.user_id, s.project_id);
    v.projectName = pr ? pr.name : s.project_id;
    v.latestProjectVersion = pr ? pr.cur : null;
    v.updateAvailable = !!(pr && pr.cur && pr.cur !== s.project_version);
    return v;
  }
  async overview(user) {
    const traffic = await this.traffic();
    const sites = this.db.prepare('SELECT id FROM sites WHERE user_id=? ORDER BY updated DESC').all(user.id).map((r) => this.view(r.id, traffic));
    const published = new Set(sites.map((s) => s.projectId));
    const projects = this.store.listProjects(user.id).filter((p) => !published.has(p.id) && p.cur).map((p) => ({ id: p.id, name: p.name, cur: p.cur, updated: p.updated }));
    return { appsDomain: this.cloud.appsDomain, scheme: this.cloud.scheme, canPublish: this.cloud.canPublish(user), quota: this.cloud.quota(user), usage: this.cloud.usage(user.id, { fresh: true }), sites, unpublished: projects, log: this.history({ ownerId: user.id, limit: 50 }), liveChecks: !!this.appHostUrl };
  }
  async adminOverview() {
    const traffic = await this.traffic();
    return { sites: this.db.prepare('SELECT id FROM sites ORDER BY updated DESC LIMIT 500').all().map((r) => this.view(r.id, traffic)), log: this.history({ limit: 200 }), failures24h: this.db.prepare('SELECT COUNT(*) n FROM publish_log WHERE ok=0 AND at>?').get(Date.now() - 86400000).n };
  }
}

module.exports = { PublishCenter, PublishError };
