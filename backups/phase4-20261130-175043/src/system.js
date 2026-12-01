// Real system readings only. When something cannot be measured (no NVIDIA GPU,
// no vLLM metrics endpoint), it is reported as unavailable, never invented.
'use strict';
const os = require('node:os');
const { execFile } = require('node:child_process');

function gpu() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'],
      { timeout: 5000 }, (err, out) => {
        if (err) return resolve({ available: false, reason: err.code === 'ENOENT' ? 'nvidia-smi not found on this server (no NVIDIA GPU or driver)' : String(err.message).slice(0, 200) });
        const gpus = out.trim().split('\n').filter(Boolean).map((l) => {
          const [index, name, used, total, util, temp] = l.split(',').map((x) => x.trim());
          return { index: +index, name, memUsedMB: +used, memTotalMB: +total, utilPct: +util, tempC: +temp };
        });
        resolve({ available: true, gpus });
      });
  });
}

async function vllmMetrics(baseUrl) {
  // vLLM serves Prometheus metrics at the server root (/metrics), not under /v1.
  const root = String(baseUrl || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  try {
    const ctl = AbortSignal.timeout(4000);
    const res = await fetch(`${root}/metrics`, { signal: ctl });
    if (!res.ok) return { available: false, reason: `HTTP ${res.status}` };
    const txt = await res.text();
    const pick = (re) => { let sum = null; for (const m of txt.matchAll(re)) sum = (sum || 0) + parseFloat(m[1]); return sum; };
    return {
      available: true,
      running: pick(/^vllm:num_requests_running(?:\{[^}]*\})? ([\d.eE+-]+)$/gm),
      waiting: pick(/^vllm:num_requests_waiting(?:\{[^}]*\})? ([\d.eE+-]+)$/gm),
      kvCacheUsage: pick(/^vllm:(?:gpu_cache_usage_perc|kv_cache_usage_perc)(?:\{[^}]*\})? ([\d.eE+-]+)$/gm),
      generationTokensTotal: pick(/^vllm:generation_tokens_total(?:\{[^}]*\})? ([\d.eE+-]+)$/gm),
      promptTokensTotal: pick(/^vllm:prompt_tokens_total(?:\{[^}]*\})? ([\d.eE+-]+)$/gm),
    };
  } catch (e) {
    return { available: false, reason: String(e.message).slice(0, 200) };
  }
}

/** Readings from the GPU agent running on the GPU server (real nvidia-smi there). */
async function gpuAgent(url, tokenValue) {
  if (!url) return null;
  try {
    const res = await fetch(`${String(url).replace(/\/+$/, '')}/gpu`, { headers: tokenValue ? { authorization: `Bearer ${tokenValue}` } : {}, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { available: false, reason: `GPU agent HTTP ${res.status}` };
    return { available: true, ...(await res.json()) };
  } catch (e) { return { available: false, reason: `GPU agent unreachable: ${String(e.cause ? e.cause.code || e.cause.message : e.message).slice(0, 150)}` }; }
}

async function snapshot(internalModels = []) {
  const cpus = os.cpus();
  const [g, ...vm] = await Promise.all([gpu(), ...internalModels.map(async (m) => ({ ...(await vllmMetrics(m.baseUrl)), gpuServer: await gpuAgent(m.gpuAgentUrl, m.gpuAgentToken) }))]);
  return {
    host: os.hostname(),
    cpu: { cores: cpus.length, model: cpus[0] ? cpus[0].model : null, load1: os.loadavg()[0], load5: os.loadavg()[1] },
    ram: { totalMB: Math.round(os.totalmem() / 1048576), freeMB: Math.round(os.freemem() / 1048576) },
    process: { rssMB: Math.round(process.memoryUsage().rss / 1048576), uptimeS: Math.round(process.uptime()) },
    gpu: g,
    inference: internalModels.map((m, i) => ({ id: m.id, ...vm[i] })),
  };
}

module.exports = { snapshot, gpu, vllmMetrics, gpuAgent };
