#!/usr/bin/env bash
# Bannaa GPU server preflight: run this ON the GPU server before installing anything.
# It only READS the machine (no installs, no downloads) and recommends a model profile.
#   bash deploy/preflight.sh            (writes preflight-report.txt next to where you run it)
set -u
REPORT="preflight-report.txt"
exec > >(tee "$REPORT") 2>&1
ok=0; warn=0; bad=0
pass(){ echo "  [OK]   $*"; ok=$((ok+1)); }
note(){ echo "  [WARN] $*"; warn=$((warn+1)); }
fail(){ echo "  [FAIL] $*"; bad=$((bad+1)); }

echo "== Bannaa GPU preflight $(date -u +%Y-%m-%dT%H:%M:%SZ) on $(hostname)"
echo; echo "== System"
. /etc/os-release 2>/dev/null && echo "  OS: ${PRETTY_NAME:-unknown}"
echo "  CPU cores: $(nproc)"
RAM_GB=$(awk '/MemTotal/{printf "%d", $2/1048576}' /proc/meminfo)
echo "  RAM: ${RAM_GB} GB"
[ "$RAM_GB" -ge 64 ] && pass "RAM >= 64 GB" || note "RAM below 64 GB (128 GB recommended for loading 80B weights)"
HF_DIR="${HF_HOME:-$HOME/.cache/huggingface}"; mkdir -p "$HF_DIR" 2>/dev/null
FREE_GB=$(df -Pk "$HF_DIR" 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}')
echo "  Free disk at $HF_DIR: ${FREE_GB:-?} GB"
[ "${FREE_GB:-0}" -ge 200 ] && pass "disk >= 200 GB free" || { [ "${FREE_GB:-0}" -ge 100 ] && note "only ${FREE_GB} GB free: enough for one FP8 model, little headroom" || fail "less than 100 GB free: not enough for model weights"; }

echo; echo "== GPU"
VRAM_TOTAL=0; VRAM_MAX=0; NGPU=0; CC=""
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,name,memory.total,driver_version,compute_cap --format=csv,noheader 2>/dev/null | while IFS=, read -r i n m d c; do echo "  GPU$i:$n |$m |driver$d |compute$c"; done
  while IFS=, read -r m c; do m=${m// /}; NGPU=$((NGPU+1)); VRAM_TOTAL=$((VRAM_TOTAL+m/1024)); [ $((m/1024)) -gt $VRAM_MAX ] && VRAM_MAX=$((m/1024)); CC=${c// /}; done < <(nvidia-smi --query-gpu=memory.total,compute_cap --format=csv,noheader,nounits 2>/dev/null)
  [ "$NGPU" -gt 0 ] && pass "$NGPU NVIDIA GPU(s), ${VRAM_TOTAL} GB total, largest ${VRAM_MAX} GB" || fail "nvidia-smi present but lists no GPU"
  case "$CC" in 8.0|8.6) note "compute capability $CC (Ampere): no native FP8; vLLM may fall back to slower kernels. Test speed before production.";; 8.9|9.*|10.*|12.*) pass "compute capability $CC supports FP8";; esac
else
  fail "nvidia-smi not found: no NVIDIA GPU or driver on this machine"
fi

echo; echo "== Containers"
if command -v docker >/dev/null 2>&1; then
  pass "docker: $(docker --version 2>/dev/null)"
  docker compose version >/dev/null 2>&1 && pass "docker compose available" || fail "docker compose plugin missing"
  if docker info 2>/dev/null | grep -qi nvidia; then pass "NVIDIA container runtime registered"; else note "NVIDIA runtime not visible in 'docker info' (install nvidia-container-toolkit, then: sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker)"; fi
else
  fail "docker not installed"
fi

echo; echo "== Network"
for u in https://huggingface.co https://registry-1.docker.io/v2/; do
  code=$(curl -s -o /dev/null -m 10 -w "%{http_code}" "$u" 2>/dev/null); code=${code:0:3}
  if [[ "$code" =~ ^[1-5][0-9][0-9]$ ]]; then pass "$u reachable (HTTP $code)"; else fail "$u not reachable: cannot download weights/images"; fi
done
for p in 8000 8080 9400; do (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -q ":$p " && note "port $p already in use" ; done

echo; echo "== Recommendation"
# Weights: Qwen3-Coder-Next-FP8 ~77 GiB (needs >= ~95 GB on one GPU, or 2 GPUs with tensor parallel);
#          Qwen3-Coder-30B-A3B-Instruct-FP8 ~31 GiB (fits one 40-80 GB GPU with room for context).
if [ "$NGPU" -eq 0 ]; then
  echo "  No usable GPU. The internal model cannot run here."
elif [ "$NGPU" -ge 2 ] && [ "$VRAM_TOTAL" -ge 150 ]; then
  echo "  PROFILE A2: Qwen/Qwen3-Coder-Next-FP8 across $NGPU GPUs"
  echo "    MODEL=Qwen/Qwen3-Coder-Next-FP8"; echo "    SERVED_MODEL_NAME=Qwen/Qwen3-Coder-Next-FP8"; echo "    TENSOR_PARALLEL_SIZE=$NGPU"; echo "    MAX_MODEL_LEN=65536"; echo "    GPU_MEMORY_UTILIZATION=0.90"
elif [ "$VRAM_MAX" -ge 94 ]; then
  echo "  PROFILE A1: Qwen/Qwen3-Coder-Next-FP8 on one GPU (${VRAM_MAX} GB). Tight: ~77 GiB of weights leaves limited room for context."
  echo "    MODEL=Qwen/Qwen3-Coder-Next-FP8"; echo "    SERVED_MODEL_NAME=Qwen/Qwen3-Coder-Next-FP8"; echo "    TENSOR_PARALLEL_SIZE=1"; echo "    MAX_MODEL_LEN=32768"; echo "    GPU_MEMORY_UTILIZATION=0.95"
  [ "$VRAM_MAX" -lt 120 ] && echo "    If vLLM reports out-of-memory, switch to PROFILE B: MODEL=Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8, MAX_MODEL_LEN=65536."
elif [ "$VRAM_MAX" -ge 40 ]; then
  echo "  PROFILE B: Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8 on one GPU (${VRAM_MAX} GB)"
  echo "    MODEL=Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8"; echo "    SERVED_MODEL_NAME=Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8"; echo "    TENSOR_PARALLEL_SIZE=1"; echo "    MAX_MODEL_LEN=$([ "$VRAM_MAX" -ge 60 ] && echo 65536 || echo 32768)"; echo "    GPU_MEMORY_UTILIZATION=0.90"
else
  echo "  GPU has ${VRAM_MAX} GB: below the 40 GB this project supports with official FP8 weights."
fi
echo; echo "== Summary: $ok ok, $warn warnings, $bad failures. Report saved to $REPORT"
[ "$bad" -eq 0 ]
