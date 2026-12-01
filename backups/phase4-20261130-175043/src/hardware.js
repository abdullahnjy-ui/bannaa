// Real hardware & runtime inventory of the machine the Bannaa server runs on.
// Every value is read from the system; anything that cannot be read is reported
// as unknown with the reason, never guessed.
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { gpu } = require('./system');

const run = (cmd, args, timeout = 5000) => new Promise((resolve) => execFile(cmd, args, { timeout }, (err, out, errOut) => resolve(err ? null : String(out || errOut || '').trim())));

function osInfo() {
  let distro = null;
  try { const t = fs.readFileSync('/etc/os-release', 'utf8'); distro = (t.match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || null; } catch { /* not Linux */ }
  return { platform: os.platform(), arch: os.arch(), release: os.release(), distro };
}

function cpuInfo() {
  const cpus = os.cpus();
  let flags = [];
  try { const t = fs.readFileSync('/proc/cpuinfo', 'utf8'); const f = (t.match(/^flags\s*:\s*(.+)$/m) || [])[1] || ''; flags = ['avx2', 'avx512f', 'fma', 'f16c'].filter((x) => f.split(' ').includes(x)); } catch { /* not Linux */ }
  return { cores: cpus.length, model: cpus[0] ? cpus[0].model.trim() : null, flags };
}

function ramInfo() {
  const totalGB = os.totalmem() / 1073741824;
  let availableGB = os.freemem() / 1073741824;
  try { const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB/m); if (m) availableGB = +m[1] / 1048576; } catch { /* not Linux */ }
  return { totalGB: +totalGB.toFixed(1), availableGB: +availableGB.toFixed(1) };
}

function diskInfo(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const s = fs.statfsSync(dir);
    return { path: dir, freeGB: +((s.bavail * s.bsize) / 1e9).toFixed(1), totalGB: +((s.blocks * s.bsize) / 1e9).toFixed(1) };
  } catch (e) { return { path: dir, freeGB: null, error: e.message }; }
}

async function gpuInfo() {
  const n = await gpu();
  if (n.available) {
    const gpus = n.gpus.map((g) => ({ ...g, memTotalGB: +(g.memTotalMB / 1024).toFixed(1) }));
    return { kind: 'nvidia', gpus, totalVramGB: +gpus.reduce((a, g) => a + g.memTotalGB, 0).toFixed(1), maxVramGB: Math.max(...gpus.map((g) => g.memTotalGB)) };
  }
  if (os.platform() === 'darwin' && os.arch() === 'arm64') {
    // Apple Silicon: GPU shares system memory; macOS lets the GPU use roughly 70-75% of it by default.
    const unified = os.totalmem() / 1073741824;
    return { kind: 'apple', gpus: [{ name: 'Apple Silicon (unified memory)' }], totalVramGB: +(unified * 0.7).toFixed(1), maxVramGB: +(unified * 0.7).toFixed(1), note: 'usable GPU memory estimated as 70% of unified memory' };
  }
  return { kind: 'none', gpus: [], totalVramGB: 0, maxVramGB: 0, reason: n.reason };
}

async function reachable(url) {
  try { const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) }); return { ok: true, status: r.status }; }
  catch (e) { return { ok: false, reason: String(e.cause ? e.cause.code || e.cause.message : e.message).slice(0, 120) }; }
}

async function runtimesInfo({ ollamaUrl, llamaServerBin }) {
  const [ollama, llama, vllm, sglang, docker] = await Promise.all([
    fetch(`${ollamaUrl}/api/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).then((j) => ({ available: true, url: ollamaUrl, version: j.version })).catch((e) => ({ available: false, url: ollamaUrl, reason: `no Ollama at ${ollamaUrl}` })),
    run(llamaServerBin, ['--version']).then((v) => (v != null ? { available: true, bin: llamaServerBin, version: v.split('\n').find((l) => /version/i.test(l)) || v.split('\n')[0] } : { available: false, bin: llamaServerBin, reason: `${llamaServerBin} not found` })),
    run('python3', ['-c', 'import vllm,sys;sys.stdout.write(vllm.__version__)'], 15000).then((v) => (v ? { available: true, version: v } : { available: false, reason: 'python package vllm not installed here (it can run on a separate GPU server)' })),
    run('python3', ['-c', 'import sglang,sys;sys.stdout.write(sglang.__version__)'], 15000).then((v) => (v ? { available: true, version: v } : { available: false, reason: 'python package sglang not installed here' })),
    run('docker', ['info', '--format', '{{.ServerVersion}}']).then((v) => (v ? { available: true, version: v } : { available: false, reason: 'docker daemon not reachable' })),
  ]);
  return { ollama, llamacpp: llama, vllm, sglang, docker };
}

let cache = null;
/** Full inventory. Cached for 60 s unless force is set. */
async function scan({ modelsDir, ollamaUrl = 'http://127.0.0.1:11434', llamaServerBin = 'llama-server', force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < 60000 && cache.key === modelsDir + ollamaUrl + llamaServerBin) return cache.value;
  const [g, rt, hf, ol] = await Promise.all([
    gpuInfo(), runtimesInfo({ ollamaUrl, llamaServerBin }),
    reachable('https://huggingface.co'), reachable('https://registry.ollama.ai'),
  ]);
  const value = { at: new Date().toISOString(), host: os.hostname(), os: osInfo(), cpu: cpuInfo(), ram: ramInfo(), gpu: g, disk: diskInfo(modelsDir), runtimes: rt, network: { huggingface: hf, ollamaRegistry: ol } };
  cache = { at: Date.now(), key: modelsDir + ollamaUrl + llamaServerBin, value };
  return value;
}

module.exports = { scan, osInfo, cpuInfo, ramInfo, diskInfo, gpuInfo };
