// Bannaa Cloud: per-user storage accounting and quotas, publishing project
// versions as hosted sites, custom domains with DNS ownership checks, project
// backups/restores and full platform backups.
//
// Published files are immutable copies (data/sites/<siteId>/<rev>.html), so editing
// a project never changes a live site until the owner publishes again. The app host
// (a separate, locked-down process) reads only data/sites/ and routes.json.
'use strict';
const { ownerColumnToUserId } = require('./dbutil');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const dnsDefault = require('node:dns').promises;

const RESERVED = new Set(['www', 'api', 'app', 'apps', 'admin', 'control', 'mail', 'smtp', 'ftp', 'ns1', 'ns2', 'cdn', 'static', 'assets', 'bannaa', 'status', 'docs', 'help', 'support', 'blog', 'dashboard', 'login', 'auth', 'root', 'test']);
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_SITE_BYTES = 3 * 1024 * 1024;

class CloudError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

function dirSize(p) {
  let n = 0;
  let st; try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  for (const f of fs.readdirSync(p)) n += dirSize(path.join(p, f));
  return n;
}

class Cloud {
  /**
   * appsDomain: e.g. "bannaa-apps.com" (sites live at <slug>.<appsDomain>);
   * platformDomain: the platform's own domain (custom domains may not use it);
   * appsTargets: { cname: 'apps.bannaa-apps.com', ipv4: ['203.0.113.10'] } a custom domain must point to;
   * resolver: DNS functions (injectable for tests).
   */
  constructor({ store, auth, pathBase = '', appsDomain = 'apps.localhost', platformDomain = '', appsTargets = {}, resolver = dnsDefault, publicScheme = 'https', log = () => {} }) {
    this.store = store; this.auth = auth; this.db = auth.db; this.log = log;
    this.pathBase = String(pathBase || '').replace(/\/+$/, '');
    this.appsDomain = appsDomain.toLowerCase(); this.platformDomain = (platformDomain || '').toLowerCase();
    this.targets = { cname: (appsTargets.cname || '').toLowerCase().replace(/\.$/, ''), ipv4: appsTargets.ipv4 || [] };
    this.resolver = resolver; this.scheme = publicScheme;
    this.sitesDir = store.p('sites'); this.backupsDir = store.p('backups'); this.platformBackupsDir = store.p('platform-backups');
    for (const d of [this.sitesDir, this.backupsDir, this.platformBackupsDir]) fs.mkdirSync(d, { recursive: true });
    ownerColumnToUserId(this.db, ['sites', 'domains', 'backups']);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites(
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
        rev INTEGER NOT NULL DEFAULT 0, project_version INTEGER, status TEXT NOT NULL DEFAULT 'running',
        suspended_reason TEXT, bytes INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS sites_project ON sites(user_id, project_id);
      CREATE TABLE IF NOT EXISTS site_revisions(site_id TEXT NOT NULL, rev INTEGER NOT NULL, project_version INTEGER, bytes INTEGER, at INTEGER NOT NULL, PRIMARY KEY(site_id, rev));
      CREATE TABLE IF NOT EXISTS domains(
        domain TEXT PRIMARY KEY, site_id TEXT NOT NULL, user_id TEXT NOT NULL, token TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0, pointing INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
        last_check INTEGER, last_error TEXT);
      CREATE TABLE IF NOT EXISTS backups(
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT, kind TEXT NOT NULL, file TEXT NOT NULL,
        bytes INTEGER NOT NULL, created INTEGER NOT NULL, note TEXT);
    `);
    const cols = this.db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('can_publish')) this.db.exec('ALTER TABLE users ADD COLUMN can_publish INTEGER NOT NULL DEFAULT 1');
    this.usageCache = new Map();
    this.writeRoutes();
  }

  // ---------- routing table read by the app host ----------
  writeRoutes() {
    const sites = this.db.prepare('SELECT id, slug, rev, status FROM sites').all();
    const hosts = {};
    for (const s of sites) hosts[`${s.slug}.${this.appsDomain}`] = { site: s.id, rev: s.rev, status: s.status };
    for (const d of this.db.prepare('SELECT d.domain, s.id, s.rev, s.status FROM domains d JOIN sites s ON s.id=d.site_id WHERE d.verified=1').all()) hosts[d.domain] = { site: d.id, rev: d.rev, status: d.status, custom: true };
    // sites: the same table by site id, for the /apps/{id} path mode (single-port hosts such as Render).
    const byId = Object.fromEntries(sites.map((s) => [s.id, { rev: s.rev, status: s.status }]));
    this.store.writeJSON(path.join(this.sitesDir, 'routes.json'), { at: Date.now(), appsDomain: this.appsDomain, hosts, sites: byId });
  }

  urlFor(slug, id) { return this.pathBase && id ? `${this.pathBase}/apps/${id}` : `${this.scheme}://${slug}.${this.appsDomain}`; }
  siteView(s) {
    if (!s) return null;
    const domains = this.db.prepare('SELECT domain, verified, pointing, last_check, last_error, token FROM domains WHERE site_id=?').all(s.id)
      .map((d) => ({ domain: d.domain, verified: !!d.verified, pointing: !!d.pointing, lastCheck: d.last_check, lastError: d.last_error, txtName: `_bannaa-challenge.${d.domain}`, txtValue: `bannaa-verify=${d.token}` }));
    const revisions = this.db.prepare('SELECT rev, project_version, bytes, at FROM site_revisions WHERE site_id=? ORDER BY rev DESC LIMIT 20').all(s.id);
    return { id: s.id, ownerId: s.user_id, projectId: s.project_id, slug: s.slug, url: this.urlFor(s.slug, s.id), appPath: `/apps/${s.id}`, rev: s.rev, projectVersion: s.project_version, status: s.status, suspendedReason: s.suspended_reason, bytes: s.bytes, created: s.created, updated: s.updated, domains, revisions, dnsTarget: { cname: this.targets.cname || `${s.slug}.${this.appsDomain}`, ipv4: this.targets.ipv4 } };
  }
  getSite(id) { return this.db.prepare('SELECT * FROM sites WHERE id=?').get(id); }
  ownSite(user, id) {
    const s = this.getSite(id);
    if (!s) throw new CloudError('not_found', 'Site not found', 404);
    // another subscriber's app: refused, and the caller logs it
    if (s.user_id !== user.id && user.role !== 'admin') { this.log('forbidden_access', { userId: user.id, detail: `site ${id}` }); throw new CloudError('forbidden', 'ليس لديك صلاحية الوصول إلى هذا التطبيق.', 403); }
    return s;
  }
  listSites(ownerId) { return this.db.prepare('SELECT * FROM sites WHERE user_id=? ORDER BY updated DESC').all(ownerId).map((s) => this.siteView(s)); }
  listAllSites() { return this.db.prepare('SELECT * FROM sites ORDER BY updated DESC LIMIT 1000').all().map((s) => this.siteView(s)); }

  // ---------- storage & quotas ----------
  usage(ownerId, { fresh = false } = {}) {
    const c = this.usageCache.get(ownerId);
    if (!fresh && c && Date.now() - c.at < 30000) return c.v;
    const projects = dirSize(this.store.p('projects', ownerId));
    const sites = this.db.prepare('SELECT id FROM sites WHERE user_id=?').all(ownerId).reduce((a, s) => a + dirSize(path.join(this.sitesDir, s.id)), 0);
    const backups = dirSize(path.join(this.backupsDir, ownerId));
    const v = { projects, sites, backups, total: projects + sites + backups };
    this.usageCache.set(ownerId, { at: Date.now(), v });
    return v;
  }
  quota(user) {
    const L = this.auth.limitsFor(user);
    return { storageMB: L.storageMB ?? 500, maxSites: L.maxSites ?? 5, maxDomains: L.maxDomains ?? 2 };
  }
  ensureSpace(user, extraBytes) {
    const q = this.quota(user), u = this.usage(user.id, { fresh: true });
    if (u.total + extraBytes > q.storageMB * 1048576) throw new CloudError('quota_storage', `Storage limit reached (${q.storageMB} MB). Delete old backups or sites, or ask an admin for more space.`, 413);
  }
  canPublish(user) { const r = this.db.prepare('SELECT can_publish FROM users WHERE id=?').get(user.id); return !!(r && r.can_publish); }

  // ---------- publish ----------
  publish(user, { projectId, slug, version }) {
    if (!this.canPublish(user)) throw new CloudError('no_permission', 'Your account is not allowed to publish apps.', 403);
    const pr = this.store.getProject(user.id, projectId);
    if (!pr || pr.archived) throw new CloudError('not_found', 'Project not found', 404);
    const n = version ? +version : pr.cur;
    if (!n || n < 1 || n > (pr.versions || []).length) throw new CloudError('no_version', 'This project has no version to publish yet.');
    const html = this.store.getVersion(user.id, projectId, n);
    if (html == null) throw new CloudError('no_version', 'Version file missing');
    const bytes = Buffer.byteLength(html);
    if (bytes > MAX_SITE_BYTES) throw new CloudError('too_large', 'The app is larger than 3 MB.');
    let site = this.db.prepare('SELECT * FROM sites WHERE user_id=? AND project_id=?').get(user.id, projectId);
    if (!site) {
      slug = String(slug || '').trim().toLowerCase();
      if (!SLUG_RE.test(slug)) throw new CloudError('bad_slug', 'Address must be 3-40 characters: lowercase letters, digits and hyphens.');
      if (RESERVED.has(slug)) throw new CloudError('slug_reserved', 'This address is reserved.');
      if (this.db.prepare('SELECT 1 FROM sites WHERE slug=?').get(slug)) throw new CloudError('slug_taken', 'This address is already taken.', 409);
      const count = this.db.prepare('SELECT COUNT(*) n FROM sites WHERE user_id=?').get(user.id).n;
      if (count >= this.quota(user).maxSites) throw new CloudError('quota_sites', `You can publish up to ${this.quota(user).maxSites} apps.`, 403);
    } else if (site.status === 'suspended') throw new CloudError('suspended', 'This app was suspended by an administrator.', 403);
    this.ensureSpace(user, bytes);
    const t = Date.now();
    if (!site) {
      const id = 's' + crypto.randomBytes(8).toString('hex');
      this.db.prepare('INSERT INTO sites(id, user_id, project_id, slug, rev, project_version, status, bytes, created, updated) VALUES(?,?,?,?,0,?,?,?,?,?)').run(id, user.id, projectId, slug, n, 'running', bytes, t, t);
      site = this.getSite(id);
    }
    const rev = site.rev + 1;
    const dir = path.join(this.sitesDir, site.id); fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${rev}.tmp`); fs.writeFileSync(tmp, html); fs.renameSync(tmp, path.join(dir, `${rev}.html`));
    this.db.prepare('INSERT INTO site_revisions(site_id, rev, project_version, bytes, at) VALUES(?,?,?,?,?)').run(site.id, rev, n, bytes, t);
    this.db.prepare("UPDATE sites SET rev=?, project_version=?, bytes=?, updated=?, status=CASE WHEN status='suspended' THEN status ELSE 'running' END WHERE id=?").run(rev, n, bytes, t, site.id);
    this.usageCache.delete(user.id); this.writeRoutes();
    this.log('site_published', { userId: user.id, detail: { site: site.id, slug: site.slug, rev, projectVersion: n } });
    return this.siteView(this.getSite(site.id));
  }
  rollback(user, siteId, rev) {
    const s = this.ownSite(user, siteId);
    if (!this.db.prepare('SELECT 1 FROM site_revisions WHERE site_id=? AND rev=?').get(s.id, rev) || !fs.existsSync(path.join(this.sitesDir, s.id, `${rev}.html`))) throw new CloudError('bad_rev', 'Unknown revision');
    const r = this.db.prepare('SELECT * FROM site_revisions WHERE site_id=? AND rev=?').get(s.id, rev);
    this.db.prepare('UPDATE sites SET rev=?, project_version=?, bytes=?, updated=? WHERE id=?').run(rev, r.project_version, r.bytes, Date.now(), s.id);
    this.writeRoutes(); this.log('site_rollback', { userId: user.id, detail: { site: s.id, rev } });
    return this.siteView(this.getSite(s.id));
  }
  setStatus(user, siteId, action, reason) {
    const s = this.ownSite(user, siteId);
    const isAdmin = user.role === 'admin';
    let status = s.status;
    if (action === 'stop') status = s.status === 'suspended' ? 'suspended' : 'stopped';
    else if (action === 'start') { if (s.status === 'suspended' && !isAdmin) throw new CloudError('suspended', 'Suspended by an administrator.', 403); status = s.status === 'suspended' ? 'suspended' : 'running'; }
    else if (action === 'suspend') { if (!isAdmin) throw new CloudError('forbidden', 'Administrators only', 403); status = 'suspended'; }
    else if (action === 'resume') { if (!isAdmin) throw new CloudError('forbidden', 'Administrators only', 403); status = 'running'; }
    else throw new CloudError('bad_action', 'Unknown action');
    this.db.prepare('UPDATE sites SET status=?, suspended_reason=?, updated=? WHERE id=?').run(status, action === 'suspend' ? String(reason || '').slice(0, 300) : null, Date.now(), s.id);
    this.writeRoutes(); this.log('site_' + action, { userId: user.id, detail: { site: s.id, owner: s.user_id, reason: reason || null } });
    return this.siteView(this.getSite(s.id));
  }
  unpublish(user, siteId) {
    const s = this.ownSite(user, siteId);
    if (s.status === 'suspended' && user.role !== 'admin') throw new CloudError('suspended', 'Suspended by an administrator.', 403);
    this.db.prepare('DELETE FROM domains WHERE site_id=?').run(s.id);
    this.db.prepare('DELETE FROM site_revisions WHERE site_id=?').run(s.id);
    this.db.prepare('DELETE FROM sites WHERE id=?').run(s.id);
    fs.rmSync(path.join(this.sitesDir, s.id), { recursive: true, force: true }); // the project and its versions are untouched
    this.usageCache.delete(s.user_id); this.writeRoutes();
    this.log('site_unpublished', { userId: user.id, detail: { site: s.id, slug: s.slug } });
    return { ok: true };
  }

  // ---------- custom domains ----------
  addDomain(user, siteId, domain) {
    const s = this.ownSite(user, siteId);
    domain = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
    if (!HOST_RE.test(domain)) throw new CloudError('bad_domain', 'Enter a domain like shop.example.com');
    if (domain === this.appsDomain || domain.endsWith('.' + this.appsDomain) || (this.platformDomain && (domain === this.platformDomain || domain.endsWith('.' + this.platformDomain)))) throw new CloudError('bad_domain', 'This domain belongs to the platform.');
    if (this.db.prepare('SELECT 1 FROM domains WHERE domain=?').get(domain)) throw new CloudError('domain_taken', 'This domain is already connected to an app.', 409);
    if (this.db.prepare('SELECT COUNT(*) n FROM domains WHERE user_id=?').get(s.user_id).n >= this.quota(user).maxDomains) throw new CloudError('quota_domains', `You can connect up to ${this.quota(user).maxDomains} domains.`, 403);
    const token = crypto.randomBytes(16).toString('hex');
    this.db.prepare('INSERT INTO domains(domain, site_id, user_id, token, created) VALUES(?,?,?,?,?)').run(domain, s.id, s.user_id, token, Date.now());
    this.log('domain_added', { userId: user.id, detail: { site: s.id, domain } });
    return this.siteView(this.getSite(s.id));
  }
  removeDomain(user, siteId, domain) {
    const s = this.ownSite(user, siteId);
    this.db.prepare('DELETE FROM domains WHERE domain=? AND site_id=?').run(String(domain).toLowerCase(), s.id);
    this.writeRoutes(); this.log('domain_removed', { userId: user.id, detail: { site: s.id, domain } });
    return this.siteView(this.getSite(s.id));
  }
  /** Ownership: TXT _bannaa-challenge.<domain> = bannaa-verify=<token>. Routing: CNAME to our target or A record to our IPs. */
  async verifyDomain(user, siteId, domain) {
    const s = this.ownSite(user, siteId);
    const d = this.db.prepare('SELECT * FROM domains WHERE domain=? AND site_id=?').get(String(domain).toLowerCase(), s.id);
    if (!d) throw new CloudError('not_found', 'Domain not found', 404);
    let verified = false, pointing = false; const errs = [];
    try { const txt = (await this.resolver.resolveTxt(`_bannaa-challenge.${d.domain}`)).map((r) => r.join('')); verified = txt.includes(`bannaa-verify=${d.token}`); if (!verified) errs.push('TXT record found but the value does not match'); }
    catch (e) { errs.push(`TXT _bannaa-challenge.${d.domain}: ${e.code || e.message}`); }
    const targetCname = this.targets.cname || `${s.slug}.${this.appsDomain}`;
    try { const c = (await this.resolver.resolveCname(d.domain)).map((x) => x.toLowerCase().replace(/\.$/, '')); pointing = c.includes(targetCname) || c.includes(`${s.slug}.${this.appsDomain}`); } catch { /* maybe an A record */ }
    if (!pointing && this.targets.ipv4.length) { try { const a = await this.resolver.resolve4(d.domain); pointing = a.some((ip) => this.targets.ipv4.includes(ip)); } catch (e) { /* not pointing */ } }
    if (!pointing) errs.push(`${d.domain} does not point to ${targetCname}${this.targets.ipv4.length ? ' or ' + this.targets.ipv4.join(', ') : ''} yet`);
    this.db.prepare('UPDATE domains SET verified=?, pointing=?, last_check=?, last_error=? WHERE domain=?').run(verified && pointing ? 1 : 0, pointing ? 1 : 0, Date.now(), errs.join('; ') || null, d.domain);
    this.writeRoutes();
    this.log(verified && pointing ? 'domain_verified' : 'domain_verify_failed', { userId: user.id, detail: { domain: d.domain, errors: errs } });
    return this.siteView(this.getSite(s.id));
  }
  /** Caddy on-demand TLS "ask": only hosts we actually serve may get a certificate. */
  allowCertificate(host) {
    host = String(host || '').toLowerCase();
    if (this.db.prepare('SELECT 1 FROM domains WHERE domain=? AND verified=1').get(host)) return true;
    if (host.endsWith('.' + this.appsDomain)) return !!this.db.prepare('SELECT 1 FROM sites WHERE slug=?').get(host.slice(0, -(this.appsDomain.length + 1)));
    return false;
  }

  // ---------- project backups ----------
  backupProject(user, projectId, note = 'manual') {
    const pr = this.store.getProject(user.id, projectId);
    if (!pr) throw new CloudError('not_found', 'Project not found', 404);
    const bundle = { format: 'bannaa-project-backup/1', createdAt: new Date().toISOString(), project: pr, versions: (pr.versions || []).map((v) => ({ ...v, html: this.store.getVersion(user.id, projectId, v.n) })) };
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(bundle)));
    this.ensureSpace(user, gz.length);
    const id = 'b' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const dir = path.join(this.backupsDir, user.id); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.json.gz`); fs.writeFileSync(file, gz);
    this.db.prepare('INSERT INTO backups(id, user_id, project_id, kind, file, bytes, created, note) VALUES(?,?,?,?,?,?,?,?)').run(id, user.id, projectId, 'project', file, gz.length, Date.now(), String(note).slice(0, 120));
    // keep the newest 10 backups per project
    for (const old of this.db.prepare("SELECT * FROM backups WHERE user_id=? AND project_id=? AND kind='project' ORDER BY created DESC LIMIT -1 OFFSET 10").all(user.id, projectId)) this.deleteBackupRow(old);
    this.usageCache.delete(user.id);
    this.log('backup_created', { userId: user.id, detail: { id, projectId, bytes: gz.length } });
    return { id, projectId, bytes: gz.length, created: Date.now(), note };
  }
  deleteBackupRow(b) { fs.rmSync(b.file, { force: true }); this.db.prepare('DELETE FROM backups WHERE id=?').run(b.id); }
  listBackups(ownerId) { return this.db.prepare("SELECT id, project_id projectId, bytes, created, note FROM backups WHERE user_id=? AND kind='project' ORDER BY created DESC LIMIT 200").all(ownerId); }
  deleteBackup(user, id) {
    const b = this.db.prepare('SELECT * FROM backups WHERE id=?').get(id);
    if (!b || (b.user_id !== user.id && user.role !== 'admin')) throw new CloudError('not_found', 'Backup not found', 404);
    this.deleteBackupRow(b); this.usageCache.delete(b.user_id); return { ok: true };
  }
  /** Restore never overwrites: it creates a new project with all the backed-up versions. */
  restoreBackup(user, id) {
    const b = this.db.prepare('SELECT * FROM backups WHERE id=?').get(id);
    if (!b || b.user_id !== user.id) throw new CloudError('not_found', 'Backup not found', 404);
    const bundle = JSON.parse(zlib.gunzipSync(fs.readFileSync(b.file)).toString('utf8'));
    if (bundle.format !== 'bannaa-project-backup/1') throw new CloudError('bad_backup', 'Unknown backup format');
    this.ensureSpace(user, bundle.versions.reduce((a, v) => a + Buffer.byteLength(v.html || ''), 0));
    const newId = `${String(bundle.project.id).slice(0, 50)}-r${Date.now().toString(36)}`;
    const p = bundle.project;
    this.store.saveProject({ ...p, id: newId, ownerId: user.id, name: `${p.name} (restored)`, versions: [], cur: 0, archived: undefined, created: Date.now(), updated: Date.now() });
    for (const v of bundle.versions) if (typeof v.html === 'string') this.store.addVersion(user.id, newId, { html: v.html, note: v.note, model: v.model });
    const pr = this.store.getProject(user.id, newId); pr.msgs = p.msgs || []; pr.history = p.history || []; this.store.saveProject(pr);
    this.usageCache.delete(user.id);
    this.log('backup_restored', { userId: user.id, detail: { backup: id, newProject: newId } });
    return { projectId: newId, versions: pr.versions.length };
  }

  // ---------- full platform backup (admin) ----------
  platformBackup({ keep = 7 } = {}) {
    let stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
    for (let i = 2; fs.existsSync(path.join(this.platformBackupsDir, stamp)); i++) stamp = stamp.replace(/(_\d+)?$/, `_${i}`); // two backups in the same millisecond
    const dir = path.join(this.platformBackupsDir, stamp);
    fs.mkdirSync(dir, { recursive: true });
    this.db.exec(`VACUUM INTO '${path.join(dir, 'bannaa.db').replace(/'/g, "''")}'`); // consistent copy of the live database
    for (const sub of ['projects', 'sites', 'backups', 'jobs']) if (fs.existsSync(this.store.p(sub))) fs.cpSync(this.store.p(sub), path.join(dir, sub), { recursive: true });
    for (const f of ['settings.json', 'metrics.json', 'models.custom.json', 'local-models.json']) if (fs.existsSync(this.store.p(f))) fs.copyFileSync(this.store.p(f), path.join(dir, f));
    const manifest = { format: 'bannaa-platform-backup/1', at: new Date().toISOString(), bytes: dirSize(dir), users: this.auth.count(), sites: this.db.prepare('SELECT COUNT(*) n FROM sites').get().n };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const all = fs.readdirSync(this.platformBackupsDir).filter((d) => fs.existsSync(path.join(this.platformBackupsDir, d, 'manifest.json'))).sort();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(this.platformBackupsDir, old), { recursive: true, force: true });
    this.log('platform_backup', { detail: manifest });
    return { name: stamp, ...manifest };
  }
  listPlatformBackups() {
    return fs.readdirSync(this.platformBackupsDir).map((d) => { try { return { name: d, ...JSON.parse(fs.readFileSync(path.join(this.platformBackupsDir, d, 'manifest.json'), 'utf8')) }; } catch { return null; } }).filter(Boolean).sort((a, b) => b.name.localeCompare(a.name));
  }

  overviewAdmin() {
    const users = this.auth.listUsers('').map((u) => ({ id: u.id, email: u.email, name: u.name, usage: this.usage(u.id), quota: this.quota(u), sites: this.db.prepare('SELECT COUNT(*) n FROM sites WHERE user_id=?').get(u.id).n }));
    return { appsDomain: this.appsDomain, totals: { sites: this.db.prepare('SELECT COUNT(*) n FROM sites').get().n, running: this.db.prepare("SELECT COUNT(*) n FROM sites WHERE status='running'").get().n, domains: this.db.prepare('SELECT COUNT(*) n FROM domains WHERE verified=1').get().n, storageBytes: users.reduce((a, u) => a + u.usage.total, 0) }, users };
  }
}

module.exports = { Cloud, CloudError, RESERVED, SLUG_RE, dirSize };
