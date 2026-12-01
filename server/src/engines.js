// Bannaa engines: the four branded engines users pick from (config/models_config.yaml).
// Users only ever see engine names; backend models stay on the server.
// Keys are never read from the YAML: every provider names an environment variable.
'use strict';
const fs = require('node:fs');

/** Minimal YAML subset: nested maps by indentation, "- scalar" lists, quoted/plain scalars, # comments. */
function parseYaml(text) {
  const lines = [];
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const s = stripComment(raw);
    if (!s.trim()) continue;
    lines.push({ ind: s.match(/^ */)[0].length, s: s.trim() });
  }
  let i = 0;
  function block(ind) {
    if (i >= lines.length) return null;
    if (lines[i].s.startsWith('- ')) {
      const arr = [];
      while (i < lines.length && lines[i].ind === ind && lines[i].s.startsWith('- ')) { arr.push(scalar(lines[i].s.slice(2).trim())); i++; }
      return arr;
    }
    const obj = {};
    while (i < lines.length && lines[i].ind === ind) {
      const m = lines[i].s.match(/^([^:]+?):(?:\s+(.*))?$/);
      if (!m) throw new Error(`YAML: cannot read line "${lines[i].s}"`);
      i++;
      const key = m[1].trim().replace(/^["']|["']$/g, '');
      if (m[2] !== undefined && m[2] !== '') obj[key] = scalar(m[2].trim());
      else if (i < lines.length && lines[i].ind > ind) obj[key] = block(lines[i].ind);
      else obj[key] = null;
    }
    return obj;
  }
  const out = block(0) || {};
  if (i < lines.length) throw new Error(`YAML: unexpected indentation at "${lines[i].s}"`);
  return out;
}
function stripComment(line) {
  let q = null;
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (k === 0 || /\s/.test(line[k - 1]))) return line.slice(0, k);
  }
  return line;
}
/** Flow collections: [a, b] and { k: v, k2: { ... } } (nested), with quoted strings. */
function flow(v) {
  let i = 0;
  const ws = () => { while (/\s/.test(v[i] || '')) i++; };
  function val() {
    ws();
    if (v[i] === '[') { i++; const a = []; ws(); if (v[i] === ']') { i++; return a; } for (;;) { a.push(val()); ws(); if (v[i] === ',') { i++; continue; } if (v[i] === ']') { i++; return a; } throw new Error(`YAML: bad list "${v}"`); } }
    if (v[i] === '{') { i++; const o = {}; ws(); if (v[i] === '}') { i++; return o; } for (;;) { ws(); const k = atom(':'); if (v[i] !== ':') throw new Error(`YAML: bad map "${v}"`); i++; o[String(k).trim()] = val(); ws(); if (v[i] === ',') { i++; continue; } if (v[i] === '}') { i++; return o; } throw new Error(`YAML: bad map "${v}"`); } }
    return atom(',]}');
  }
  function atom(stops) {
    ws();
    if (v[i] === '"' || v[i] === "'") { const q = v[i]; let j = i + 1; while (j < v.length && v[j] !== q) j += v[j] === '\\' ? 2 : 1; const t = v.slice(i, j + 1); i = j + 1; return scalar(t); }
    let j = i; while (j < v.length && !stops.includes(v[j])) j++;
    const t = v.slice(i, j).trim(); i = j; return scalar(t);
  }
  const out = val(); ws();
  if (i < v.length) throw new Error(`YAML: unexpected "${v.slice(i)}"`);
  return out;
}
function scalar(v) {
  if (/^[\[{]/.test(v)) return flow(v);
  if (/^".*"$/.test(v)) return JSON.parse(v);
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  if (v === 'true') return true; if (v === 'false') return false; if (v === 'null' || v === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

const modelId = (provider, model) => `${provider}-${model}`.toLowerCase().replace(/[^a-z0-9.-]+/g, '-');
const HEAVY = /(dashboard|admin|erp|crm|inventory|accounting|pos\b|multi[- ]?user|roles?|لوحة\s*(تحكم|إدارة|ادارة)|نظام|منصة|مخزون|محاسب|نقاط\s*البيع|صلاحيات|متعدد|تقارير|حجوزات|إدارة|ادارة)/i;
const SIMPLE = /(landing|single page|prototype|mockup|button|card|form|صفحة\s*(هبوط|واحدة|تعريفية)|نموذج\s*أولي|واجهة\s*بسيطة|بسيط|بطاقة|زر|عداد|ساعة|آلة\s*حاسبة)/i;

// LiteLLM-style "provider/model" prefixes known without a providers section (keys always from the environment).
const KNOWN_PROVIDERS = {
  anthropic: { kind: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  openrouter: { kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
  openai: { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
};
// Old engine ids (and the hyphenated ones of the first studio page) keep working.
const ALIASES = { auto: 'benaa_auto', 'core-1': 'benaa_core_1', core1: 'benaa_core_1', 'pro-x': 'benaa_pro_x', prox: 'benaa_pro_x', flash: 'benaa_flash' };

/**
 * Engine config. Two layouts are read:
 *  - version 1 (LiteLLM style): defaults, models.<engine>.litellm_model, roles.<role>.{primary,fallbacks,max_tokens,temperature,max_cost_usd_per_call};
 *  - the first layout: providers + engines.<id>.backends.
 * Bannaa additions in either: name/nameEn/role/instructions/route per engine, replacements, pricing.
 */
class Engines {
  constructor(cfg) {
    this.defaults = cfg.defaults || {};
    this.providers = { ...KNOWN_PROVIDERS, ...(cfg.providers || {}) };
    this.pricing = cfg.pricing || {};
    this.replacements = cfg.replacements || {};
    this.roles = cfg.roles || {};
    const src = cfg.models || cfg.engines || {};
    this.engines = {};
    for (const [id, e] of Object.entries(src)) {
      if (!e) throw new Error(`models_config.yaml: engine "${id}" is empty`);
      const backends = e.litellm_model ? [e.litellm_model, ...(e.fallback_models || [])] : e.backends;
      if (!Array.isArray(backends) || !backends.length) throw new Error(`models_config.yaml: engine "${id}" needs litellm_model`);
      this.engines[id] = { ...e, name: e.name || id, backends };
    }
    const def = this.canon(cfg.default);
    this.defaultId = this.engines[def] ? def : Object.keys(this.engines)[0];
    if (!this.defaultId) throw new Error('models_config.yaml: no engines defined');
    for (const [id, e] of Object.entries(this.engines)) {
      for (const b of e.backends) this.split(b, id);
      if (e.route) for (const t of Object.values(e.route)) if (!this.engines[this.canon(t)]) throw new Error(`models_config.yaml: engine "${id}" routes to unknown engine "${t}"`);
    }
    for (const [r, x] of Object.entries(this.roles)) {
      for (const t of [x.primary, ...(x.fallbacks || [])]) if (!this.engines[this.canon(t)]) throw new Error(`models_config.yaml: role "${r}" uses unknown engine "${t}"`);
    }
  }
  static load(file) { return new Engines(parseYaml(fs.readFileSync(file, 'utf8'))); }
  canon(id) {
    if (id == null) return id;
    const s = String(id);
    if (this.engines && this.engines[s]) return s;
    const u = s.replace(/-/g, '_');
    if (this.engines && this.engines[u]) return u;
    if (this.engines && this.engines['benaa_' + u]) return 'benaa_' + u;
    return ALIASES[s] || s;
  }
  split(backend, engineId = '?') {
    const k = String(backend).indexOf('/');
    const provider = String(backend).slice(0, k), model = String(backend).slice(k + 1);
    if (k < 1 || !model || !this.providers[provider]) throw new Error(`models_config.yaml: engine "${engineId}" model "${backend}" must be provider/model with a known provider (${Object.keys(this.providers).join(', ')})`);
    return { provider, model, id: modelId(provider, model) };
  }
  /** Backends of one engine: its model, then the successor of a retired model (replacements). */
  chain(engineId) {
    const e = this.engines[this.canon(engineId)];
    if (!e) return [];
    const out = [];
    for (const b of e.backends) { out.push(b); if (this.replacements[b]) out.push(this.replacements[b]); }
    return [...new Set(out)];
  }
  allBackends() { const s = new Set(); for (const id of Object.keys(this.engines)) for (const b of this.chain(id)) s.add(b); return [...s]; }
  /** Model-manager entries generated from every backend (deduplicated). */
  models() {
    const d = this.defaults;
    return this.allBackends().map((b) => {
      const { provider, model, id } = this.split(b);
      const p = this.providers[provider];
      const price = this.pricing[b];
      return {
        id, label: `${provider}: ${model}`, type: 'external', kind: p.kind || 'anthropic', model,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), apiKeyEnv: p.apiKeyEnv, maxTokens: p.maxTokens || 32000,
        ...(price ? { pricePerMTok: { input: price.input, output: price.output, ...(price.over_100k ? { over100k: price.over_100k } : {}) } } : {}),
        ...(d.timeout_s ? { idleMs: d.timeout_s * 1000, timeoutMs: Math.max(d.timeout_s * 1000 * 10, 1800000) } : {}),
        ...(d.max_retries != null ? { maxRetries: d.max_retries } : {}),
        ...(d.backoff_base_s ? { backoffBaseS: d.backoff_base_s } : {}),
        ...(d.temperature != null ? { temperature: d.temperature } : {}),
        license: 'Commercial API', engineBackend: true,
      };
    });
  }
  has(id) { return Object.prototype.hasOwnProperty.call(this.engines, this.canon(id)); }
  /** What the browser may see: names and roles only, never backend models or providers. */
  publicList() {
    return Object.entries(this.engines).map(([id, e]) => ({ id, name: e.name, nameEn: e.nameEn || e.name, role: e.role || '', auto: !!e.route, default: id === this.defaultId }));
  }
  /** Role settings for the router: { maxTokens, temperature, maxCostUsd } plus its engine chain. */
  role(name) {
    const r = this.roles[name];
    if (!r) return null;
    const engines = [r.primary, ...(r.fallbacks || [])].map((x) => this.canon(x));
    return {
      engines, fallbacks: (r.fallbacks || []).map((x) => this.canon(x)), prefer: [...new Set(engines.flatMap((e) => this.chain(e)))].map((b) => this.split(b).id),
      call: { maxTokens: r.max_tokens || null, temperature: r.temperature != null ? r.temperature : this.defaults.temperature != null ? this.defaults.temperature : null, maxCostUsd: r.max_cost_usd_per_call || null },
    };
  }
  size(request, complexity) {
    const r = String(request || '');
    if (HEAVY.test(r) || r.length > 1500) return 'heavy';
    if (complexity === 'simple' || (SIMPLE.test(r) && r.length < 600)) return 'simple';
    return 'standard';
  }
  /**
   * Resolve the engine for one build (the developer role). Auto routes by request size to another engine.
   * Chain: the chosen engine, then the developer role's fallbacks (other engines), each with its successor model.
   * Returns { id, name, instructions, prefer: [modelIds], call, architect, routedTo, size, label }.
   */
  resolve(engineId, { request = '', complexity = null } = {}) {
    const asked = this.has(engineId) ? this.canon(engineId) : this.defaultId;
    let id = asked, size = null;
    const a = this.engines[asked];
    if (a.route) { size = this.size(request, complexity); const t = this.canon(a.route[size]); if (t && this.engines[t] && !this.engines[t].route) id = t; }
    const e = this.engines[id];
    const dev = this.role('developer');
    // a cheaper engine the user chose never falls back to a pricier primary: only the role's fallbacks follow it
    const engChain = [id, ...(dev ? dev.fallbacks.filter((x) => x !== id) : [])];
    const prefer = [...new Set(engChain.flatMap((x) => this.chain(x)))].map((b) => this.split(b).id);
    const instructions = [a.route ? a.instructions : null, e.instructions].filter(Boolean).join('\n');
    return {
      id: asked, name: a.name, routedTo: id !== asked ? id : null, routedName: id !== asked ? e.name : null, size,
      instructions, prefer, call: dev ? dev.call : { temperature: this.defaults.temperature ?? null },
      architect: this.role('architect'),
      label: id !== asked ? `${a.name} → ${e.name}` : e.name,
    };
  }
}

module.exports = { Engines, parseYaml, modelId };
