// Model Router: picks the best usable model for a task and fails over
// automatically. If a model dies mid-stream, the text written so far is kept
// and the next model is asked to continue from exactly that point, so no
// progress is lost during a switch.
'use strict';
const { ProviderError } = require('./providers');

const SWITCH_KINDS = new Set(['billing', 'auth', 'rate', 'server', 'network', 'not_found']);
const RETRY_KINDS = new Set(['rate', 'server', 'network']);
const sleep = (ms, signal) => new Promise((ok) => { const t = setTimeout(ok, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true }); });

/**
 * Upper bound on output tokens so one call cannot cost more than maxCostUsd (models_config.yaml: max_cost_usd_per_call).
 * Input is estimated from the prompt size (about 3 characters per token, on the safe side for Arabic).
 * Returns null when there is no cap or no price for this model, 0 when even a short answer would exceed it.
 */
function costCap(cfg, messages, maxCostUsd) {
  const pr = cfg.pricePerMTok;
  if (!maxCostUsd || !pr || !pr.output) return null;
  const inTok = Math.ceil(JSON.stringify(messages).length / 3);
  const tier = pr.over100k && inTok > 100000 ? pr.over100k : pr;
  const left = maxCostUsd - (inTok * (tier.input || 0)) / 1e6;
  return left <= 0 ? 0 : Math.floor((left / tier.output) * 1e6);
}

function continuationMessages(messages, partial) {
  const last = messages[messages.length - 1];
  return [
    ...messages.slice(0, -1),
    {
      role: 'user',
      content: `${last.content}\n\n---\nIMPORTANT: A previous attempt was interrupted after writing the text between <partial> tags. ` +
        `Continue EXACTLY from the last character. Output ONLY the remaining text: do not repeat anything, ` +
        `do not add any explanation or markdown fences.\n<partial>\n${partial}\n</partial>`,
    },
  ];
}

/**
 * Join a continuation to a partial answer. We deliberately do NOT try to strip
 * text the model may have repeated: HTML is full of legitimately repeated
 * markup (rows, cards, list items), and guessing an "overlap" silently deletes
 * real content. Only a stray opening code fence is removed.
 */
function joinContinuation(partial, cont) {
  return partial + cont.replace(/^\s*```[a-z]*\n?/i, '');
}

class ModelRouter {
  constructor({ manager, store }) {
    this.manager = manager;
    this.store = store;
  }

  /**
   * Run one generation task with automatic failover.
   * hooks: onText(fullText), onModel({id,label,type}), onSwitch({from,to,reason,message,keptChars}), onCheckpoint(text)
   * Returns { text, usage, truncated, model, attempts }.
   */
  async generate(messages, { signal, onText, onModel, onSwitch, onCheckpoint, task = 'build', jobId = null, initialPartial = '', allowedTypes = null, complexity = null, prefer = null, call = null } = {}) {
    // call: per-role settings from models_config.yaml { maxTokens, temperature, maxCostUsd }
    const tried = new Set();
    const retries = {};
    const attempts = [];
    let partial = initialPartial || '';
    let prev = null;

    for (;;) {
      if (signal && signal.aborted) throw new ProviderError('aborted', 'aborted');
      const cands = this.manager.candidates(allowedTypes, complexity);
      // prefer: models the AI Core chose for this task go first; the rest stay as failover.
      if (prefer && prefer.length) cands.sort((a, b) => (prefer.includes(a) ? prefer.indexOf(a) : 1e9) - (prefer.includes(b) ? prefer.indexOf(b) : 1e9));
      const id = cands.find((x) => !tried.has(x));
      if (!id) {
        const err = new ProviderError('unavailable', allowedTypes && allowedTypes.length === 1
          ? `No ${allowedTypes[0]} model is available right now for this account.`
          : 'No model is available right now: every external and internal model failed or is cooling down.');
        err.partial = partial; err.attempts = attempts;
        throw err;
      }
      tried.add(id);
      const e = this.manager.get(id);
      const info = { id, label: e.cfg.label || id, type: e.cfg.type };
      if (prev) {
        const sw = { from: prev.id, to: id, fromLabel: prev.label, toLabel: info.label, reason: prev.kind, message: prev.message, keptChars: partial.length, task, jobId };
        this.store.append('switches', { event: 'switch', ...sw });
        onSwitch && onSwitch(sw);
      }
      onModel && onModel(info);

      const msgs = partial ? continuationMessages(messages, partial) : messages;
      const base = partial;
      // Per-call cost cap: lower max_tokens to fit, or skip this model if even a short answer would cost too much.
      let maxTokens = call && call.maxTokens ? Math.min(call.maxTokens, e.cfg.maxTokens || call.maxTokens) : undefined;
      const capTok = costCap(e.cfg, msgs, call && call.maxCostUsd);
      if (capTok !== null) {
        if (capTok < 1024) {
          const message = `This call could cost more than $${call.maxCostUsd} on ${info.label}; skipped.`;
          attempts.push({ id, ok: false, kind: 'cost_cap', message });
          this.store.append('tasks', { event: 'skipped', model: id, task, jobId, kind: 'cost_cap', message });
          prev = { id, label: info.label, kind: 'cost_cap', message };
          continue;
        }
        maxTokens = Math.min(maxTokens || e.cfg.maxTokens || 32000, capTok);
      }
      const t0 = Date.now();
      let lastCk = 0;
      try {
        const r = await e.provider.stream(msgs, {
          signal, maxTokens, temperature: call && call.temperature != null ? call.temperature : undefined,
          onText: (txt) => {
            const full = base ? joinContinuation(base, txt) : txt;
            onText && onText(full);
            if (onCheckpoint && full.length - lastCk > 2000) { lastCk = full.length; onCheckpoint(full); }
          },
        });
        const text = base ? joinContinuation(base, r.text) : r.text;
        this.manager.markSuccess(id, { ms: Date.now() - t0, usage: r.usage, timing: r.timing });
        this.store.append('tasks', { event: 'done', model: id, type: e.cfg.type, task, jobId, ms: Date.now() - t0, usage: r.usage, timing: r.timing, continued: !!base });
        attempts.push({ id, ok: true, timing: r.timing });
        return { text, usage: r.usage, truncated: r.truncated, model: info, attempts, timing: r.timing };
      } catch (err) {
        if (err.kind === 'aborted') throw err;
        const got = err.partial ? (base ? joinContinuation(base, err.partial) : err.partial) : base;
        attempts.push({ id, ok: false, kind: err.kind, message: String(err.message).slice(0, 200) });
        this.store.append('tasks', { event: 'failed', model: id, type: e.cfg.type, task, jobId, kind: err.kind, message: String(err.message).slice(0, 300), keptChars: got.length });
        if (err.kind === 'bad_request' && !got) {
          // Our request itself was rejected (e.g. prompt too long for this model):
          // not the model's fault, but another model may accept it, so try the next one without penalising this one.
          prev = { id, label: info.label, kind: err.kind, message: err.message };
          continue;
        }
        // Temporary trouble: retry the same model (max_retries, backoff_base_s ^ attempt seconds) before switching.
        const maxR = e.cfg.maxRetries || 0;
        if (RETRY_KINDS.has(err.kind) && (retries[id] || 0) < maxR && !(signal && signal.aborted)) {
          retries[id] = (retries[id] || 0) + 1;
          const wait = Math.round(1000 * Math.pow(e.cfg.backoffBaseS || 1.5, retries[id]));
          this.store.append('tasks', { event: 'retry', model: id, task, jobId, kind: err.kind, attempt: retries[id], waitMs: wait });
          partial = got; tried.delete(id); prev = null;
          await sleep(wait, signal);
          continue;
        }
        if (SWITCH_KINDS.has(err.kind) || err.kind === 'bad_request') this.manager.markFailure(id, err);
        partial = got;
        if (partial && onCheckpoint) onCheckpoint(partial);
        prev = { id, label: info.label, kind: err.kind, message: err.message };
      }
    }
  }
}

module.exports = { ModelRouter, continuationMessages, joinContinuation };
