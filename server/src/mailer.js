// Outgoing mail: password resets, subscription requests, activation, reminders.
// Where the settings come from (first match wins):
//   1. the server's environment: RESEND_API_KEY (+ MAIL_FROM), or MAIL_WEBHOOK_URL, MAIL_WEBHOOK_AUTH, MAIL_FROM;
//   2. the administrator's email settings in the platform (stored on the server, the key is never sent back to a page).
// With a URL, each message is POSTed there as JSON ({from, to, subject, text}): this is the HTTP API of
// providers such as Resend (https://api.resend.com/emails, "Authorization: Bearer <key>").
// Without one, the message is written to data/outbox/ only: no email is actually sent.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

class Mailer {
  constructor({ dir, env = process.env, settings = null }) {
    this.dir = dir;
    // RESEND_API_KEY alone is enough: it means Resend's HTTP API (what the `resend` library calls), no SMTP.
    const resendKey = String(env.RESEND_API_KEY || '').trim();
    this.env = {
      url: env.MAIL_WEBHOOK_URL || (resendKey ? 'https://api.resend.com/emails' : ''),
      auth: env.MAIL_WEBHOOK_AUTH || resendKey,
      from: env.MAIL_FROM || env.RESEND_FROM || '',
    };
    this.settings = settings; // () => { url, auth, from } saved by the administrator
    fs.mkdirSync(dir, { recursive: true });
  }
  config() {
    if (this.env.url) return { ...this.env, source: 'env' };
    const s = (this.settings && this.settings()) || {};
    return s.url ? { url: s.url, auth: s.auth || '', from: s.from || '', source: 'settings' } : { url: '', auth: '', from: '', source: 'none' };
  }
  get mode() { return this.config().url ? 'webhook' : 'outbox'; }
  /** Resend needs "Authorization: Bearer <key>" and a sender; fix the two most common setting mistakes. */
  static normalize(c) {
    const out = { ...c };
    const key = String(out.auth || '').trim();
    if (key && !/\s/.test(key)) out.auth = 'Bearer ' + key;          // a bare key pasted without "Bearer "
    else out.auth = key;
    if (/resend\.com/i.test(out.url || '') && !String(out.from || '').trim()) out.from = 'Bannaa <onboarding@resend.dev>';
    return out;
  }
  /** The provider's answer in plain Arabic, so the administrator knows what to change. */
  static explain(status, detail) {
    const d = String(detail || '');
    if (status === 401 || /api key is invalid|invalid api key|missing api key/i.test(d)) return 'مفتاح Resend غير صحيح أو ناقص. انسخ المفتاح (يبدأ بـ re_) من resend.com ← API Keys والصقه كما هو.';
    if (/only send testing emails to your own email/i.test(d) || (status === 403 && /testing emails/i.test(d))) return 'Resend يسمح الآن بالإرسال إلى بريدك المسجّل عنده فقط. لإرسال للمشتركين أضف نطاقك (دومين) في resend.com ← Domains وتحقّق منه، ثم ضع في «المرسِل» بريداً من هذا النطاق.';
    if (/domain is not verified|not verified/i.test(d)) return 'نطاق بريد «المرسِل» غير متحقَّق منه في Resend. تحقّق منه في resend.com ← Domains، أو اترك «المرسِل» فارغاً مؤقتاً.';
    if (/from/i.test(d) && (status === 422 || status === 400)) return 'عنوان «المرسِل» غير صالح. اكتبه بالشكل: Bannaa <noreply@نطاقك>، أو اتركه فارغاً.';
    if (status === 429) return 'تجاوزت حد الإرسال في Resend مؤقتاً. حاول بعد دقيقة.';
    if (status >= 500) return 'خادم Resend لا يستجيب الآن. حاول لاحقاً.';
    return '';
  }
  async send(msg) {
    const c = Mailer.normalize(this.config());
    if (c.url) {
      const res = await fetch(c.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(c.auth ? { authorization: c.auth } : {}) },
        body: JSON.stringify(c.from && !msg.from ? { from: c.from, ...msg } : msg),
        signal: AbortSignal.timeout(10000),
      }).catch((err) => { const e = new Error('تعذّر الاتصال بمزوّد البريد. تأكد من العنوان: https://api.resend.com/emails — ' + err.message); e.status = 0; throw e; });
      if (!res.ok) {
        // the provider's own explanation (never contains the key) helps the administrator fix the settings
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        const ar = Mailer.explain(res.status, detail);
        const e = new Error(`${ar ? ar + ' — ' : ''}mail provider HTTP ${res.status}${detail ? ': ' + detail : ''}`); e.status = res.status; e.arabic = ar; throw e;
      }
      return { mode: 'webhook' };
    }
    const file = path.join(this.dir, `${Date.now()}-${msg.to.replace(/[^a-z0-9@._-]/gi, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...msg }, null, 2), { mode: 0o600 });
    console.log(`[mail:outbox] to=${msg.to} subject="${msg.subject}" file=${file}`);
    return { mode: 'outbox', file };
  }
}

module.exports = { Mailer };
