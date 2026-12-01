// Bannaa plans and subscriptions.
// - The administrator creates plans in the dashboard: name, monthly price, currency, period, limits, engines.
// - A signed-in user (registered with an email address) asks for a plan; free plans start at once,
//   paid ones wait for the administrator to confirm the payment (bank transfer or any method they state).
// - Every step is emailed: request (with payment instructions and a reference code) to the user and the
//   administrator, activation, rejection, a reminder before expiry, and expiry.
// - An active plan's limits replace the platform defaults; limits set on a single account still win.
// - "Subscription required" (a setting) stops building without an active plan (administrators excepted).
// No card payment is taken here: that needs a payment provider account and the owner's approval.
'use strict';
const crypto = require('node:crypto');
const { AuthError, cleanLimits } = require('./auth');

const DAY = 86400000;
class BillingError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

const SETTINGS = { requireSubscription: false, currency: 'SAR', paymentInstructions: '', notifyEmail: '', reminderDays: 3 };

class Billing {
  constructor({ db, auth, mail, engines = null, antiAbuse = null, publicUrl = '', log = () => {}, now = () => Date.now() }) {
    this.antiAbuse = antiAbuse;
    Object.assign(this, { db, auth, mail, engines, publicUrl, log, now });
    db.exec(`
      CREATE TABLE IF NOT EXISTS plans(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        price REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'SAR', period_days INTEGER NOT NULL DEFAULT 30,
        limits TEXT NOT NULL DEFAULT '{}', engines TEXT, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS subscriptions(
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL,
        price REAL NOT NULL, currency TEXT NOT NULL, period_days INTEGER NOT NULL, ref TEXT NOT NULL,
        payer_note TEXT NOT NULL DEFAULT '', admin_note TEXT NOT NULL DEFAULT '',
        requested INTEGER NOT NULL, started INTEGER, expires INTEGER, decided_by TEXT, reminded INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS subs_user ON subscriptions(user_id, status);
      CREATE TABLE IF NOT EXISTS invoices(
        id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
        plan_name TEXT NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'paid',
        period_start INTEGER NOT NULL, period_end INTEGER NOT NULL, issued INTEGER NOT NULL, issued_by TEXT);
      CREATE INDEX IF NOT EXISTS invoices_user ON invoices(user_id, issued);
    `);
    // plans that run on the subscriber's own AI key (added after the first version of the table)
    if (!db.prepare('PRAGMA table_info(plans)').all().some((c) => c.name === 'own_key')) db.exec('ALTER TABLE plans ADD COLUMN own_key INTEGER NOT NULL DEFAULT 0');
    this.hasOwnKey = () => false; // set by the app: does this user have their own AI key saved?
    // Plan limits feed the existing limit checks; the subscription gate joins the build quota check.
    auth.planLimits = (userId) => { const s = this.active(userId); return s ? s.plan.limits : null; };
    auth.subscriptionGate = (user) => this.gate(user);
  }

  // ---------- settings ----------
  settings() { return { ...SETTINGS, ...this.auth.getSetting('billing', {}) }; }
  updateSettings(p = {}) {
    const s = this.settings();
    if (p.requireSubscription !== undefined) s.requireSubscription = !!p.requireSubscription;
    if (p.currency !== undefined) { const c = String(p.currency).trim().toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw new BillingError('bad_currency', 'رمز العملة ثلاثة أحرف، مثل SAR أو USD.'); s.currency = c; }
    if (p.paymentInstructions !== undefined) s.paymentInstructions = String(p.paymentInstructions).slice(0, 2000);
    if (p.notifyEmail !== undefined) { const e = String(p.notifyEmail).trim(); if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new BillingError('bad_email', 'بريد الإشعارات غير صالح.'); s.notifyEmail = e; }
    if (p.reminderDays !== undefined) s.reminderDays = Math.max(0, Math.min(30, Math.floor(+p.reminderDays || 0)));
    this.auth.setSetting('billing', s);
    return s;
  }

  /**
   * Starting plans and settings (config/plans_seed.json): applied once, on the first start that finds no plans.
   * After that the administrator's changes are kept; deleting every plan does not bring the seed back.
   */
  seed(cfg) {
    if (!cfg || this.auth.getSetting('plansSeeded', false)) return { seeded: false };
    if (this.db.prepare('SELECT COUNT(*) n FROM plans').get().n) { this.auth.setSetting('plansSeeded', true); return { seeded: false }; }
    if (cfg.settings) this.updateSettings(cfg.settings);
    const made = (cfg.plans || []).map((p) => this.createPlan(p, 'seed'));
    this.auth.setSetting('plansSeeded', true);
    this.log('plans_seeded', { detail: { plans: made.map((p) => p.name) } });
    return { seeded: true, plans: made };
  }

  // ---------- plans ----------
  planView(r) {
    if (!r) return null;
    return { id: r.id, name: r.name, description: r.description, price: r.price, currency: r.currency, periodDays: r.period_days,
      limits: JSON.parse(r.limits || '{}'), engines: r.engines ? JSON.parse(r.engines) : null, ownKey: !!r.own_key, active: !!r.active, sort: r.sort, created: r.created, updated: r.updated };
  }
  plans({ all = false } = {}) {
    return this.db.prepare(`SELECT * FROM plans ${all ? '' : 'WHERE active=1'} ORDER BY sort, price`).all().map((r) => this.planView(r));
  }
  plan(id) { return this.planView(this.db.prepare('SELECT * FROM plans WHERE id=?').get(String(id))); }
  cleanPlan(b, cur = {}) {
    const out = {};
    const name = b.name !== undefined ? String(b.name).trim() : cur.name;
    if (!name || name.length > 60) throw new BillingError('bad_name', 'اسم الباقة مطلوب (حتى 60 حرفاً).');
    out.name = name;
    out.description = b.description !== undefined ? String(b.description).trim().slice(0, 300) : (cur.description || '');
    const price = b.price !== undefined ? Number(b.price) : cur.price;
    if (!Number.isFinite(price) || price < 0 || price > 1e6) throw new BillingError('bad_price', 'السعر رقم من 0 فأكثر.');
    out.price = Math.round(price * 100) / 100;
    const cur3 = b.currency !== undefined ? String(b.currency).trim().toUpperCase() : (cur.currency || this.settings().currency);
    if (!/^[A-Z]{3}$/.test(cur3)) throw new BillingError('bad_currency', 'رمز العملة ثلاثة أحرف، مثل SAR أو USD.');
    out.currency = cur3;
    const pd = b.periodDays !== undefined ? Math.floor(+b.periodDays) : (cur.periodDays || 30);
    if (!(pd >= 1 && pd <= 366)) throw new BillingError('bad_period', 'مدة الباقة من يوم إلى 366 يوماً.');
    out.periodDays = pd;
    out.limits = b.limits !== undefined ? cleanLimits(b.limits || {}) : (cur.limits || {});
    if (b.engines !== undefined) {
      if (b.engines === null || (Array.isArray(b.engines) && !b.engines.length)) out.engines = null;
      else {
        if (!Array.isArray(b.engines)) throw new BillingError('bad_engines', 'المحركات قائمة.');
        const ids = [...new Set(b.engines.map((x) => (this.engines ? this.engines.canon(String(x)) : String(x))))];
        if (this.engines) for (const id of ids) if (!this.engines.has(id)) throw new BillingError('bad_engines', `محرك غير معروف: ${id}`);
        out.engines = ids;
      }
    } else out.engines = cur.engines === undefined ? null : cur.engines;
    out.ownKey = b.ownKey !== undefined ? !!b.ownKey : !!cur.ownKey;
    out.active = b.active !== undefined ? !!b.active : (cur.active === undefined ? true : cur.active);
    out.sort = b.sort !== undefined ? Math.floor(+b.sort || 0) : (cur.sort || 0);
    return out;
  }
  createPlan(b, actor) {
    const p = this.cleanPlan(b || {});
    const id = 'pl' + crypto.randomBytes(5).toString('hex'), t = this.now();
    this.db.prepare('INSERT INTO plans(id,name,description,price,currency,period_days,limits,engines,own_key,active,sort,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, p.name, p.description, p.price, p.currency, p.periodDays, JSON.stringify(p.limits), p.engines ? JSON.stringify(p.engines) : null, p.ownKey ? 1 : 0, p.active ? 1 : 0, p.sort, t, t);
    this.log('plan_created', { userId: actor, detail: { id, name: p.name, price: p.price, currency: p.currency } });
    return this.plan(id);
  }
  updatePlan(id, b, actor) {
    const cur = this.plan(id);
    if (!cur) throw new BillingError('not_found', 'الباقة غير موجودة.', 404);
    const p = this.cleanPlan(b || {}, cur);
    this.db.prepare('UPDATE plans SET name=?,description=?,price=?,currency=?,period_days=?,limits=?,engines=?,own_key=?,active=?,sort=?,updated=? WHERE id=?')
      .run(p.name, p.description, p.price, p.currency, p.periodDays, JSON.stringify(p.limits), p.engines ? JSON.stringify(p.engines) : null, p.ownKey ? 1 : 0, p.active ? 1 : 0, p.sort, this.now(), cur.id);
    this.log('plan_updated', { userId: actor, detail: { id: cur.id, price: p.price, active: p.active } });
    return this.plan(cur.id);
  }
  /** A plan with subscriptions is hidden (kept for history); an unused one is removed. */
  deletePlan(id, actor) {
    const cur = this.plan(id);
    if (!cur) throw new BillingError('not_found', 'الباقة غير موجودة.', 404);
    const used = this.db.prepare('SELECT COUNT(*) n FROM subscriptions WHERE plan_id=?').get(cur.id).n;
    if (used) this.db.prepare('UPDATE plans SET active=0, updated=? WHERE id=?').run(this.now(), cur.id);
    else this.db.prepare('DELETE FROM plans WHERE id=?').run(cur.id);
    this.log('plan_deleted', { userId: actor, detail: { id: cur.id, kept: !!used } });
    return { deleted: !used, hidden: !!used };
  }

  // ---------- subscriptions ----------
  subView(r, withUser = false) {
    if (!r) return null;
    const t = this.now();
    const status = r.status === 'active' && r.expires && r.expires <= t ? 'expired' : r.status;
    const v = { id: r.id, planId: r.plan_id, planName: (this.plan(r.plan_id) || {}).name || '', status, price: r.price, currency: r.currency, periodDays: r.period_days,
      ref: r.ref, payerNote: r.payer_note, adminNote: r.admin_note, requested: r.requested, started: r.started, expires: r.expires,
      daysLeft: status === 'active' && r.expires ? Math.max(0, Math.ceil((r.expires - t) / DAY)) : null };
    if (withUser) { const u = this.auth.get(r.user_id); v.user = u ? { id: u.id, email: u.email, name: u.name } : { id: r.user_id }; }
    return v;
  }
  active(userId) {
    const r = this.db.prepare("SELECT * FROM subscriptions WHERE user_id=? AND status='active' AND expires>? ORDER BY expires DESC LIMIT 1").get(userId, this.now());
    if (!r) return null;
    const plan = this.plan(r.plan_id);
    return plan ? { ...this.subView(r), plan } : null;
  }
  pendingOf(userId) { return this.subView(this.db.prepare("SELECT * FROM subscriptions WHERE user_id=? AND status='pending' ORDER BY requested DESC LIMIT 1").get(userId)); }
  mine(user) {
    const s = this.settings();
    return {
      current: this.active(user.id), pending: this.pendingOf(user.id),
      history: this.db.prepare('SELECT * FROM subscriptions WHERE user_id=? ORDER BY requested DESC LIMIT 20').all(user.id).map((r) => this.subView(r)),
      plans: this.plans(), requireSubscription: s.requireSubscription, paymentInstructions: s.paymentInstructions,
      invoices: this.invoicesOf(user),
    };
  }
  /** The user asks for a plan. Free plans start now; paid ones wait for the administrator. */
  async request(user, { planId, payerNote = '', client = null } = {}) {
    const plan = this.plan(planId);
    if (!plan || !plan.active) throw new BillingError('bad_plan', 'الباقة غير متاحة.', 404);
    if (!user.email) throw new BillingError('no_email', 'الاشتراك يحتاج حساباً ببريد إلكتروني.');
    // a free plan is a trial: once per account
    if (plan.price === 0 && this.db.prepare("SELECT 1 FROM subscriptions WHERE user_id=? AND plan_id=? AND status IN ('active','expired','ended')").get(user.id, plan.id))
      throw new BillingError('trial_used', 'استخدمت هذه الباقة المجانية من قبل؛ هي مرة واحدة لكل حساب. اختر باقة مدفوعة.', 409);
    // and once per device / a few times per network, whatever the account (anti-abuse; administrators are not limited)
    if (plan.price === 0 && this.antiAbuse && client && user.role !== 'admin') {
      try { this.antiAbuse.checkTrial(user.id, client); } catch (e) { throw new BillingError(e.code, e.message, e.status); }
    }
    if (this.pendingOf(user.id)) throw new BillingError('pending_exists', 'لديك طلب اشتراك بانتظار التأكيد. ألغه أولاً إن أردت باقة أخرى.', 409);
    const id = 'sb' + crypto.randomBytes(6).toString('hex'), t = this.now();
    const ref = 'BN-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    this.db.prepare('INSERT INTO subscriptions(id,user_id,plan_id,status,price,currency,period_days,ref,payer_note,requested,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, user.id, plan.id, 'pending', plan.price, plan.currency, plan.periodDays, ref, String(payerNote || '').slice(0, 500), t, t);
    this.log('subscription_requested', { userId: user.id, detail: { id, plan: plan.id, price: plan.price } });
    if (plan.price === 0) { const out = await this.approve(id, 'system', { note: 'باقة مجانية' }); if (this.antiAbuse && client) this.antiAbuse.recordTrial(user.id, client); return out; }
    const s = this.settings();
    const money = `${fmt(plan.price)} ${plan.currency}`;
    await this.email(user.email, `طلب اشتراكك في باقة «${plan.name}» — ${ref}`,
      `مرحباً ${user.name || ''}،\n\nاستلمنا طلب اشتراكك في باقة «${plan.name}» بسعر ${money} لمدة ${plan.periodDays} يوماً.\n\n` +
      `رقم الطلب: ${ref}\nاكتبه في ملاحظة التحويل حتى نتعرف على دفعتك.\n\n` +
      (s.paymentInstructions ? `طريقة الدفع:\n${s.paymentInstructions}\n\n` : 'سيتواصل معك مدير المنصة بطريقة الدفع.\n\n') +
      'يُفعَّل اشتراكك فور تأكيد الدفع، وتصلك رسالة بذلك.\n' + this.link('/#plans'));
    await this.notifyAdmins(`طلب اشتراك جديد: ${plan.name} — ${user.email}`,
      `طلب ${user.name || ''} <${user.email}> الاشتراك في باقة «${plan.name}» (${money}).\nرقم الطلب: ${ref}\n` + (payerNote ? `ملاحظة المشترك: ${payerNote}\n` : '') +
      `\nبعد استلام الدفع فعّل الاشتراك من لوحة التحكم:\n${this.link('/#dashboard')}`);
    return this.subView(this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id));
  }
  async cancel(user, id) {
    const r = this.owned('subscriptions', id, { ...user, role: 'subscriber' }); // only one's own request, even for an admin
    if (r.status !== 'pending') throw new BillingError('not_pending', 'هذا الطلب ليس بانتظار التأكيد.', 409);
    this.db.prepare("UPDATE subscriptions SET status='cancelled', updated=? WHERE id=?").run(this.now(), r.id);
    this.log('subscription_cancelled', { userId: user.id, detail: { id: r.id } });
    return this.subView(this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(r.id));
  }
  /** Administrator confirms the payment: the period starts now, or after the current plan ends (renewal). */
  async approve(id, actor, { note = '' } = {}) {
    const r = this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(String(id));
    if (!r) throw new BillingError('not_found', 'الطلب غير موجود.', 404);
    if (r.status !== 'pending') throw new BillingError('not_pending', 'هذا الطلب ليس بانتظار التأكيد.', 409);
    const t = this.now();
    const cur = this.active(r.user_id);
    const start = cur && cur.expires > t ? cur.expires : t;
    const expires = start + r.period_days * DAY;
    this.db.prepare("UPDATE subscriptions SET status='active', started=?, expires=?, decided_by=?, admin_note=?, updated=? WHERE id=?").run(start, expires, actor, String(note).slice(0, 500), t, r.id);
    this.log('subscription_activated', { userId: r.user_id, detail: { id: r.id, by: actor, expires } });
    this.issueInvoice(r.id, actor);
    const u = this.auth.get(r.user_id); const plan = this.plan(r.plan_id) || { name: '' };
    if (u && u.email) await this.email(u.email, `تفعّل اشتراكك في باقة «${plan.name}»`,
      `مرحباً ${u.name || ''}،\n\nتفعّل اشتراكك في باقة «${plan.name}»${start > t ? ' ويبدأ بعد انتهاء اشتراكك الحالي' : ''}.\nينتهي في: ${dateAr(expires)}\nرقم الطلب: ${r.ref}\n\nابدأ البناء:\n${this.link('/')}`);
    return this.subView(this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(r.id), true);
  }
  async reject(id, actor, { note = '' } = {}) {
    const r = this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(String(id));
    if (!r) throw new BillingError('not_found', 'الطلب غير موجود.', 404);
    if (r.status !== 'pending') throw new BillingError('not_pending', 'هذا الطلب ليس بانتظار التأكيد.', 409);
    this.db.prepare("UPDATE subscriptions SET status='rejected', decided_by=?, admin_note=?, updated=? WHERE id=?").run(actor, String(note).slice(0, 500), this.now(), r.id);
    this.log('subscription_rejected', { userId: r.user_id, detail: { id: r.id, by: actor } });
    const u = this.auth.get(r.user_id); const plan = this.plan(r.plan_id) || { name: '' };
    if (u && u.email) await this.email(u.email, `طلب اشتراكك ${r.ref} لم يُقبل`,
      `مرحباً ${u.name || ''}،\n\nلم يُفعَّل طلب اشتراكك في باقة «${plan.name}» (رقم ${r.ref}).` + (note ? `\nالسبب: ${note}` : '') + `\n\nيمكنك طلب الاشتراك مرة أخرى من صفحة الباقات:\n${this.link('/#plans')}`);
    return this.subView(this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(r.id), true);
  }
  list({ status = '' } = {}) {
    const rows = status === 'expired'
      ? this.db.prepare("SELECT * FROM subscriptions WHERE status='expired' OR (status='active' AND expires<=?) ORDER BY requested DESC LIMIT 300").all(this.now())
      : status === 'active'
        ? this.db.prepare("SELECT * FROM subscriptions WHERE status='active' AND expires>? ORDER BY expires LIMIT 300").all(this.now())
        : status ? this.db.prepare('SELECT * FROM subscriptions WHERE status=? ORDER BY requested DESC LIMIT 300').all(status)
          : this.db.prepare('SELECT * FROM subscriptions ORDER BY requested DESC LIMIT 300').all();
    return rows.map((r) => this.subView(r, true));
  }
  summary() {
    const t = this.now();
    const act = this.db.prepare("SELECT currency, COUNT(*) n, COALESCE(SUM(price * 30.0 / period_days),0) mrr FROM subscriptions WHERE status='active' AND expires>? GROUP BY currency").all(t);
    return { active: act.reduce((a, x) => a + x.n, 0), pending: this.db.prepare("SELECT COUNT(*) n FROM subscriptions WHERE status='pending'").get().n,
      monthlyRevenue: act.map((x) => ({ currency: x.currency, amount: Math.round(x.mrr * 100) / 100 })) };
  }

  // ---------- administrator: change a member's plan directly ----------
  /** Give a user a plan now (no payment step): ends their current plan and starts this one for `days`. */
  async assign(userId, planId, { days = null, actor = 'admin', note = '' } = {}) {
    const u = this.auth.get(userId);
    if (!u) throw new BillingError('not_found', 'المستخدم غير موجود.', 404);
    const plan = this.plan(planId);
    if (!plan) throw new BillingError('bad_plan', 'الباقة غير موجودة.', 404);
    const d = days == null || days === '' ? plan.periodDays : Math.floor(+days);
    if (!(d >= 1 && d <= 3660)) throw new BillingError('bad_period', 'المدة من يوم إلى 3660 يوماً.');
    const t = this.now();
    this.db.prepare("UPDATE subscriptions SET status='ended', expires=?, updated=? WHERE user_id=? AND status='active' AND expires>?").run(t, t, userId, t);
    this.db.prepare("UPDATE subscriptions SET status='cancelled', updated=? WHERE user_id=? AND status='pending'").run(t, userId);
    const id = 'sb' + crypto.randomBytes(6).toString('hex'), ref = 'BN-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    this.db.prepare("INSERT INTO subscriptions(id,user_id,plan_id,status,price,currency,period_days,ref,admin_note,requested,started,expires,decided_by,updated) VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,?,?)")
      .run(id, userId, plan.id, plan.price, plan.currency, d, ref, String(note || 'تعيين من المدير').slice(0, 500), t, t, t + d * DAY, actor, t);
    this.log('subscription_assigned', { userId, detail: { id, plan: plan.id, days: d, by: actor } });
    this.issueInvoice(id, actor);
    if (u.email) await this.email(u.email, `تغيّرت باقتك إلى «${plan.name}»`, `مرحباً ${u.name || ''}،\n\nأصبحت باقتك «${plan.name}» حتى ${dateAr(t + d * DAY)}.\n${this.link('/#plans')}`);
    return this.subView(this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id), true);
  }
  /** End a user's current plan now. */
  endActive(userId, actor = 'admin') {
    const t = this.now();
    const n = this.db.prepare("UPDATE subscriptions SET status='ended', expires=?, updated=? WHERE user_id=? AND status='active' AND expires>?").run(t, t, userId, t).changes;
    if (!n) throw new BillingError('no_active', 'لا يوجد اشتراك فعّال لهذا المستخدم.', 404);
    this.log('subscription_ended', { userId, detail: { by: actor } });
    return { ended: n };
  }
  /** Every account with its current plan (for the administrator's members list). */
  members(q = '') {
    return this.auth.listUsers(q).map((u) => {
      const a = this.active(u.id), pd = this.pendingOf(u.id);
      return { ...u, plan: a ? { id: a.plan.id, name: a.plan.name, expires: a.expires, daysLeft: a.daysLeft } : null, pending: pd ? { id: pd.id, planName: pd.planName, ref: pd.ref } : null };
    });
  }

  // ---------- isolation: one subscriber's rows, never another's ----------
  /**
   * Load a row of a user-owned table for this user. The query itself is scoped (WHERE id=? AND user_id=?).
   * A row that exists for someone else -> 403 (IDOR attempt); no row at all -> 404. Administrators see all.
   */
  owned(table, id, user) {
    if (!['subscriptions', 'invoices'].includes(table)) throw new Error('unknown table');
    const row = user.role === 'admin'
      ? this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(String(id))
      : this.db.prepare(`SELECT * FROM ${table} WHERE id=? AND user_id=?`).get(String(id), user.id);
    if (row) return row;
    if (this.db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(String(id))) {
      this.log('forbidden_access', { userId: user.id, detail: `${table} ${id}` });
      throw new BillingError('forbidden', 'ليس لديك صلاحية الوصول إلى هذا المورد.', 403);
    }
    throw new BillingError('not_found', 'غير موجود.', 404);
  }
  subscriptionFor(user, id) { return this.subView(this.owned('subscriptions', id, user), user.role === 'admin'); }

  // ---------- invoices (one per paid period) ----------
  invoiceView(r, withUser = false) {
    const v = { id: r.id, number: r.number, subscriptionId: r.subscription_id, planName: r.plan_name, amount: r.amount, currency: r.currency, status: r.status, periodStart: r.period_start, periodEnd: r.period_end, issued: r.issued };
    if (withUser) { const u = this.auth.get(r.user_id); v.user = u ? { id: u.id, email: u.email, name: u.name } : { id: r.user_id }; }
    return v;
  }
  issueInvoice(subId, actor) {
    const r = this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(subId);
    if (!r || !(r.price > 0) || this.db.prepare('SELECT 1 FROM invoices WHERE subscription_id=?').get(subId)) return null;
    const y = new Date(this.now()).getUTCFullYear();
    const n = this.db.prepare('SELECT COUNT(*) n FROM invoices WHERE number LIKE ?').get(`INV-${y}-%`).n + 1;
    const id = 'iv' + crypto.randomBytes(6).toString('hex'), number = `INV-${y}-${String(n).padStart(4, '0')}`;
    this.db.prepare('INSERT INTO invoices(id,number,user_id,subscription_id,plan_name,amount,currency,status,period_start,period_end,issued,issued_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, number, r.user_id, r.id, (this.plan(r.plan_id) || {}).name || '', r.price, r.currency, 'paid', r.started, r.expires, this.now(), actor);
    return this.invoiceView(this.db.prepare('SELECT * FROM invoices WHERE id=?').get(id));
  }
  invoicesOf(user) { return this.db.prepare('SELECT * FROM invoices WHERE user_id=? ORDER BY issued DESC').all(user.id).map((r) => this.invoiceView(r)); }
  invoiceFor(user, id) { return this.invoiceView(this.owned('invoices', id, user), user.role === 'admin'); }
  allInvoices() { return this.db.prepare('SELECT * FROM invoices ORDER BY issued DESC LIMIT 500').all().map((r) => this.invoiceView(r, true)); }

  // ---------- rules used by the build routes ----------
  gate(user) {
    if (user.role === 'admin') return;
    const a = this.active(user.id);
    if (this.settings().requireSubscription && !a) throw new AuthError('subscription_required', 'البناء يحتاج اشتراكاً فعّالاً. اختر باقة من صفحة الباقات.', 402);
    // a plan that runs on the subscriber's own key needs that key saved
    if (a && a.plan.ownKey && !this.hasOwnKey(user.id)) throw new AuthError('own_key_required', 'باقتك تعمل بمفتاحك الخاص من Anthropic. أضف مفتاحك في صفحة الباقات ← «مفتاحك الخاص».', 402);
  }
  /** Engines a user's plan allows (null: all). */
  allowedEngines(user) { if (user.role === 'admin') return null; const s = this.active(user.id); return s && s.plan.engines ? s.plan.engines : null; }

  // ---------- reminders and expiry (run every hour) ----------
  async sweep() {
    const t = this.now(), s = this.settings();
    if (s.reminderDays > 0) {
      for (const r of this.db.prepare("SELECT * FROM subscriptions WHERE status='active' AND reminded=0 AND period_days>? AND expires>? AND expires<=?").all(s.reminderDays, t, t + s.reminderDays * DAY)) {
        // a renewal already paid for does not need a reminder
        if (this.db.prepare("SELECT 1 FROM subscriptions WHERE user_id=? AND status='active' AND expires>?").get(r.user_id, r.expires)) { this.db.prepare('UPDATE subscriptions SET reminded=1 WHERE id=?').run(r.id); continue; }
        const u = this.auth.get(r.user_id), plan = this.plan(r.plan_id) || { name: '' };
        if (u && u.email) await this.email(u.email, `ينتهي اشتراكك في «${plan.name}» قريباً`, `مرحباً ${u.name || ''}،\n\nينتهي اشتراكك في باقة «${plan.name}» في ${dateAr(r.expires)}.\nجدّده من صفحة الباقات حتى لا يتوقف البناء:\n${this.link('/#plans')}`);
        this.db.prepare('UPDATE subscriptions SET reminded=1 WHERE id=?').run(r.id);
      }
    }
    for (const r of this.db.prepare("SELECT * FROM subscriptions WHERE status='active' AND expires<=?").all(t)) {
      this.db.prepare("UPDATE subscriptions SET status='expired', updated=? WHERE id=?").run(t, r.id);
      if (this.active(r.user_id)) continue; // a renewal took over
      const u = this.auth.get(r.user_id), plan = this.plan(r.plan_id) || { name: '' };
      if (u && u.email) await this.email(u.email, `انتهى اشتراكك في «${plan.name}»`, `مرحباً ${u.name || ''}،\n\nانتهى اشتراكك في باقة «${plan.name}». مشاريعك محفوظة، ويمكنك التجديد من صفحة الباقات:\n${this.link('/#plans')}`);
    }
  }
  start(everyMs = 3600000) { this.timer = setInterval(() => this.sweep().catch((e) => this.log('billing_sweep_failed', { detail: e.message })), everyMs); this.timer.unref && this.timer.unref(); }
  stop() { clearInterval(this.timer); }

  // ---------- mail ----------
  link(p) { return (this.publicUrl || '').replace(/\/+$/, '') + p; }
  async email(to, subject, text) { try { await this.mail.send({ to, subject, text }); } catch (e) { this.log('mail_failed', { detail: `${subject}: ${e.message}` }); } }
  async notifyAdmins(subject, text) {
    const s = this.settings();
    const to = s.notifyEmail ? [s.notifyEmail] : this.db.prepare("SELECT email FROM users WHERE role='admin' AND status='active'").all().map((x) => x.email);
    for (const e of to) await this.email(e, subject, text);
  }
}
const fmt = (n) => Number(n).toLocaleString('en', { maximumFractionDigits: 2 });
const dateAr = (t) => new Date(t).toLocaleDateString('ar-u-ca-gregory-nu-latn', { year: 'numeric', month: 'long', day: 'numeric' });

module.exports = { Billing, BillingError };
