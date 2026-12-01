// Anti-abuse for sign-ups and the free trial, at no cost:
//  - temporary (disposable) email domains are refused at sign-up;
//  - the free trial is once per device and at most N times per network in 30 days, whatever the account.
// Devices and networks are stored only as salted hashes (never the raw IP or cookie).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIST_FILE = path.resolve(__dirname, '..', 'config', 'disposable_domains.txt');

class AntiAbuse {
  constructor({ db, auth, salt }) {
    this.db = db; this.auth = auth; this.salt = salt || 'bannaa';
    db.exec(`CREATE TABLE IF NOT EXISTS trial_claims(
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, device_hash TEXT, net_hash TEXT, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS trial_claims_device ON trial_claims(device_hash);
      CREATE INDEX IF NOT EXISTS trial_claims_net ON trial_claims(net_hash, at);`);
    let base = [];
    try { base = fs.readFileSync(LIST_FILE, 'utf8').split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#')); } catch { /* no list */ }
    this.base = new Set(base);
  }
  hash(v) { return v ? crypto.createHash('sha256').update(this.salt + '|' + v).digest('hex').slice(0, 40) : null; }

  // ---------- settings ----------
  settings() {
    const s = this.auth.getSetting('antiAbuse', {}) || {};
    return { blockDisposable: s.blockDisposable !== false, extraDomains: Array.isArray(s.extraDomains) ? s.extraDomains : [], trialOncePerDevice: s.trialOncePerDevice !== false, trialsPerNetwork: Number.isInteger(s.trialsPerNetwork) ? s.trialsPerNetwork : 3, listSize: this.base.size };
  }
  update(p = {}) {
    const s = this.settings();
    const clean = (arr) => [...new Set((Array.isArray(arr) ? arr : String(arr || '').split(/[\s,]+/)).map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))].slice(0, 500);
    const next = {
      blockDisposable: p.blockDisposable !== undefined ? !!p.blockDisposable : s.blockDisposable,
      extraDomains: p.extraDomains !== undefined ? clean(p.extraDomains) : s.extraDomains,
      trialOncePerDevice: p.trialOncePerDevice !== undefined ? !!p.trialOncePerDevice : s.trialOncePerDevice,
      trialsPerNetwork: p.trialsPerNetwork !== undefined ? Math.max(0, Math.min(50, Math.floor(+p.trialsPerNetwork || 0))) : s.trialsPerNetwork,
    };
    this.auth.setSetting('antiAbuse', next);
    return this.settings();
  }

  // ---------- sign-up ----------
  isDisposable(email) {
    const s = this.settings(); if (!s.blockDisposable) return false;
    let d = String(email || '').trim().toLowerCase().split('@')[1] || '';
    const extra = new Set(s.extraDomains);
    while (d && d.includes('.')) { if (this.base.has(d) || extra.has(d)) return true; d = d.slice(d.indexOf('.') + 1); }
    return false;
  }

  // ---------- free trial ----------
  /** Throws an error with code/status when this device or network already used the trial for another account. */
  checkTrial(userId, { deviceId, ip } = {}) {
    const s = this.settings();
    const dev = this.hash(deviceId), net = this.hash(ip);
    if (s.trialOncePerDevice && dev && this.db.prepare('SELECT 1 FROM trial_claims WHERE device_hash=? AND user_id<>?').get(dev, userId))
      throw Object.assign(new Error('استُخدمت التجربة المجانية من هذا الجهاز من قبل بحساب آخر. التجربة مرة واحدة لكل جهاز؛ اختر باقة مدفوعة.'), { code: 'trial_device_used', status: 409 });
    if (s.trialsPerNetwork > 0 && net) {
      const n = this.db.prepare('SELECT COUNT(DISTINCT user_id) n FROM trial_claims WHERE net_hash=? AND user_id<>? AND at>?').get(net, userId, Date.now() - 30 * 86400000).n;
      if (n >= s.trialsPerNetwork) throw Object.assign(new Error('بلغت التجارب المجانية من هذه الشبكة الحد المسموح هذا الشهر. اختر باقة مدفوعة، أو تواصل مع الإدارة.'), { code: 'trial_network_used', status: 409 });
    }
  }
  recordTrial(userId, { deviceId, ip } = {}) {
    this.db.prepare('INSERT INTO trial_claims(user_id,device_hash,net_hash,at) VALUES(?,?,?,?)').run(userId, this.hash(deviceId), this.hash(ip), Date.now());
  }
}

module.exports = { AntiAbuse };
