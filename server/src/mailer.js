// Outgoing mail: password resets, subscription requests, activation, reminders.
// - If MAIL_WEBHOOK_URL is set, the message is POSTed there as JSON
//   ({to, subject, text}); point it at your email provider's HTTP API or a small relay.
// - Otherwise the message is written to data/outbox/ and the server console, so an
//   administrator can deliver the link by hand. No email is actually sent in that case.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

class Mailer {
  constructor({ dir, env = process.env }) {
    this.dir = dir;
    this.webhook = env.MAIL_WEBHOOK_URL || '';
    this.webhookAuth = env.MAIL_WEBHOOK_AUTH || '';
    // Sender address (e.g. "Bannaa <noreply@your-domain>"): needed by providers such as Resend (https://api.resend.com/emails).
    this.from = env.MAIL_FROM || '';
    fs.mkdirSync(dir, { recursive: true });
  }
  get mode() { return this.webhook ? 'webhook' : 'outbox'; }
  async send(msg) {
    if (this.webhook) {
      const res = await fetch(this.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.webhookAuth ? { authorization: this.webhookAuth } : {}) },
        body: JSON.stringify(this.from && !msg.from ? { from: this.from, ...msg } : msg),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`mail webhook HTTP ${res.status}`);
      return { mode: 'webhook' };
    }
    const file = path.join(this.dir, `${Date.now()}-${msg.to.replace(/[^a-z0-9@._-]/gi, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...msg }, null, 2), { mode: 0o600 });
    console.log(`[mail:outbox] to=${msg.to} subject="${msg.subject}" file=${file}`);
    return { mode: 'outbox', file };
  }
}

module.exports = { Mailer };
