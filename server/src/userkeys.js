// Subscriber's own AI key (bring your own key).
// - A subscriber saves their Anthropic API key; it is tested (free model list call), encrypted with
//   AES-256-GCM and stored. Only its last 4 characters are ever shown again.
// - Their builds then run on a private router that holds ONLY their key: if it fails (no credit,
//   revoked), the build stops with a clear message and never falls back to the platform's key.
// - Tokens spent on their own key are not counted against their plan's AI limit.
// Encryption secret: BANNAA_SECRET if set, otherwise a random secret kept in <data>/secret.key
// (on the persistent disk, so keys survive restarts; include it in backups with the database).
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ModelManager } = require('./modelManager');
const { ModelRouter } = require('./router');

const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,200}$/;
class KeyError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

// The private router needs a store for its manager; nothing of a subscriber's run is written to the platform's files.
const memoryStore = () => ({ getSettings: (d) => ({ ...d }), saveSettings() {}, readJSON: (_p, d) => d, writeJSON() {}, p: (x) => x, append() {} });

class UserKeys {
  constructor({ db, dataDir, env = process.env, engines = null, log = () => {}, fetchImpl = fetch, now = () => Date.now() }) {
    Object.assign(this, { db, engines, log, fetchImpl, now });
    db.exec(`CREATE TABLE IF NOT EXISTS user_keys(
      user_id TEXT PRIMARY KEY, provider TEXT NOT NULL, enc TEXT NOT NULL, hint TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, last_check INTEGER, last_ok INTEGER, last_error TEXT)`);
    this.secret = this.loadSecret(env.BANNAA_SECRET, dataDir);
  }
  loadSecret(fromEnv, dataDir) {
    if (fromEnv) return crypto.createHash('sha256').update(String(fromEnv)).digest();
    const file = path.join(dataDir, 'secret.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
    return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  }
  encrypt(text) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', this.secret, iv);
    const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
  }
  decrypt(enc) {
    const [v, iv, tag, data] = String(enc).split('.');
    if (v !== 'v1') throw new Error('unknown key format');
    const d = crypto.createDecipheriv('aes-256-gcm', this.secret, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  }
  anthropicBase() { const p = this.engines && this.engines.providers && this.engines.providers.anthropic; return ((p && p.baseUrl) || 'https://api.anthropic.com').replace(/\/+$/, ''); }

  has(userId) { return !!this.db.prepare('SELECT 1 FROM user_keys WHERE user_id=?').get(userId); }
  status(userId) {
    const r = this.db.prepare('SELECT * FROM user_keys WHERE user_id=?').get(userId);
    return r ? { hasKey: true, provider: r.provider, hint: '…' + r.hint, saved: r.updated, checked: r.last_check, ok: r.last_ok == null ? null : !!r.last_ok, error: r.last_error || null } : { hasKey: false };
  }
  /** Test the key (listing models costs nothing), then save it encrypted. */
  async set(userId, key) {
    key = String(key || '').trim();
    if (!KEY_RE.test(key)) throw new KeyError('bad_key', 'المفتاح غير صحيح. مفتاح Anthropic يبدأ بـ sk-ant- وتنسخه من console.anthropic.com ← API Keys.');
    let res;
    try { res = await this.fetchImpl(`${this.anthropicBase()}/v1/models?limit=1`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(15000) }); }
    catch (e) { throw new KeyError('key_unreachable', 'تعذّر الاتصال بـ Anthropic للتحقق من المفتاح. حاول بعد قليل.', 502); }
    if (res.status === 401 || res.status === 403) throw new KeyError('key_rejected', 'رفضت Anthropic هذا المفتاح: تأكد أنك نسخته كاملاً وأنه غير ملغى.');
    if (!res.ok) throw new KeyError('key_check_failed', `لم يُتحقق من المفتاح (HTTP ${res.status}). حاول بعد قليل.`, 502);
    const t = this.now();
    this.db.prepare(`INSERT INTO user_keys(user_id,provider,enc,hint,created,updated,last_check,last_ok,last_error) VALUES(?,?,?,?,?,?,?,1,NULL)
      ON CONFLICT(user_id) DO UPDATE SET enc=excluded.enc, hint=excluded.hint, updated=excluded.updated, last_check=excluded.last_check, last_ok=1, last_error=NULL`)
      .run(userId, 'anthropic', this.encrypt(key), key.slice(-4), t, t, t);
    this.log('own_key_saved', { userId, detail: { hint: key.slice(-4) } });
    return this.status(userId);
  }
  remove(userId) {
    const n = this.db.prepare('DELETE FROM user_keys WHERE user_id=?').run(userId).changes;
    if (n) this.log('own_key_removed', { userId });
    return { removed: !!n };
  }
  noteResult(userId, ok, error) { this.db.prepare('UPDATE user_keys SET last_check=?, last_ok=?, last_error=? WHERE user_id=?').run(this.now(), ok ? 1 : 0, ok ? null : String(error || '').slice(0, 300), userId); }

  /**
   * A router that can only use this subscriber's key: the platform's Anthropic models, same engines and
   * settings, each with their key instead of the platform's. Returns null when they have no key.
   */
  routerFor(userId) {
    const r = this.db.prepare('SELECT enc FROM user_keys WHERE user_id=?').get(userId);
    if (!r || !this.engines) return null;
    let key; try { key = this.decrypt(r.enc); } catch (e) { this.log('own_key_unreadable', { userId, detail: e.message }); return null; }
    const models = this.engines.models().filter((m) => m.kind === 'anthropic' && m.apiKeyEnv === 'ANTHROPIC_API_KEY')
      .map(({ apiKeyEnv, ...m }) => ({ ...m, apiKey: key, label: m.label }));
    if (!models.length) return null;
    const store = memoryStore();
    const manager = new ModelManager({ models, store, env: {} });
    return new ModelRouter({ manager, store });
  }
}

module.exports = { UserKeys, KeyError };
