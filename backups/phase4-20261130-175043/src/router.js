// Model Router: picks the best usable model for a task and fails over
// automatically. If a model dies mid-stream, the text written so far is kept
// and the next model is asked to continue from exactly that point, so no
// progress is lost during a switch.
'use strict';
const { ProviderError } = require('./providers');

const SWITCH_KINDS = new Set(['billing', 'auth', 'rate', 'server', 'network']);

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
  async generate(messages, { signal, onText, onModel, onSwitch, onCheckpoint, task = 'build', jobId = null, initialPartial = '', allowedTypes = null, complexity = null } = {}) {
    const tried = new Set();
    const attempts = [];
    let partial = initialPartial || '';
    let prev = null;

    for (;;) {
      if (signal && signal.aborted) throw new ProviderError('aborted', 'aborted');
      const id = this.manager.candidates(allowedTypes, complexity).find((x) => !tried.has(x));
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
      const t0 = Date.now();
      let lastCk = 0;
      try {
        const r = await e.provider.stream(msgs, {
          signal,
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
        if (SWITCH_KINDS.has(err.kind) || err.kind === 'bad_request') this.manager.markFailure(id, err);
        partial = got;
        if (partial && onCheckpoint) onCheckpoint(partial);
        prev = { id, label: info.label, kind: err.kind, message: err.message };
      }
    }
  }
}

module.exports = { ModelRouter, continuationMessages, joinContinuation };
