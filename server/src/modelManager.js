// AI Model Manager: the registry of every model (external and internal),
// its live status, health checks and real measured metrics.
'use strict';
const { createProvider } = require('./providers');

const DEFAULT_SETTINGS = {
  defaultModel: null,          // id; null = first enabled external model
  fallbackOrder: [],           // ids tried after the default, in order
  resumeExternal: 'auto',      // 'auto' = try external again after cooldown; 'manual' = admin must resume
  cooldownMinutes: 2,          // after rate/server/network failures
  billingCooldownMinutes: 60,  // after a credit/quota failure
  healthIntervalSeconds: 30,
  disabled: [],                // ids switched off by the admin
  monthlyBudgetUSD: null,      // optional spend alert for external models (estimate)
  preferInternal: false,       // true = internal models are tried before any external one
  externalEnabled: true,       // false = external connectors are never used (internal only)
};

class ModelManager {
  constructor({ models, store, env = process.env, now = () => Date.now() }) {
    this.store = store;
    this.now = now;
    this.settings = store.getSettings(DEFAULT_SETTINGS);
    this.models = new Map();
    for (const m of models) this.add(m, env, false);
    if (!this.settings.defaultModel) {
      const ext = models.find((m) => m.type === 'external') || models[0];
      this.settings.defaultModel = ext ? ext.id : null;
    }
    if (!this.settings.fallbackOrder.length) this.settings.fallbackOrder = models.filter((m) => m.id !== this.settings.defaultModel).map((m) => m.id);
    this.metrics = store.readJSON(store.p('metrics.json'), {});
    this.timer = null;
  }

  add(m, env = process.env, persist = true) {
    if (!m.id || !m.kind || !m.type) throw new Error('model needs id, kind and type');
    const entry = {
      cfg: { ...m },
      provider: createProvider(m, env),
      state: {
        status: 'unknown',        // unknown | up | down | cooling | disabled
        reason: null,             // last failure kind
        message: null,
        cooldownUntil: 0,
        needsManualResume: false,
        lastCheck: null,
        loaded: null,
      },
    };
    this.models.set(m.id, entry);
    if (persist) this.persistSettings();
    return entry;
  }

  persistSettings() { this.store.saveSettings(this.settings); }
  updateSettings(patch) {
    const allowed = Object.keys(DEFAULT_SETTINGS);
    for (const k of Object.keys(patch)) if (allowed.includes(k)) this.settings[k] = patch[k];
    for (const id of [this.settings.defaultModel, ...this.settings.fallbackOrder]) {
      if (id && !this.models.has(id)) throw new Error(`unknown model "${id}"`);
    }
    this.persistSettings();
    return this.settings;
  }

  get(id) { return this.models.get(id); }

  isDisabled(id) { return this.settings.disabled.includes(id); }
  setEnabled(id, on) {
    if (!this.models.has(id)) throw new Error('unknown model');
    const d = new Set(this.settings.disabled);
    on ? d.delete(id) : d.add(id);
    this.settings.disabled = [...d];
    this.persistSettings();
  }

  /** Is the model usable right now? Also flips cooled-down models back to usable. */
  available(id) {
    const e = this.models.get(id);
    if (!e || this.isDisabled(id)) return false;
    const s = e.state;
    if (s.needsManualResume) return false;
    if (s.cooldownUntil && this.now() < s.cooldownUntil) return false;
    return true;
  }

  /** Ordered candidates: default first, then fallbacks, skipping unusable ones. */
  candidates(allowedTypes, complexity) {
    const order = [this.settings.defaultModel, ...this.settings.fallbackOrder, ...this.models.keys()];
    let list = [...new Set(order)].filter((id) => id && this.available(id) && (!allowedTypes || allowedTypes.includes(this.models.get(id).cfg.type)) && (this.settings.externalEnabled !== false || this.models.get(id).cfg.type !== 'external'));
    if (this.settings.preferInternal) list = [...list.filter((id) => this.models.get(id).cfg.type === 'internal'), ...list.filter((id) => this.models.get(id).cfg.type !== 'internal')];
    // Cost rule: among internal models that declare a tier, simple tasks go to the smallest, complex ones to the largest.
    // External models keep the position the admin gave them.
    if (complexity) {
      const slots = list.map((id, i) => (this.models.get(id).cfg.type === 'internal' && this.models.get(id).cfg.tier ? i : -1)).filter((i) => i >= 0);
      const tiered = slots.map((i) => list[i]).sort((a, b) => (this.models.get(a).cfg.tier - this.models.get(b).cfg.tier) * (complexity === 'simple' ? 1 : -1));
      slots.forEach((slot, k) => { list[slot] = tiered[k]; });
    }
    return list;
  }

  markFailure(id, err) {
    const e = this.models.get(id); if (!e) return;
    const s = e.state;
    const mins = err.kind === 'billing' || err.kind === 'not_found' ? this.settings.billingCooldownMinutes
      : err.kind === 'auth' ? this.settings.billingCooldownMinutes
      : this.settings.cooldownMinutes;
    s.status = 'cooling';
    s.reason = err.kind;
    s.message = String(err.message || '').slice(0, 300);
    s.cooldownUntil = this.now() + mins * 60000;
    // Credit exhaustion on an external model: if the admin chose manual resume, park it.
    if (e.cfg.type === 'external' && (err.kind === 'billing' || err.kind === 'auth') && this.settings.resumeExternal === 'manual') s.needsManualResume = true;
    this.bump(id, { failures: 1 });
  }
  markSuccess(id, { ms, usage, timing }) {
    const e = this.models.get(id); if (!e) return;
    if (this.onUse) { try { this.onUse(id); } catch { /* hook must not break builds */ } }
    Object.assign(e.state, { status: 'up', reason: null, message: null, cooldownUntil: 0 });
    const cost = this.cost(e.cfg, usage);
    this.bump(id, { tasks: 1, ms, inputTokens: (usage && usage.input) || 0, outputTokens: (usage && usage.output) || 0, costUSD: cost, timing });
  }
  resume(id) {
    const e = this.models.get(id); if (!e) throw new Error('unknown model');
    Object.assign(e.state, { needsManualResume: false, cooldownUntil: 0, status: 'unknown', reason: null, message: null });
    this.store.append('switches', { event: 'resumed_by_admin', model: id });
  }

  cost(cfg, usage) {
    if (!cfg.pricePerMTok || !usage) return 0;
    return ((usage.input || 0) * (cfg.pricePerMTok.input || 0) + (usage.output || 0) * (cfg.pricePerMTok.output || 0)) / 1e6;
  }

  bump(id, d) {
    const mo = new Date(this.now()).toISOString().slice(0, 7);
    const m = (this.metrics[id] ||= { tasks: 0, failures: 0, totalMs: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, months: {} });
    // Real measured speed (only calls long enough to measure count toward the average).
    if (d.timing && d.timing.tokensPerSec) {
      m.speedCalls = (m.speedCalls || 0) + 1; m.tpsSum = (m.tpsSum || 0) + d.timing.tokensPerSec; m.lastTps = d.timing.tokensPerSec; m.lastTpsEstimated = !!d.timing.estimated;
    }
    if (d.timing && d.timing.ttftMs != null) { m.ttftCalls = (m.ttftCalls || 0) + 1; m.ttftSum = (m.ttftSum || 0) + d.timing.ttftMs; m.lastTtftMs = d.timing.ttftMs; }
    m.tasks += d.tasks || 0; m.failures += d.failures || 0; m.totalMs += d.ms || 0;
    m.inputTokens += d.inputTokens || 0; m.outputTokens += d.outputTokens || 0; m.costUSD += d.costUSD || 0;
    const mm = (m.months[mo] ||= { tasks: 0, costUSD: 0 });
    mm.tasks += d.tasks || 0; mm.costUSD += d.costUSD || 0;
    try { this.store.writeJSON(this.store.p('metrics.json'), this.metrics); } catch { /* metrics are best-effort */ }
  }

  async check(id) {
    const e = this.models.get(id); if (!e) throw new Error('unknown model');
    const s = e.state;
    s.lastCheck = new Date(this.now()).toISOString();
    if (this.isDisabled(id)) { s.status = 'disabled'; return s; }
    try {
      const r = await e.provider.health();
      s.loaded = r.loaded || null;
      // A health check never clears a billing or rate-limit cooldown: listing models
      // works even with zero credit or while the API is throttling us.
      const keep = (s.reason === 'billing' || s.reason === 'rate' || s.reason === 'auth') && this.now() < s.cooldownUntil;
      if (!keep && !s.needsManualResume) {
        Object.assign(s, { status: 'up', reason: null, message: null, cooldownUntil: 0 });
      }
    } catch (err) {
      s.status = 'down'; s.reason = err.kind; s.message = String(err.message).slice(0, 300);
    }
    return s;
  }
  async checkAll() { await Promise.all([...this.models.keys()].map((id) => this.check(id).catch(() => {}))); }
  startHealthLoop() {
    this.stopHealthLoop();
    this.checkAll();
    this.timer = setInterval(() => this.checkAll(), this.settings.healthIntervalSeconds * 1000);
    this.timer.unref();
  }
  stopHealthLoop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  snapshot() {
    const mo = new Date(this.now()).toISOString().slice(0, 7);
    return [...this.models.values()].map(({ cfg, state }) => {
      const m = this.metrics[cfg.id] || { tasks: 0, failures: 0, totalMs: 0, costUSD: 0, inputTokens: 0, outputTokens: 0, months: {} };
      const usable = this.available(cfg.id);
      return {
        id: cfg.id, label: cfg.label || cfg.id, type: cfg.type, kind: cfg.kind, model: cfg.model, baseUrl: cfg.baseUrl || null,
        license: cfg.license || null, hasKey: this.models.get(cfg.id).provider.hasKey, gpuAgent: !!cfg.gpuAgentUrl, tier: cfg.tier || null, local: !!cfg.local, variant: cfg.variant || null,
        disabled: this.isDisabled(cfg.id), usable,
        status: this.isDisabled(cfg.id) ? 'disabled' : (!usable && state.status !== 'down' ? 'cooling' : state.status),
        reason: state.reason, message: state.message, needsManualResume: state.needsManualResume,
        cooldownUntil: state.cooldownUntil || null, lastCheck: state.lastCheck, loaded: state.loaded,
        isDefault: this.settings.defaultModel === cfg.id,
        fallbackRank: this.settings.fallbackOrder.indexOf(cfg.id),
        metrics: {
          tasks: m.tasks, failures: m.failures, avgMs: m.tasks ? Math.round(m.totalMs / m.tasks) : null,
          avgTokensPerSec: m.speedCalls ? +(m.tpsSum / m.speedCalls).toFixed(1) : null, lastTokensPerSec: m.lastTps ?? null, speedEstimated: !!m.lastTpsEstimated,
          avgTtftMs: m.ttftCalls ? Math.round(m.ttftSum / m.ttftCalls) : null, lastTtftMs: m.lastTtftMs ?? null,
          inputTokens: m.inputTokens, outputTokens: m.outputTokens, costUSD: +m.costUSD.toFixed(4),
          monthCostUSD: +(((m.months || {})[mo] || {}).costUSD || 0).toFixed(4), monthTasks: ((m.months || {})[mo] || {}).tasks || 0,
        },
      };
    });
  }
}

module.exports = { ModelManager, DEFAULT_SETTINGS };
