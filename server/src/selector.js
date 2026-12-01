// Hardware-Aware Model Selector: decides, from a real hardware scan, which
// catalog variants can run here, how (GPU / GPU+CPU / CPU), what blocks the rest,
// and which one to start with (cheapest that fits) and which to upgrade to.
// It never downloads anything.
'use strict';
const { allVariants } = require('./catalog');

const OS_HEADROOM_GB = 2; // keep this much RAM for the OS and the Bannaa server itself

function hardwareFit(v, hw) {
  const need = v.needGB;
  const g = hw.gpu, ramCap = Math.max(0, hw.ram.totalGB - OS_HEADROOM_GB);
  const moe = /MoE/.test(v.active);
  if (v.gpuOnly) {
    if (g.kind !== 'nvidia') return { fits: false, mode: null, reason: `needs NVIDIA GPU(s) with ${need} GB for vLLM/SGLang; this machine has ${g.kind === 'apple' ? 'Apple Silicon (not supported by vLLM)' : 'no NVIDIA GPU'}` };
    if (g.totalVramGB < need) return { fits: false, mode: null, reason: `needs ${need} GB of GPU memory; GPUs here have ${g.totalVramGB} GB in total` };
    return { fits: true, mode: 'gpu', tensorParallel: need > g.maxVramGB ? g.gpus.length : 1, speed: 'fast' };
  }
  if ((g.kind === 'nvidia' || g.kind === 'apple') && g.totalVramGB >= need) return { fits: true, mode: g.kind === 'apple' ? 'apple' : 'gpu', speed: 'fast' };
  if (g.kind === 'nvidia' && g.totalVramGB > 0 && g.totalVramGB + ramCap >= need) return { fits: true, mode: 'hybrid', speed: moe ? 'usable' : 'slower', note: `${g.totalVramGB} GB on GPU, the rest in RAM` };
  if (g.kind !== 'apple' && ramCap >= need) {
    const speed = moe || parseFloat(v.params) < 3 ? 'usable' : parseFloat(v.params) < 10 ? 'slow' : 'very slow';
    return { fits: true, mode: 'cpu', speed, note: hw.cpu.flags.includes('avx2') ? `CPU only (${hw.cpu.cores} cores${hw.cpu.flags.includes('avx512f') ? ', AVX-512' : ', AVX2'})` : 'CPU only, and no AVX2: expect very low speed' };
  }
  const have = g.kind === 'none' ? `${ramCap} GB of RAM usable (no GPU)` : `${g.totalVramGB} GB GPU + ${ramCap} GB RAM usable`;
  return { fits: false, mode: null, reason: `needs about ${need} GB of memory; ${have}` };
}

function pickRuntime(v, hw) {
  const r = hw.runtimes;
  const order = v.gpuOnly ? ['vllm', 'sglang'] : ['ollama', 'llamacpp'];
  for (const k of order) if (v.runtimes[k] && r[k] && r[k].available) return k;
  return null;
}

/**
 * installed: Map variantId -> {runtime} of variants already present.
 * remoteGpuEndpoints: ids of variants already served by a configured vLLM/SGLang server.
 */
function evaluate(hw, { installed = new Map(), remoteGpuEndpoints = new Set() } = {}) {
  const rows = allVariants().map((v) => {
    const hwFit = hardwareFit(v, hw);
    const remote = remoteGpuEndpoints.has(v.id);
    const runtime = installed.get(v.id)?.runtime || pickRuntime(v, hw);
    const isInstalled = installed.has(v.id) || remote;
    const blockers = [];
    if (!hwFit.fits && !remote) blockers.push(hwFit.reason);
    if (hwFit.fits && !runtime && !remote) blockers.push(v.gpuOnly ? 'no vLLM/SGLang here: run it on a GPU server and register its address' : 'no Ollama or llama.cpp installed here');
    if (hwFit.fits && runtime && !isInstalled) {
      const net = runtime === 'ollama' ? hw.network.ollamaRegistry : hw.network.huggingface;
      if (!net.ok) blockers.push(`cannot download: ${runtime === 'ollama' ? 'registry.ollama.ai' : 'huggingface.co'} unreachable (${net.reason})`);
      if (hw.disk.freeGB != null && hw.disk.freeGB < v.sizeGB * 1.1) blockers.push(`needs ${(v.sizeGB * 1.1).toFixed(1)} GB of free disk; ${hw.disk.freeGB} GB free`);
    }
    const status = remote ? 'remote' : !hwFit.fits ? 'incompatible' : blockers.length ? 'blocked' : isInstalled ? 'installed' : 'downloadable';
    return {
      id: v.id, family: v.family, name: v.name, quant: v.quant, tier: v.tier, params: v.params, active: v.active,
      sizeGB: v.sizeGB, needGB: v.needGB, license: v.license, strengths: v.strengths, gpuOnly: !!v.gpuOnly, roles: v.roles, light: v.light,
      runtimes: Object.keys(v.runtimes), runtime: remote ? 'remote' : runtime, source: runtime && v.runtimes[runtime] ? v.runtimes[runtime] : null,
      fit: hwFit, status, blockers, installed: isInstalled,
    };
  });
  const byCost = (a, b) => a.tier - b.tier || a.sizeGB - b.sizeGB;
  const hwOk = rows.filter((r) => r.fit.fits || r.status === 'remote').sort(byCost);
  const usable = hwOk.filter((r) => ['installed', 'downloadable', 'remote'].includes(r.status));
  // Light (1.5B) models are a last resort: recommend them only when nothing bigger can run.
  const notLight = (list) => { const l = list.some((r) => !r.light) ? list.filter((r) => !r.light) : list; return l.some((r) => r.roles && r.roles[0] === 'code') ? l.filter((r) => r.roles && r.roles[0] === 'code') : l; }; // builds need a coder
  const fastFirst = (list) => list.slice().sort((a, b) => ((b.fit.mode === 'gpu' || b.fit.mode === 'apple') - (a.fit.mode === 'gpu' || a.fit.mode === 'apple')) || byCost(a, b));
  return {
    rows,
    recommendation: {
      startWith: notLight(usable)[0] || null,                                  // cheapest that can actually be set up now
      startWithIfUnblocked: notLight(hwOk)[0] || null,                         // cheapest the hardware allows, even if a runtime/network is missing
      upgrade: usable.length ? usable.slice().sort((a, b) => b.tier - a.tier || b.sizeGB - a.sizeGB)[0] : null,
      fastest: fastFirst(usable)[0] || null,
      summary: !hwOk.length ? 'No model in the library fits this machine.' : !usable.length ? 'Some models fit this hardware, but something blocks installing them (see blockers).' : `Start with ${notLight(usable)[0].name} ${notLight(usable)[0].quant}.`,
    },
  };
}

module.exports = { evaluate, hardwareFit, OS_HEADROOM_GB };
