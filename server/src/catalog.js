// Internal model library. Sizes and licenses were checked against the official
// pages (Qwen blog/model cards, the Ollama library) on 2026-11-30; see sources
// in deploy/LOCAL-MODELS.md. sizeGB = download size of that quantization.
// overheadGB = extra memory for the context window (KV cache) and runtime at the
// default context below. Nothing here is downloaded until an admin asks for it
// AND the hardware check says it fits.
'use strict';

const QWEN25_LICENSE = { name: 'Apache-2.0', commercial: true, url: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct/blob/main/LICENSE', note: 'Qwen2.5-Coder 0.5B/1.5B/7B/14B/32B are Apache-2.0 (3B is not; it is excluded).' };
const QWEN3_LICENSE = { name: 'Apache-2.0', commercial: true, url: 'https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8/blob/main/LICENSE' };
const NEXT_LICENSE = { name: 'Apache-2.0', commercial: true, url: 'https://huggingface.co/Qwen/Qwen3-Coder-Next-FP8' };
const QWEN25_GENERAL_LICENSE = { name: 'Apache-2.0', commercial: true, url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct/blob/main/LICENSE', note: 'Qwen2.5 0.5B/1.5B/7B/14B/32B are Apache-2.0; 3B and 72B use the Qwen license and are excluded.' };

/**
 * Task roles the AI Core assigns to models:
 *   requirements = understand the request, split it into tasks; ui = design tokens and layout;
 *   db = data model; code = build the app; fix = test failures and repairs; docs = help and documentation.
 */
const ROLES = ['requirements', 'ui', 'db', 'code', 'fix', 'docs'];
const CODER_ROLES = ['code', 'fix', 'ui', 'db', 'requirements'];
const GENERAL_ROLES = ['requirements', 'docs', 'ui', 'db'];

/**
 * tier: 1 = small (simple tasks) ... 4 = largest (hardest tasks).
 * runtimes: how each runtime fetches this exact variant.
 * gpuOnly: true for checkpoints only vLLM/SGLang on NVIDIA GPUs can serve.
 */
const MODELS = [
  {
    family: 'qwen2.5-coder-1.5b', name: 'Qwen2.5-Coder 1.5B', params: '1.5B', active: '1.5B', tier: 0, light: true, context: 16384, license: QWEN25_LICENSE, roles: CODER_ROLES,
    strengths: 'Very small (about 1 GB). Runs on CPU-only machines with 4-8 GB of RAM. Fine for fixes and simple pages; weak on large apps.',
    variants: [
      { id: 'qwen2.5-coder-1.5b-q4', quant: 'Q4_K_M', sizeGB: 1.0, overheadGB: 1.0, runtimes: { ollama: { tag: 'qwen2.5-coder:1.5b' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen2.5-1.5b', name: 'Qwen2.5 1.5B Instruct', params: '1.5B', active: '1.5B', tier: 0, light: true, context: 16384, license: QWEN25_GENERAL_LICENSE, roles: GENERAL_ROLES,
    strengths: 'Small general model (multilingual, Arabic included): request analysis, task splitting and documentation.',
    variants: [
      { id: 'qwen2.5-1.5b-q4', quant: 'Q4_K_M', sizeGB: 1.0, overheadGB: 1.0, runtimes: { ollama: { tag: 'qwen2.5:1.5b' }, llamacpp: { hf: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen2.5-7b', name: 'Qwen2.5 7B Instruct', params: '7.6B', active: '7.6B', tier: 1, context: 16384, license: QWEN25_GENERAL_LICENSE, roles: GENERAL_ROLES,
    strengths: 'General model with good Arabic: requirements analysis, planning, data models and documentation.',
    variants: [
      { id: 'qwen2.5-7b-q4', quant: 'Q4_K_M', sizeGB: 4.7, overheadGB: 1.5, runtimes: { ollama: { tag: 'qwen2.5:7b' }, llamacpp: { hf: 'Qwen/Qwen2.5-7B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen2.5-coder-7b', name: 'Qwen2.5-Coder 7B', params: '7.6B', active: '7.6B', tier: 1, context: 16384, license: QWEN25_LICENSE, roles: CODER_ROLES,
    strengths: 'Small and fast; good for fixes, small edits and simple pages.',
    variants: [
      { id: 'qwen2.5-coder-7b-q4', quant: 'Q4_K_M', sizeGB: 4.7, overheadGB: 1.5, runtimes: { ollama: { tag: 'qwen2.5-coder:7b' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
      { id: 'qwen2.5-coder-7b-q5', quant: 'Q5_K_M', sizeGB: 5.4, overheadGB: 1.5, runtimes: { ollama: { tag: 'qwen2.5-coder:7b-instruct-q5_K_M' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q5_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen2.5-coder-14b', name: 'Qwen2.5-Coder 14B', params: '14.7B', active: '14.7B', tier: 2, context: 16384, license: QWEN25_LICENSE, roles: CODER_ROLES,
    strengths: 'Noticeably better code than 7B; still fits a 16 GB GPU or a 32 GB machine.',
    variants: [
      { id: 'qwen2.5-coder-14b-q4', quant: 'Q4_K_M', sizeGB: 9.0, overheadGB: 2, runtimes: { ollama: { tag: 'qwen2.5-coder:14b' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-14B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
      { id: 'qwen2.5-coder-14b-q5', quant: 'Q5_K_M', sizeGB: 11, overheadGB: 2, runtimes: { ollama: { tag: 'qwen2.5-coder:14b-instruct-q5_K_M' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-14B-Instruct-GGUF:Q5_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen3-coder-30b-a3b', name: 'Qwen3-Coder 30B-A3B-Instruct', params: '30.5B', active: '3.3B (MoE)', tier: 3, context: 32768, license: QWEN3_LICENSE, roles: CODER_ROLES,
    strengths: 'Mixture-of-experts: 30B quality with ~3B active per token, so it runs well even partly on CPU.',
    variants: [
      { id: 'qwen3-coder-30b-q4', quant: 'Q4_K_M', sizeGB: 19, overheadGB: 3, runtimes: { ollama: { tag: 'qwen3-coder:30b' }, llamacpp: { hf: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M', source: 'community GGUF (Unsloth)' } } },
      { id: 'qwen3-coder-30b-fp8', quant: 'FP8', sizeGB: 31, overheadGB: 8, gpuOnly: true, runtimes: { vllm: { hf: 'Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8' }, sglang: { hf: 'Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8' } } },
    ],
  },
  {
    family: 'qwen2.5-coder-32b', name: 'Qwen2.5-Coder 32B', params: '32.5B', active: '32.5B', tier: 3, context: 16384, license: QWEN25_LICENSE, roles: CODER_ROLES,
    strengths: 'Strongest of the 2.5 family; dense, so it needs a GPU to be fast.',
    variants: [
      { id: 'qwen2.5-coder-32b-q4', quant: 'Q4_K_M', sizeGB: 20, overheadGB: 3, runtimes: { ollama: { tag: 'qwen2.5-coder:32b' }, llamacpp: { hf: 'Qwen/Qwen2.5-Coder-32B-Instruct-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
    ],
  },
  {
    family: 'qwen3-coder-next', name: 'Qwen3-Coder-Next 80B', params: '80B', active: '3B (MoE)', tier: 4, context: 32768, license: NEXT_LICENSE, roles: CODER_ROLES,
    strengths: 'The strongest open coder in this list; for complex apps.',
    variants: [
      { id: 'qwen3-coder-next-q4', quant: 'Q4_K_M', sizeGB: 52, overheadGB: 6, runtimes: { ollama: { tag: 'qwen3-coder-next:q4_K_M' }, llamacpp: { hf: 'Qwen/Qwen3-Coder-Next-GGUF:Q4_K_M', source: 'official Qwen GGUF' } } },
      { id: 'qwen3-coder-next-fp8', quant: 'FP8', sizeGB: 80, overheadGB: 14, gpuOnly: true, runtimes: { vllm: { hf: 'Qwen/Qwen3-Coder-Next-FP8' }, sglang: { hf: 'Qwen/Qwen3-Coder-Next-FP8' } } },
    ],
  },
];

function allVariants() {
  return MODELS.flatMap((m) => m.variants.map((v) => ({ ...v, family: m.family, name: m.name, params: m.params, active: m.active, tier: m.tier, context: m.context, license: m.license, strengths: m.strengths, roles: m.roles || CODER_ROLES, light: !!m.light, needGB: +(v.sizeGB + v.overheadGB).toFixed(1) })));
}
function variant(id) { return allVariants().find((v) => v.id === id) || null; }

module.exports = { MODELS, allVariants, variant, ROLES };
