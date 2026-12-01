// Accounts, sessions, password reset, roles/permissions, usage accounting and
// the security log. Stored in SQLite (node:sqlite, built into Node >= 22.13).
// Passwords are hashed with scrypt; session and reset tokens are stored only as
// SHA-256 hashes, so a stolen database cannot be used to log in.
'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

// node:sqlite prints an "experimental" warning once; keep logs clean.
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...a) { if (String(w && w.message || w).includes('SQLite')) return; return origEmit.call(this, w, ...a); };
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = origEmit;

const SESSION_DAYS = 30;
const RESET_MINUTES = 30;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const DEFAULT_LIMITS = { buildsPerHour: 10, buildsPerDay: 40, tokensPerMonth: 3000000, concurrent: 1, storageMB: 500, maxSites: 5, maxDomains: 2 };

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();
const day = (t = now()) => new Date(t).toISOString().slice(0, 10);
const month = (t = now()) => new Date(t).toISOString().slice(0, 7);

class AuthError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, N, r, p, s, h] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(h, 'base64');
  const got = await scrypt(pw, Buffer.from(s, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(got, want);
}
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64');

function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new AuthError('weak_password', 'Password must be at least 8 characters.');
  if (pw.length > 200) throw new AuthError('weak_password', 'Password is too long.');
  if (!/[A-Za-z؀-ۿ]/.test(pw) || !/\d/.test(pw)) throw new AuthError('weak_password', 'Password must contain letters and numbers.');
}

class Auth {
  constructor(dataDir) {
    this.db = new DatabaseSync(path.join(dataDir, 'bannaa.db'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, pass TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'subscriber' CHECK(role IN ('admin','subscriber')), status TEXT NOT NULL DEFAULT 'active',
        can_build INTEGER NOT NULL DEFAULT 1, can_use_external INTEGER NOT NULL DEFAULT 1,
        limits TEXT, lang TEXT NOT NULL DEFAULT 'ar', created INTEGER NOT NULL, updated INTEGER NOT NULL, last_login INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, ip TEXT, ua TEXT);
      CREATE TABLE IF NOT EXISTS resets(
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS build_events(user_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS build_events_user ON build_events(user_id, at);
      CREATE TABLE IF NOT EXISTS usage(
        user_id TEXT NOT NULL, day TEXT NOT NULL, builds INTEGER NOT NULL DEFAULT 0,
        ext_in INTEGER NOT NULL DEFAULT 0, ext_out INTEGER NOT NULL DEFAULT 0,
        int_in INTEGER NOT NULL DEFAULT 0, int_out INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(user_id, day));
      CREATE TABLE IF NOT EXISTS security(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL,
        user_id TEXT, email TEXT, ip TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    // Roles: only 'admin' and 'subscriber' (older databases used 'user' for subscribers).
    // The database itself refuses any other value, whatever the code above it does.
    this.db.exec(`
      UPDATE users SET role='subscriber' WHERE role NOT IN ('admin','subscriber');
      CREATE TRIGGER IF NOT EXISTS users_role_ins BEFORE INSERT ON users WHEN NEW.role NOT IN ('admin','subscriber')
        BEGIN SELECT RAISE(ABORT, 'role must be admin or subscriber'); END;
      CREATE TRIGGER IF NOT EXISTS users_role_upd BEFORE UPDATE OF role ON users WHEN NEW.role NOT IN ('admin','subscriber')
        BEGIN SELECT RAISE(ABORT, 'role must be admin or subscriber'); END;
    `);
    // Phase 3 migration: separate permission for the internal (GPU) models.
    const cols = this.db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('can_use_internal')) this.db.exec('ALTER TABLE users ADD COLUMN can_use_internal INTEGER NOT NULL DEFAULT 1');
    // Email activation: accounts created before this existed count as activated; new sign-ups start at 0.
    if (!cols.includes('email_verified')) this.db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1');
    this.db.exec(`CREATE TABLE IF NOT EXISTS verifies(
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`);
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(now());
  }

  // ---------- settings ----------
  getSetting(k, dflt) { const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get(k); return r ? JSON.parse(r.v) : dflt; }
  setSetting(k, v) { this.db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v)); }
  defaultLimits() { return { ...DEFAULT_LIMITS, ...this.getSetting('defaultLimits', {}) }; }
  registrationOpen() { return this.getSetting('registration', 'open') === 'open'; }

  // ---------- users ----------
  pub(u) {
    if (!u) return null;
    return {
      id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
      canBuild: !!u.can_build, canUseExternal: !!u.can_use_external, canUseInternal: !!u.can_use_internal, canPublish: u.can_publish === undefined ? true : !!u.can_publish,
      limits: u.limits ? JSON.parse(u.limits) : null, lang: u.lang,
      created: u.created, lastLogin: u.last_login, emailVerified: u.email_verified === undefined ? true : !!u.email_verified,
    };
  }
  row(id) { return this.db.prepare('SELECT * FROM users WHERE id=?').get(id); }
  get(id) { return this.pub(this.row(id)); }
  count() { return this.db.prepare('SELECT COUNT(*) n FROM users').get().n; }

  /**
   * The owner's account from the server settings (ADMIN_EMAIL / ADMIN_PASSWORD) is always an active administrator.
   * - missing: it is created as an administrator;
   * - exists as a regular or disabled account: it becomes an active administrator and gets ADMIN_PASSWORD;
   * - already an administrator: its own password is kept, unless resetPassword (ADMIN_RESET_PASSWORD=1).
   * Whoever can change the server's settings owns the platform, so this grants nothing new.
   */
  async ensureOwnerAdmin({ email, password, name = 'Admin', resetPassword = false }) {
    email = String(email || '').trim().toLowerCase();
    const u = this.db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!u) return { action: 'created', user: await this.register({ email, password, name, role: 'admin' }) };
    if (u.role !== 'admin' || u.status !== 'active') {
      checkPassword(password);
      this.db.prepare("UPDATE users SET role='admin', status='active', can_build=1, can_use_external=1, can_use_internal=1, pass=?, updated=? WHERE id=?").run(await hashPassword(password), now(), u.id);
      return { action: 'promoted', user: this.get(u.id) };
    }
    if (resetPassword) {
      checkPassword(password);
      this.db.prepare('UPDATE users SET pass=?, updated=? WHERE id=?').run(await hashPassword(password), now(), u.id);
      return { action: 'password_reset', user: this.get(u.id) };
    }
    return { action: 'kept', user: this.get(u.id) };
  }

  async register({ email, name, password, role = 'subscriber', lang = 'ar' }) {
    email = String(email || '').trim().toLowerCase();
    name = String(name || '').trim().slice(0, 80);
    if (!EMAIL_RE.test(email) || email.length > 254) throw new AuthError('bad_email', 'Enter a valid email address.');
    if (!name) throw new AuthError('bad_name', 'Enter your name.');
    checkPassword(password);
    if (this.db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw new AuthError('email_taken', 'An account with this email already exists.', 409);
    const id = 'u' + crypto.randomBytes(8).toString('hex');
    const t = now();
    this.db.prepare('INSERT INTO users(id,email,name,pass,role,lang,created,updated,email_verified) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, email, name, await hashPassword(password), role === 'admin' ? 'admin' : 'subscriber', lang === 'en' ? 'en' : 'ar', t, t, role === 'admin' ? 1 : 0);
    return this.get(id);
  }

  async login(email, password) {
    const u = this.db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').trim().toLowerCase());
    // Always run scrypt so response time does not reveal whether the email exists.
    const ok = await verifyPassword(String(password || ''), u ? u.pass : DUMMY_HASH);
    if (!u || !ok) return { ok: false, reason: 'bad_credentials', user: u ? this.pub(u) : null };
    if (u.status !== 'active') return { ok: false, reason: 'disabled', user: this.pub(u) };
    if (this.needsActivation(u)) return { ok: false, reason: 'email_not_verified', user: this.pub(u) };
    this.db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), u.id);
    return { ok: true, user: this.pub(u) };
  }

  createSession(userId, ip, ua) {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    this.db.prepare('INSERT INTO sessions(token_hash,user_id,created,expires,ip,ua) VALUES(?,?,?,?,?,?)')
      .run(sha(token), userId, t, t + SESSION_DAYS * 86400000, ip || null, String(ua || '').slice(0, 200));
    return { token, maxAge: SESSION_DAYS * 86400 };
  }
  userFromSession(token) {
    if (!token) return null;
    const s = this.db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(sha(token));
    if (!s || s.expires < now()) return null;
    const u = this.row(s.user_id);
    if (!u || u.status !== 'active' || this.needsActivation(u)) return null;
    return this.pub(u);
  }
  destroySession(token) { if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token)); }
  destroyAllSessions(userId, exceptToken) {
    if (exceptToken) this.db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(userId, sha(exceptToken));
    else this.db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
  }

  // ---------- password reset ----------
  requestReset(email) {
    const u = this.db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').trim().toLowerCase());
    if (!u || u.status !== 'active') return null;
    return { token: this.issueReset(u.id), user: this.pub(u) };
  }
  issueReset(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE resets SET used=1 WHERE user_id=?').run(userId); // only the newest link works
    this.db.prepare('INSERT INTO resets(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(token), userId, now() + RESET_MINUTES * 60000);
    return token;
  }
  async resetPassword(token, password) {
    const r = this.db.prepare('SELECT * FROM resets WHERE token_hash=?').get(sha(String(token || '')));
    if (!r || r.used || r.expires < now()) throw new AuthError('bad_token', 'This reset link is invalid or has expired.');
    checkPassword(password);
    this.db.prepare('UPDATE users SET pass=?, email_verified=1, updated=? WHERE id=?').run(await hashPassword(password), now(), r.user_id); // the link reached the inbox
    this.db.prepare('UPDATE resets SET used=1 WHERE token_hash=?').run(r.token_hash);
    this.destroyAllSessions(r.user_id); // sign out everywhere
    return this.get(r.user_id);
  }

  // ---------- email activation ----------
  verificationRequired() { return this.getSetting('emailVerification', 'required') !== 'off'; }
  /** A subscriber who has not opened the activation email yet: no sign-in at all while activation is required. */
  needsActivation(row) { return !!row && row.role !== 'admin' && row.email_verified === 0 && this.verificationRequired(); }
  /** Public "send me the activation email again", by address. */
  pendingByEmail(email) { const u = this.db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').trim().toLowerCase()); return u && u.status === 'active' && this.needsActivation(u) ? this.pub(u) : null; }
  issueVerify(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE verifies SET used=1 WHERE user_id=?').run(userId); // only the newest link works
    this.db.prepare('INSERT INTO verifies(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(token), userId, now() + 48 * 3600000);
    return token;
  }
  verifyEmail(token) {
    const r = this.db.prepare('SELECT * FROM verifies WHERE token_hash=?').get(sha(String(token || '')));
    if (!r || r.used || r.expires < now()) throw new AuthError('bad_token', 'رابط التفعيل غير صالح أو انتهت مدته. اطلب رابطاً جديداً من حسابك.');
    this.db.prepare('UPDATE users SET email_verified=1, updated=? WHERE id=?').run(now(), r.user_id);
    this.db.prepare('UPDATE verifies SET used=1 WHERE user_id=?').run(r.user_id);
    this.db.prepare('DELETE FROM sessions WHERE user_id=?').run(r.user_id); // a fresh sign-in starts from the link
    return this.get(r.user_id);
  }
  setVerified(userId, v) { this.db.prepare('UPDATE users SET email_verified=?, updated=? WHERE id=?').run(v ? 1 : 0, now(), userId); return this.get(userId); }
  /** Throws for a subscriber whose email is not activated yet (when activation is required). */
  requireVerified(user) {
    if (user && user.role !== 'admin' && user.emailVerified === false && this.verificationRequired())
      throw new AuthError('email_not_verified', 'فعّل بريدك أولاً: افتح رسالة التفعيل التي أرسلناها إلى ' + user.email + '، أو اطلب رسالة جديدة.', 403);
  }

  // ---------- profile ----------
  updateProfile(userId, { name, lang }) {
    const u = this.row(userId); if (!u) throw new AuthError('not_found', 'User not found', 404);
    const nm = name != null ? String(name).trim().slice(0, 80) : u.name;
    if (!nm) throw new AuthError('bad_name', 'Enter your name.');
    this.db.prepare('UPDATE users SET name=?, lang=?, updated=? WHERE id=?').run(nm, lang === 'en' ? 'en' : lang === 'ar' ? 'ar' : u.lang, now(), userId);
    return this.get(userId);
  }
  async changePassword(userId, current, next, keepToken) {
    const u = this.row(userId);
    if (!u || !(await verifyPassword(String(current || ''), u.pass))) throw new AuthError('bad_credentials', 'Current password is incorrect.', 403);
    checkPassword(next);
    this.db.prepare('UPDATE users SET pass=?, updated=? WHERE id=?').run(await hashPassword(next), now(), userId);
    this.destroyAllSessions(userId, keepToken);
  }

  // ---------- admin ----------
  listUsers(q) {
    const like = `%${String(q || '').trim()}%`;
    return this.db.prepare('SELECT * FROM users WHERE email LIKE ? OR name LIKE ? ORDER BY created DESC LIMIT 500').all(like, like).map((u) => ({ ...this.pub(u), usage: this.usageSummary(u.id) }));
  }
  adminUpdate(userId, patch) {
    const u = this.row(userId); if (!u) throw new AuthError('not_found', 'User not found', 404);
    const f = {
      role: patch.role !== undefined ? (patch.role === 'admin' ? 'admin' : 'subscriber') : u.role, // 'user' is accepted as the old name of 'subscriber'
      status: patch.status !== undefined ? (patch.status === 'disabled' ? 'disabled' : 'active') : u.status,
      can_build: patch.canBuild !== undefined ? (patch.canBuild ? 1 : 0) : u.can_build,
      can_use_external: patch.canUseExternal !== undefined ? (patch.canUseExternal ? 1 : 0) : u.can_use_external,
      can_use_internal: patch.canUseInternal !== undefined ? (patch.canUseInternal ? 1 : 0) : u.can_use_internal,
      can_publish: patch.canPublish !== undefined ? (patch.canPublish ? 1 : 0) : (u.can_publish ?? 1),
      limits: patch.limits !== undefined ? (patch.limits ? JSON.stringify(cleanLimits(patch.limits)) : null) : u.limits,
    };
    if (u.role === 'admin' && (f.role !== 'admin' || f.status !== 'active')) {
      const admins = this.db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin' AND status='active'").get().n;
      if (admins <= 1) throw new AuthError('last_admin', 'You cannot demote or disable the last active admin.', 409);
    }
    this.db.prepare('UPDATE users SET role=?, status=?, can_build=?, can_use_external=?, can_use_internal=?, limits=?, updated=? WHERE id=?')
      .run(f.role, f.status, f.can_build, f.can_use_external, f.can_use_internal, f.limits, now(), userId);
    if (u.can_publish !== undefined) this.db.prepare('UPDATE users SET can_publish=? WHERE id=?').run(f.can_publish, userId);
    if (f.status === 'disabled') this.destroyAllSessions(userId);
    return this.get(userId);
  }

  // ---------- limits & usage ----------
  // platform defaults < the user's active plan (billing) < limits set on this account
  limitsFor(user) { return { ...this.defaultLimits(), ...((this.planLimits && this.planLimits(user.id)) || {}), ...(user.limits || {}) }; }
  recordBuildStart(userId) {
    this.db.prepare('INSERT INTO build_events(user_id,at) VALUES(?,?)').run(userId, now());
    this.db.prepare('INSERT INTO usage(user_id,day,builds) VALUES(?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET builds=builds+1').run(userId, day());
  }
  recordTokens(userId, type, usage) {
    if (!usage) return;
    const [ci, co] = type === 'external' ? ['ext_in', 'ext_out'] : ['int_in', 'int_out'];
    this.db.prepare(`INSERT INTO usage(user_id,day,${ci},${co}) VALUES(?,?,?,?) ON CONFLICT(user_id,day) DO UPDATE SET ${ci}=${ci}+excluded.${ci}, ${co}=${co}+excluded.${co}`)
      .run(userId, day(), usage.input || 0, usage.output || 0);
  }
  buildsSince(userId, since) { return this.db.prepare('SELECT COUNT(*) n FROM build_events WHERE user_id=? AND at>=?').get(userId, since).n; }
  usageSummary(userId) {
    const m = this.db.prepare('SELECT COALESCE(SUM(builds),0) b, COALESCE(SUM(ext_in+ext_out),0) e, COALESCE(SUM(int_in+int_out),0) i FROM usage WHERE user_id=? AND day LIKE ?').get(userId, month() + '%');
    const d = this.db.prepare('SELECT COALESCE(SUM(builds),0) b FROM usage WHERE user_id=? AND day=?').get(userId, day());
    return { buildsToday: d.b, buildsMonth: m.b, extTokensMonth: m.e, intTokensMonth: m.i, tokensMonth: m.e + m.i, buildsLastHour: this.buildsSince(userId, now() - 3600000) };
  }
  /** Throws AuthError('quota') if this user may not start another build now. */
  checkQuota(user, runningForUser) {
    if (!user.canBuild) throw new AuthError('no_permission', 'Your account is not allowed to build apps. Contact the administrator.', 403);
    this.requireVerified(user);
    if (this.subscriptionGate) this.subscriptionGate(user); // throws when a subscription is required and missing
    const L = this.limitsFor(user);
    const u = this.usageSummary(user.id);
    if (runningForUser >= L.concurrent) throw new AuthError('quota_concurrent', `You already have ${runningForUser} build(s) running. Wait for it to finish.`, 429);
    if (u.buildsLastHour >= L.buildsPerHour) throw new AuthError('quota_hour', `Hourly limit reached (${L.buildsPerHour} builds per hour).`, 429);
    const startOfDay = Date.parse(day() + 'T00:00:00Z');
    if (this.buildsSince(user.id, startOfDay) >= L.buildsPerDay) throw new AuthError('quota_day', `Daily limit reached (${L.buildsPerDay} builds per day).`, 429);
    if (u.tokensMonth >= L.tokensPerMonth) throw new AuthError('quota_month', `Monthly AI usage limit reached (${L.tokensPerMonth.toLocaleString('en')} tokens).`, 429);
    return { limits: L, usage: u };
  }
  usageByUser() {
    return this.db.prepare(`SELECT u.id, u.email, u.name, COALESCE(SUM(g.builds),0) builds, COALESCE(SUM(g.ext_in+g.ext_out),0) ext, COALESCE(SUM(g.int_in+g.int_out),0) int
      FROM users u LEFT JOIN usage g ON g.user_id=u.id AND g.day LIKE ? GROUP BY u.id ORDER BY (ext+int) DESC LIMIT 200`).all(month() + '%');
  }

  // ---------- security log ----------
  log(event, { userId = null, email = null, ip = null, detail = null } = {}) {
    this.db.prepare('INSERT INTO security(at,event,user_id,email,ip,detail) VALUES(?,?,?,?,?,?)')
      .run(now(), event, userId, email, ip, detail == null ? null : String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500));
  }
  security(limit = 200, event) {
    return event ? this.db.prepare('SELECT * FROM security WHERE event=? ORDER BY id DESC LIMIT ?').all(event, limit)
      : this.db.prepare('SELECT * FROM security ORDER BY id DESC LIMIT ?').all(limit);
  }
}

function cleanLimits(l) {
  const out = {};
  for (const k of Object.keys(DEFAULT_LIMITS)) if (l[k] !== undefined && l[k] !== null && l[k] !== '') out[k] = Math.max(0, Math.floor(+l[k] || 0));
  return out;
}

module.exports = { Auth, AuthError, DEFAULT_LIMITS, checkPassword, cleanLimits };
