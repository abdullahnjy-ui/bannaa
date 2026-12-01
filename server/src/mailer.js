// Outgoing mail: password resets, subscription requests, activation, reminders.
// Where the settings come from (first match wins):
//   1. the server's environment: MAIL_WEBHOOK_URL, MAIL_WEBHOOK_AUTH, MAIL_FROM;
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
    this.env = { url: env.MAIL_WEBHOOK_URL || '', auth: env.MAIL_WEBHOOK_AUTH || '', from: env.MAIL_FROM || '' };
    this.settings = settings; // () => { url, auth, from } saved by the administrator
    fs.mkdirSync(dir, { recursive: true });
  }
  config() {
    if (this.env.url) return { ...this.env, source: 'env' };
    const s = (this.settings && this.settings()) || {};
    return s.url ? { url: s.url, auth: s.auth || '', from: s.from || '', source: 'settings' } : { url: '', auth: '', from: '', source: 'none' };
  }
  get mode() { return this.config().url ? 'webhook' : 'outbox'; }
  async send(msg) {
    const c = this.config();
    if (c.url) {
      const res = await fetch(c.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(c.auth ? { authorization: c.auth } : {}) },
        body: JSON.stringify(c.from && !msg.from ? { from: c.from, ...msg } : msg),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        // the provider's own explanation (never contains the key) helps the administrator fix the settings
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        const e = new Error(`mail provider HTTP ${res.status}${detail ? ': ' + detail : ''}`); e.status = res.status; throw e;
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
