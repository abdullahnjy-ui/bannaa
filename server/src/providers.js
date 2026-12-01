// Model providers: real HTTP clients for the Anthropic Messages API and any
// OpenAI-compatible server (vLLM, Ollama, etc.). Both stream text and raise
// ProviderError with a classified `kind` so the router can decide what to do.
'use strict';

class ProviderError extends Error {
  /**
   * kind: 'billing'  - credit/quota exhausted (switch, long cooldown)
   *       'auth'     - bad/missing key (switch, needs admin)
   *       'rate'     - rate limited / overloaded (switch, short cooldown)
   *       'server'   - 5xx (switch, short cooldown)
   *       'network'  - connection failed / timeout (switch, short cooldown)
   *       'bad_request' - our request was rejected (do not blame the provider)
   *       'aborted'  - the caller cancelled
   */
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;
    this.status = status || 0;
  }
}

const BILLING_RE = /credit balance|billing|insufficient[_ ]quota|quota exceeded|payment required|out of credits|exceeded your current quota/i;

function classify(status, bodyText) {
  if (status === 402 || BILLING_RE.test(bodyText || '')) return 'billing';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429 || status === 529) return 'rate';
  if (status >= 500) return 'server';
  if (status === 408) return 'network';
  // A retired or unknown model (Anthropic: 404 not_found_error). Treated as a reason to switch, with a long cooldown.
  if (status === 404) return 'not_found';
  return 'bad_request';
}

async function readSSE(res, onData, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    if (signal && signal.aborted) throw new ProviderError('aborted', 'aborted');
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) {
        const d = line.slice(5).trim();
        if (d) onData(d);
      }
    }
  }
}

/** Real generation speed for one call: time to first token and output tokens per second. */
function timing(t0, tFirst, tEnd, usage, text) {
  const genMs = tFirst ? tEnd - tFirst : 0;
  const estimated = !(usage && usage.output);
  const out = estimated ? Math.round((text || '').length / 4) : usage.output;
  return { ttftMs: tFirst ? tFirst - t0 : null, totalMs: tEnd - t0, genMs, outputTokens: out, tokensPerSec: genMs > 200 ? +(out / (genMs / 1000)).toFixed(1) : null, estimated };
}

function timeoutSignal(parent, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(new Error('timeout')), ms);
  const onAbort = () => ctl.abort(parent.reason);
  if (parent) {
    if (parent.aborted) ctl.abort(parent.reason);
    else parent.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: ctl.signal, clear: () => { clearTimeout(t); if (parent) parent.removeEventListener('abort', onAbort); } };
}

async function doFetch(url, init, parentSignal, timeoutMs) {
  const ts = timeoutSignal(parentSignal, timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ts.signal });
    return { res, clear: ts.clear };
  } catch (e) {
    ts.clear();
    if (parentSignal && parentSignal.aborted) throw new ProviderError('aborted', 'aborted');
    throw new ProviderError('network', `Cannot reach ${url}: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
  }
}

/** Idle watchdog: aborts when no data arrives for `ms` (timeout_s in models_config.yaml). */
function idleGuard(parentSignal, ms) {
  const ctl = new AbortController();
  let timer = null, fired = false;
  const arm = () => { if (!ms) return; clearTimeout(timer); timer = setTimeout(() => { fired = true; ctl.abort(); }, ms); };
  const onParent = () => ctl.abort();
  if (parentSignal) { if (parentSignal.aborted) ctl.abort(); else parentSignal.addEventListener('abort', onParent, { once: true }); }
  arm();
  return { signal: ctl.signal, poke: arm, fired: () => fired, clear: () => { clearTimeout(timer); if (parentSignal) parentSignal.removeEventListener('abort', onParent); } };
}
const idleError = (ms) => new ProviderError('network', `No data from the model for ${Math.round(ms / 1000)} s`);

/** One provider per model entry in config. */
function createProvider(m, env = process.env) {
  // apiKey (in memory only, e.g. a per-process llama-server key) or the name of an environment variable.
  const key = m.apiKey || (m.apiKeyEnv ? env[m.apiKeyEnv] : undefined);
  const base = (m.baseUrl || '').replace(/\/+$/, '');
  const timeoutMs = m.timeoutMs || 600000;

  if (m.kind === 'anthropic') {
    const root = base || 'https://api.anthropic.com';
    const headers = () => ({ 'content-type': 'application/json', 'x-api-key': key || '', 'anthropic-version': '2023-06-01' });
    return {
      hasKey: !!key,
      async health(signal) {
        if (!key) throw new ProviderError('auth', `Environment variable ${m.apiKeyEnv} is not set`);
        // Listing models is free: it checks reachability and the key, but cannot see the credit balance.
        const { res, clear } = await doFetch(`${root}/v1/models?limit=1`, { headers: headers() }, signal, 15000);
        clear();
        if (!res.ok) throw new ProviderError(classify(res.status, await res.text()), `HTTP ${res.status}`, res.status);
        return { ok: true };
      },
      async stream(messages, opts = {}) {
        const { onText: onText0, signal: signal0, maxTokens } = opts;
        if (!key) throw new ProviderError('auth', `Environment variable ${m.apiKeyEnv} is not set`);
        const temperature = opts.temperature != null ? opts.temperature : m.temperature;
        const idle = idleGuard(signal0, opts.idleMs || m.idleMs || 0);
        const signal = idle.signal;
        const onText = (t) => { idle.poke(); onText0 && onText0(t); };
        const send = (withTemp) => doFetch(`${root}/v1/messages`, { method: 'POST', headers: headers(), body: JSON.stringify({ model: m.model, max_tokens: maxTokens || m.maxTokens || 32000, messages, stream: true, ...(withTemp && temperature != null ? { temperature } : {}) }) }, signal, timeoutMs);
        const t0 = Date.now(); let tFirst = 0;
        let res, clear;
        try {
          ({ res, clear } = await send(true));
          // Newer models/API versions may refuse sampling parameters: try once more without temperature.
          if (res.status === 400 && temperature != null) {
            const t = await res.clone().text();
            if (/temperature/i.test(t)) { clear(); ({ res, clear } = await send(false)); }
          }
        } catch (e) { idle.clear(); if (idle.fired()) throw idleError(opts.idleMs || m.idleMs); throw e; }
        const clear0 = clear; clear = () => { clear0(); idle.clear(); };
        let text = '';
        try {
          if (!res.ok) {
            const t = await res.text();
            throw new ProviderError(classify(res.status, t), `HTTP ${res.status}: ${t.slice(0, 300)}`, res.status);
          }
          let usage = { input: 0, output: 0 }, stop = null, finished = false;
          await readSSE(res, (d) => {
            idle.poke();
            let ev; try { ev = JSON.parse(d); } catch { return; }
            if (ev.type === 'message_stop') finished = true;
            if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { if (!tFirst) tFirst = Date.now(); text += ev.delta.text; onText && onText(text); }
            else if (ev.type === 'message_start' && ev.message && ev.message.usage) usage.input = ev.message.usage.input_tokens || 0;
            else if (ev.type === 'message_delta') { if (ev.usage) usage.output = ev.usage.output_tokens || usage.output; if (ev.delta) stop = ev.delta.stop_reason; }
            else if (ev.type === 'error') {
              const msg = (ev.error && ev.error.message) || 'stream error';
              const k = ev.error && ev.error.type === 'overloaded_error' ? 'rate' : classify(500, msg);
              const err = new ProviderError(k, msg, 500); err.partial = text; throw err;
            }
          }, signal);
          // The connection closed without message_stop: the answer was cut off, not finished.
          if (!finished) throw new ProviderError('network', 'Stream ended before the message was complete');
          return { text, usage, truncated: stop === 'max_tokens', timing: timing(t0, tFirst, Date.now(), usage, text) };
        } catch (e) {
          if (idle.fired() && !(signal0 && signal0.aborted)) { const x = idleError(opts.idleMs || m.idleMs); x.partial = text; throw x; }
          if (!(e instanceof ProviderError)) e = new ProviderError(signal && signal.aborted ? 'aborted' : 'network', e.message);
          if (e.partial === undefined) e.partial = text;
          throw e;
        } finally { clear(); }
      },
    };
  }

  if (m.kind === 'openai') {
    const headers = () => ({ 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) });
    return {
      hasKey: true,
      async health(signal) {
        const { res, clear } = await doFetch(`${base}/models`, { headers: headers() }, signal, 10000);
        clear();
        if (!res.ok) throw new ProviderError(classify(res.status, await res.text()), `HTTP ${res.status}`, res.status);
        const j = await res.json().catch(() => ({}));
        const ids = (j.data || []).map((x) => x.id);
        if (m.model && ids.length && !ids.includes(m.model)) {
          throw new ProviderError('server', `Server is up but model "${m.model}" is not loaded (loaded: ${ids.join(', ')})`);
        }
        return { ok: true, loaded: ids };
      },
      async stream(messages, opts = {}) {
        const { onText, signal: signal0, maxTokens } = opts;
        const temperature = opts.temperature != null ? opts.temperature : m.temperature;
        const idle = idleGuard(signal0, opts.idleMs || m.idleMs || 0);
        const signal = idle.signal;
        const body = JSON.stringify({ model: m.model, messages, stream: true, max_tokens: maxTokens || m.maxTokens || 16000, stream_options: { include_usage: true }, ...(temperature != null ? { temperature } : {}) });
        const t0 = Date.now(); let tFirst = 0;
        let res, clear0;
        try { ({ res, clear: clear0 } = await doFetch(`${base}/chat/completions`, { method: 'POST', headers: headers(), body }, signal, timeoutMs)); }
        catch (e) { idle.clear(); if (idle.fired()) throw idleError(opts.idleMs || m.idleMs); throw e; }
        const clear = () => { clear0(); idle.clear(); };
        let text = '';
        try {
          if (!res.ok) {
            const t = await res.text();
            throw new ProviderError(classify(res.status, t), `HTTP ${res.status}: ${t.slice(0, 300)}`, res.status);
          }
          let usage = { input: 0, output: 0 }, stop = null, finished = false;
          await readSSE(res, (d) => {
            idle.poke();
            if (d === '[DONE]') { finished = true; return; }
            let ev; try { ev = JSON.parse(d); } catch { return; }
            if (ev.error) { const err = new ProviderError(classify(500, ev.error.message || ''), ev.error.message || 'stream error', 500); throw err; }
            const c = ev.choices && ev.choices[0];
            if (c && c.delta && c.delta.content) { if (!tFirst) tFirst = Date.now(); text += c.delta.content; onText && onText(text); }
            if (c && c.finish_reason) stop = c.finish_reason;
            if (ev.usage) usage = { input: ev.usage.prompt_tokens || 0, output: ev.usage.completion_tokens || 0 };
          }, signal);
          // Neither [DONE] nor a finish_reason arrived: the stream was cut off.
          if (!finished && !stop) throw new ProviderError('network', 'Stream ended before the answer was complete');
          return { text, usage, truncated: stop === 'length', timing: timing(t0, tFirst, Date.now(), usage, text) };
        } catch (e) {
          if (idle.fired() && !(signal0 && signal0.aborted)) { const x = idleError(opts.idleMs || m.idleMs); x.partial = text; throw x; }
          if (!(e instanceof ProviderError)) e = new ProviderError(signal && signal.aborted ? 'aborted' : 'network', e.message);
          if (e.partial === undefined) e.partial = text;
          throw e;
        } finally { clear(); }
      },
    };
  }

  throw new Error(`Unknown model kind "${m.kind}" for model "${m.id}"`);
}

module.exports = { createProvider, ProviderError, classify, timing };
