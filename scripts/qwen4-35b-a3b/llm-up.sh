#!/usr/bin/env bash
# Launch Qwen4-35B-A3B UD-IQ4_XS with llama.cpp on:
#   NVIDIA Tesla V100 16 GB VRAM + 16 GB system RAM
# Target: one agent session, 512K context (524288), deferred compaction at 75% (~393K tokens).
#
# Hardware/runtime notes:
# - Hybrid MoE: 40 layers (30 Gated DeltaNet + 10 QSA), 256 routed experts
#   (top-8 + 1 shared), ~20.5B n-gram Engram/PLE table, 1 MTP layer.
#   Native context 1,048,576 tokens. Only the 10 QSA layers keep a growing
#   KV cache; the 30 DeltaNet layers hold fixed-size recurrent states.
# - Two GGUF shards in one directory: main (~20.5 GB) + Engram table (~11.5 GB).
#   --lazy-mode on -ot per_layer_token_embd=CPU keeps the table mmap'd from
#   SSD on demand instead of flooding VRAM/RSS (LLM_ENGRAM=0 disables both).
# - The main shard cannot be fully resident in 16 GB VRAM. --n-cpu-moe keeps
#   the first N layers' routed expert weights in RAM. Start at 24 CPU-MoE
#   layers (tuning point, NOT a guaranteed fit): for CUDA OOM raise NCMOE or
#   lower MOE_CACHE_MIB (1024 -> 512); lower NCMOE only if RAM is pressured.
# - KV cache on the 10 QSA layers: Q4_0 ~5,760 bytes/token -> 512K ~2.81 GiB
#   (Q8_0 would be ~5.31 GiB). Q4_0 is the default; LLM_KV_K/LLM_KV_V override.
# - Keep mmap enabled. Do NOT use --mlock or a restrictive systemd MemoryMax
#   on a 16 GB RAM machine. Swap is not a speed solution.
# - V100 is compute capability 7.0. Build with CUDA Toolkit 12.x (<= 12.9);
#   CUDA 13.0 dropped offline support for Volta. llama.cpp must include Qwen4
#   support (upstream PR #33626, first release b12969, 2026-12-03).
#
# Suggested build (checkout must be b12969 or newer for Qwen4):
#   git -C "$HOME/llama.cpp" pull --ff-only
#   cmake -S "$HOME/llama.cpp" -B "$HOME/llama.cpp/build" \
#     -DGGML_CUDA=ON \
#     -DCMAKE_CUDA_ARCHITECTURES=70 \
#     -DGGML_CUDA_FORCE_MMQ=ON \
#     -DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0" \
#     -DLLAMA_BUILD_SERVER=ON
#   cmake --build "$HOME/llama.cpp/build" --config Release \
#     --target llama-server --parallel
#
# Examples:
#   ./llm-up.sh
#   LLM_NCMOE=26 ./llm-up.sh
#   LLM_NCMOE=28 LLM_MOE_CACHE_MIB=256 ./llm-up.sh  # reduce VRAM on OOM
#   LLM_NCMOE=22 ./llm-up.sh                        # only if RAM is tight and VRAM fits
#   LLM_CTX=65536 ./llm-up.sh    # smaller window; fits the prompt cache
#   LLM_MOE_CACHE_MIB=0 ./llm-up.sh
#   LLM_REASONING_BUDGET=2048 ./llm-up.sh  # fallback ceiling for requests without a budget
#   LLM_USE_MTP=1 ./llm-up.sh     # MTP speculative decoding (~1.3x decode)
#   LLM_ENGRAM=0 ./llm-up.sh      # disable Engram CPU/lazy flags (debugging)
#   LLM_MMPROJ=/path/to/mmproj-BF16.gguf ./llm-up.sh
#   LLM_THINKING=0 ./llm-up.sh    # non-thinking mode; shifts sampling defaults
#   LLM_PARALLEL=4 ./llm-up.sh    # parallel mode: 4 slots share ONE 512K KV pool (see README)
#
# Environment overrides:
#   LLM_MODEL, LLM_SERVER, LLM_HOST, LLM_PORT
#   LLM_CTX=524288, LLM_NCMOE=24, LLM_N_GPU_LAYERS=auto
#   LLM_FIT_TARGET=1536 (MiB per GPU), LLM_MOE_CACHE_MIB=512
#   LLM_CACHE_RAM=1536 (MiB), LLM_BATCH=2048, LLM_UBATCH=512
#   LLM_KV_K=q4_0, LLM_KV_V=q4_0
#   LLM_ENGRAM=1 (1=--lazy-mode on + -ot per_layer_token_embd=CPU, 0=off)
#   LLM_PARALLEL=1 (slots; >1 adds --kv-unified so all slots share the LLM_CTX pool)
#   LLM_THREADS, LLM_THREADS_BATCH
#   LLM_THINKING=1 (1=thinking/default, 0=non-thinking)
#   LLM_REASONING_BUDGET=2048: server-side fallback ceiling for requests that do not
#     carry their own thinking_budget_tokens (scripts, titles, compaction, direct API
#     clients). The plugin's per-request budgets stay authoritative (ADR-003).
#   LLM_REASONING_BUDGET_MESSAGE: text injected before the end-of-thinking tag when
#     the fallback budget is reached.
#   Sampling defaults are mode-dependent (Qwen4 model card recommendations):
#     Thinking mode (LLM_THINKING=1): temp=1.0, top_p=0.95, top_k=20, min_p=0.0
#     Non-thinking  (LLM_THINKING=0): temp=0.7, top_p=0.8, top_k=20, min_p=0.0, presence_penalty=1.5
#   Override individually with LLM_TEMP, LLM_TOP_P, LLM_TOP_K, LLM_MIN_P,
#   LLM_PRESENCE_PENALTY.
#   LLM_COMPACTION_AT defaults to 75% of LLM_CTX; override only when tuning.
#   LLM_MMPROJ= optional image projector; LLM_USE_MTP=0/1
#   LLM_LOG_FILE (empty string disables tee logging)

set -Eeuo pipefail

# Helpers defined before any variable setup so the THINKING early-validation
# below can call fail() without a forward-reference problem.
fail() { echo "ERROR: $*" >&2; exit 1; }
warn() { echo "WARN:  $*" >&2; }

MODEL="${LLM_MODEL:-$HOME/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf}"
SERVER="${LLM_SERVER:-$HOME/llama.cpp/build/bin/llama-server}"
HOST="${LLM_HOST:-127.0.0.1}"
PORT="${LLM_PORT:-8080}"

CTX="${LLM_CTX:-524288}"
NCMOE="${LLM_NCMOE:-24}"
N_GPU_LAYERS="${LLM_N_GPU_LAYERS:-auto}"
FIT="${LLM_FIT:-off}"
FIT_TARGET="${LLM_FIT_TARGET:-1536}"
MOE_CACHE_MIB="${LLM_MOE_CACHE_MIB:-512}"
CACHE_RAM="${LLM_CACHE_RAM:-1536}"
BATCH="${LLM_BATCH:-2048}"
UBATCH="${LLM_UBATCH:-512}"
OFFLOAD_MIN_BATCH="${LLM_OFFLOAD_MIN_BATCH:-}"
CTX_CHECKPOINTS="${LLM_CTX_CHECKPOINTS:-}"
CHECKPOINT_EVERY="${LLM_CHECKPOINT_EVERY:-}"
KV_K="${LLM_KV_K:-q4_0}"
KV_V="${LLM_KV_V:-q4_0}"
ENGRAM="${LLM_ENGRAM:-1}"
PARALLEL="${LLM_PARALLEL:-1}"
THREADS="${LLM_THREADS:-}"
THREADS_BATCH="${LLM_THREADS_BATCH:-}"

# LLM_THINKING must be resolved before the sampling variables because the
# recommended defaults differ per mode (source: Qwen3 model card).
# Validation is done here rather than in the main block so the defaults
# derived from it are correct before anything else reads them.
THINKING="${LLM_THINKING:-1}"
[[ "$THINKING" == "0" || "$THINKING" == "1" ]] || fail "LLM_THINKING must be 0 or 1."
if [[ "$THINKING" == "1" ]]; then
  REASONING_MODE=on
  # Qwen4 model card, thinking mode: temp=1.0, top_p=0.95, top_k=20, min_p=0
  TEMP="${LLM_TEMP:-1.0}"
  TOP_P="${LLM_TOP_P:-0.95}"
  TOP_K="${LLM_TOP_K:-20}"
  MIN_P="${LLM_MIN_P:-0.0}"
  PRESENCE_PENALTY="${LLM_PRESENCE_PENALTY:-0}"
else
  REASONING_MODE=off
  # Qwen4 model card, non-thinking: temp=0.7, top_p=0.8, top_k=20, min_p=0, presence_penalty=1.5
  TEMP="${LLM_TEMP:-0.7}"
  TOP_P="${LLM_TOP_P:-0.8}"
  TOP_K="${LLM_TOP_K:-20}"
  MIN_P="${LLM_MIN_P:-0.0}"
  PRESENCE_PENALTY="${LLM_PRESENCE_PENALTY:-1.5}"
fi

# Server-side fallback for anything the plugin does not rewrite: direct API calls,
# scripts, titles, compaction. llama.cpp only uses the CLI value when the request
# field is -1, so the plugin's per-request budgets remain authoritative (ADR-003).
REASONING_BUDGET="${LLM_REASONING_BUDGET:-2048}"
REASONING_BUDGET_MESSAGE="${LLM_REASONING_BUDGET_MESSAGE:-Reasoning budget reached. Stop analysing and act: answer, or make the next tool call.}"

# Default compaction threshold tracks 75% of the active context window.
# When CTX is overridden (e.g. LLM_CTX=65536 → 49152), the informational
# value shown in the launch summary stays consistent with what the
# deferred-compaction plugin will actually compute (THRESHOLD=0.75 of CTX).
COMPACTION_AT="${LLM_COMPACTION_AT:-$(( CTX * 3 / 4 ))}"

MMPROJ="${LLM_MMPROJ:-}"
USE_MTP="${LLM_USE_MTP:-0}"
LOG_FILE="${LLM_LOG_FILE-$HOME/llm-server.log}"

# ── Basic validation ─────────────────────────────────────────────────────────
[[ -x "$SERVER" ]] || fail "llama-server not executable: $SERVER
Build with CUDA support for sm_70 (see build instructions at the top of this file)."
[[ -f "$MODEL" ]] || fail "Model not found: $MODEL"

[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) \
  || fail "LLM_PORT must be an integer from 1 to 65535 (got '$PORT')."

[[ "$PARALLEL" =~ ^[1-9][0-9]*$ ]] && (( PARALLEL <= 8 )) \
  || fail "LLM_PARALLEL must be an integer from 1 to 8 (got '$PARALLEL')."
for name in CTX NCMOE FIT_TARGET MOE_CACHE_MIB CACHE_RAM BATCH UBATCH TOP_K COMPACTION_AT REASONING_BUDGET; do
  value="${!name}"
  [[ "$value" =~ ^[0-9]+$ ]] || fail "$name must be a non-negative integer (got '$value')."
done
(( CTX >= 1 && CTX <= 1048576 )) || fail "CTX must be between 1 and the model's 1048576 native context (default 524288)."
(( NCMOE <= 40 )) || fail "NCMOE cannot exceed this model's 40 text layers."
(( BATCH >= 1 && UBATCH >= 1 && UBATCH <= BATCH )) || fail "Require BATCH >= UBATCH >= 1."
(( FIT_TARGET >= 256 )) || fail "FIT_TARGET should be at least 256 MiB."
[[ "$USE_MTP" == "0" || "$USE_MTP" == "1" ]] || fail "LLM_USE_MTP must be 0 or 1."
[[ "$ENGRAM" == "0" || "$ENGRAM" == "1" ]] || fail "LLM_ENGRAM must be 0 or 1."
[[ -z "$OFFLOAD_MIN_BATCH" || "$OFFLOAD_MIN_BATCH" =~ ^[0-9]+$ ]] \
  || fail "LLM_OFFLOAD_MIN_BATCH must be a non-negative integer when set (got '$OFFLOAD_MIN_BATCH')."
for name in CTX_CHECKPOINTS CHECKPOINT_EVERY; do
  value="${!name}"
  [[ -z "$value" || "$value" =~ ^[1-9][0-9]*$ ]] \
    || fail "LLM_${name} must be a positive integer when set (got '$value'); 0/-1 would disable checkpoints and force full prompt re-processing on this hybrid model."
done
if [[ -n "$CTX_CHECKPOINTS" ]] && (( CTX_CHECKPOINTS * 64 + CACHE_RAM > 4096 )); then
  warn "LLM_CTX_CHECKPOINTS=$CTX_CHECKPOINTS needs roughly $(( CTX_CHECKPOINTS * 64 )) MiB of host RAM (about 64 MiB each) on top of --cache-ram $CACHE_RAM MiB. On a 16 GB host that also holds CPU-resident experts, this risks paging."
fi

# Prompt-state estimate: 13 KiB/token (measured on the previous model at Q8_0
# KV: 2115 MiB for 173k tokens). Qwen4's Q4_0 KV (~5.6 KiB/token on the 10
# QSA layers) should cost less, so treat this as a conservative upper bound
# until measured on this model. If the estimate exceeds --cache-ram, llama.cpp
# logs "prompt state size ... exceeds cache size limit, skipping" and long
# sessions re-prefill from zero after any slot switch.
EST_PROMPT_STATE_MIB=$(( CTX * 13 / 1024 ))
if (( EST_PROMPT_STATE_MIB > CACHE_RAM )); then
  warn "Estimated full-window prompt state is ${EST_PROMPT_STATE_MIB} MiB, above LLM_CACHE_RAM=$CACHE_RAM MiB. llama.cpp will skip saving it; long sessions will re-prefill from zero. Lower LLM_CTX or raise LLM_CACHE_RAM."
fi

# Float validation for sampling parameters. Catches fat-finger errors like
# LLM_TEMP=abc or LLM_TOP_P=-0.5 before the server sees them.
for name_fp in TEMP TOP_P MIN_P; do
  value="${!name_fp}"
  [[ "$value" =~ ^[0-9]+(\.[0-9]+)?$ ]] \
    || fail "$name_fp must be a non-negative number (e.g. 0.6, 1, 0.0) (got '$value')."
done

# If COMPACTION_AT >= CTX the deferred-compaction threshold is never reached:
# the plugin computes 0.75 * CTX internally, but this informational value
# should stay below the window so the summary is not misleading.
(( COMPACTION_AT < CTX )) \
  || warn "COMPACTION_AT ($COMPACTION_AT) >= CTX ($CTX); the deferred-compaction threshold will never be reached. Set LLM_COMPACTION_AT below $CTX."

[[ "$FIT" == "on" || "$FIT" == "off" ]] || fail "LLM_FIT must be 'on' or 'off' (got '$FIT')."
if [[ "$FIT" == "on" ]] && (( NCMOE > 0 )); then
  warn "LLM_FIT=on with LLM_NCMOE=$NCMOE: llama.cpp aborts auto-fit when --n-cpu-moe already sets tensor overrides, so fit would do nothing. Use LLM_FIT=off (default) or set LLM_NCMOE=0 to let fit place the experts."
fi

case "$KV_K" in q8_0|q4_0|q4_1|iq4_nl|q5_0|q5_1|f16|bf16|f8_e4m3) ;; *) fail "Unsupported LLM_KV_K: $KV_K" ;; esac
case "$KV_V" in q8_0|q4_0|q4_1|iq4_nl|q5_0|q5_1|f16|bf16|f8_e4m3) ;; *) fail "Unsupported LLM_KV_V: $KV_V" ;; esac

# Warn if the GGUF appears incomplete. Unsloth lists Qwen4 UD-IQ4_XS shard 1
# (main weights) as 20.5 GB; the Engram table is the separate second shard.
MODEL_BYTES="$(stat -c '%s' "$MODEL" 2>/dev/null || echo 0)"
MODEL_GIB="$(awk -v n="$MODEL_BYTES" 'BEGIN { if (n>0) printf "%.2f", n/1073741824; else print "unknown" }')"
if (( MODEL_BYTES > 0 && MODEL_BYTES < 19000000000 )); then
  warn "Model file is ${MODEL_GIB} GiB; expected approximately 19.09 GiB (20.5 GB). Verify the download."
fi

# CPU thread defaults: physical cores for decode; logical CPUs for prompt processing.
LOGICAL="$(nproc --all 2>/dev/null || getconf _NPROCESSORS_ONLN || echo 1)"
PHYS="$(lscpu -p=CORE,SOCKET 2>/dev/null | awk -F, '!/^#/ { k=$1 "," $2; if (!seen[k]++) n++ } END { print n+0 }')"
if [[ ! "$PHYS" =~ ^[0-9]+$ ]] || (( PHYS < 1 )); then
  PHYS=$(( LOGICAL > 1 ? LOGICAL / 2 : 1 ))
fi
THREADS="${THREADS:-$PHYS}"
THREADS_BATCH="${THREADS_BATCH:-$LOGICAL}"
[[ "$THREADS" =~ ^[0-9]+$ ]] && (( THREADS >= 1 )) || fail "LLM_THREADS must be a positive integer."
[[ "$THREADS_BATCH" =~ ^[0-9]+$ ]] && (( THREADS_BATCH >= 1 )) || fail "LLM_THREADS_BATCH must be a positive integer."

# ── RAM / GPU checks ─────────────────────────────────────────────────────────
if [[ -r /proc/meminfo ]]; then
  MEM_AVAILABLE_KB="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
  if [[ "${MEM_AVAILABLE_KB:-0}" =~ ^[0-9]+$ ]] && (( MEM_AVAILABLE_KB < 8000000 )); then
    warn "MemAvailable is below 8 GiB before model load. Close other applications; CPU-resident experts need host RAM."
  fi
fi

if command -v nvidia-smi >/dev/null 2>&1; then
  GPU_INFO="$(nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader 2>/dev/null | head -n 1 || true)"
  if [[ -n "$GPU_INFO" ]]; then
    echo "GPU:       $GPU_INFO"
    grep -qi 'V100' <<<"$GPU_INFO" || warn "Detected GPU is not named V100; this setup is tuned for Tesla V100 16 GB."
  else
    warn "nvidia-smi could not query a GPU; check the NVIDIA driver."
  fi
else
  warn "nvidia-smi is unavailable; cannot verify GPU state."
fi

# Query the exact llama-server binary being launched.
SERVER_VERSION="$("$SERVER" --version 2>&1 || true)"
SERVER_HELP="$("$SERVER" --help 2>&1 || true)"
[[ -n "$SERVER_HELP" ]] || fail "Could not read help output from $SERVER"

has_option() {
  local opt="$1"
  grep -Eq -- "(^|[[:space:],])${opt}([[:space:],=]|$)" <<<"$SERVER_HELP"
}
require_option() {
  local opt="$1"
  has_option "$opt" || fail "This llama-server does not advertise '$opt'. Version: ${SERVER_VERSION:-unknown}. Update llama.cpp."
}

# --no-context-shift is required, not optional. The deferred-compaction plugin
# relies on the server refusing requests when the context is full rather than
# silently truncating old tokens. If the server shifts context instead, the
# agent's history is corrupted without any error being surfaced to the client.
REQUIRED_OPTIONS=(
  --model --alias --n-gpu-layers --n-cpu-moe --fit --fit-target --ctx-size
  --parallel --flash-attn --cache-type-k --cache-type-v --batch-size --ubatch-size
  --jinja --reasoning --no-context-shift --temp --top-p --top-k --min-p
  --threads --threads-batch --host --port
)
for opt in "${REQUIRED_OPTIONS[@]}"; do require_option "$opt"; done

# Confirm this exact binary sees a CUDA device. A driver-visible GPU alone is not enough.
if has_option --list-devices; then
  DEVICE_LIST="$("$SERVER" --list-devices 2>&1 || true)"
  echo "llama.cpp devices:"
  printf '%s\n' "$DEVICE_LIST"
  grep -Eiq 'CUDA' <<<"$DEVICE_LIST" || fail "llama-server does not list a CUDA device; rebuild with GGML_CUDA=ON and sm_70 support."
else
  warn "This build has no --list-devices option; CUDA offload cannot be verified before launch."
fi

# Port pre-check.
if command -v ss >/dev/null 2>&1; then
  if ss -H -ltn "sport = :${PORT}" 2>/dev/null | grep -q .; then
    fail "TCP port $PORT is already listening. Stop that server or set LLM_PORT."
  fi
elif command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "TCP port $PORT is already listening. Stop that server or set LLM_PORT."
  fi
else
  warn "Neither ss nor lsof is installed; cannot pre-check whether port $PORT is in use."
fi

# ── Optional options ──────────────────────────────────────────────────────────
EXTRA=()

# Cache CPU-resident experts in VRAM for decode-time reuse. Set 0 to disable.
if has_option --moe-cache-mib; then
  EXTRA+=(--moe-cache-mib "$MOE_CACHE_MIB")
else
  warn "--moe-cache-mib is unavailable; CPU expert GPU cache disabled."
fi

# Fallback thinking ceiling. Required for the coral path in the README diagram:
# every request that bypasses the plugin (scripts, titles, compaction, a.py) still
# gets a finite budget instead of unbounded thinking.
if (( REASONING_BUDGET >= 0 )); then
  if has_option --reasoning-budget; then
    EXTRA+=(--reasoning-budget "$REASONING_BUDGET")
  else
    warn "--reasoning-budget is unavailable; requests without a budget stay unbounded. Update llama.cpp."
  fi
  if has_option --reasoning-budget-message; then
    EXTRA+=(--reasoning-budget-message "$REASONING_BUDGET_MESSAGE")
  else
    warn "--reasoning-budget-message is unavailable; the fallback will cut thinking without a wrap-up instruction."
  fi
fi

# Limit idle-slot/prompt-cache RAM; this is a host-RAM cap, not the live KV size.
if has_option --cache-ram; then
  EXTRA+=(--cache-ram "$CACHE_RAM")
else
  warn "--cache-ram is unavailable; llama.cpp's default prompt-cache RAM policy applies."
fi

# Hybrid (linear-attention) models cannot truncate their recurrent state, so prefix reuse in an
# agent loop depends on saved context checkpoints. Both options are opt-in: when unset the
# server's own defaults apply (32 checkpoints per slot, one every 8192 tokens). Each checkpoint
# is roughly 63 MiB on Qwen3.x-35B-A3B-class models, so more checkpoints cost host RAM.
if [[ -n "$CTX_CHECKPOINTS" ]]; then
  if has_option --ctx-checkpoints; then
    EXTRA+=(--ctx-checkpoints "$CTX_CHECKPOINTS")
  else
    warn "--ctx-checkpoints is unavailable; LLM_CTX_CHECKPOINTS ignored."
  fi
fi
if [[ -n "$CHECKPOINT_EVERY" ]]; then
  if has_option --checkpoint-every-n-tokens; then
    EXTRA+=(--checkpoint-every-n-tokens "$CHECKPOINT_EVERY")
  else
    warn "--checkpoint-every-n-tokens is unavailable; LLM_CHECKPOINT_EVERY ignored."
  fi
fi

# Parallel mode. Without --kv-unified the context is split evenly (4 slots at 512K would give each
# slot only 64K, and the main agent would lose its window). With it, every slot may use the whole
# pool, so total tokens across slots must stay below LLM_CTX. Slot 0 is the main agent; the
# `deliberate` plugin pins its work to slots 1..N-1 so it never evicts the main KV state.
PARALLEL_ARGS=()
if (( PARALLEL > 1 )); then
  require_option --kv-unified
  PARALLEL_ARGS+=(--kv-unified)
  warn "LLM_PARALLEL=$PARALLEL: after load, check free VRAM (nvidia-smi) and run scripts/bench-parallel.sh. Each extra slot adds a little recurrent-state memory; if VRAM is tight raise LLM_NCMOE or lower LLM_MOE_CACHE_MIB."
fi

# Optional MTP: the GGUF contains an MTP layer, but leave it off by default to
# preserve VRAM for the context window. Enable only after the base model is stable.
if [[ "$USE_MTP" == "1" ]]; then
  require_option --spec-type
  require_option --spec-draft-n-max
  EXTRA+=(--spec-type draft-mtp --spec-draft-n-max 2)
fi

# Optional vision projector. Text-only agent use does not need this; it consumes
# additional host/GPU memory. Use the repository's f16 projector on a V100.
if [[ -n "$MMPROJ" ]]; then
  [[ -f "$MMPROJ" ]] || fail "LLM_MMPROJ was set but file does not exist: $MMPROJ"
  require_option --mmproj
  EXTRA+=(--mmproj "$MMPROJ")
fi

# Prompt batches of at least this many tokens are processed on the GPU, which copies the
# CPU-resident experts over PCIe first. llama.cpp's default is 32. Leave unset unless
# benchmarking shows short agent tool-result prefills are faster on the CPU.
if [[ -n "$OFFLOAD_MIN_BATCH" ]]; then export GGML_OP_OFFLOAD_MIN_BATCH="$OFFLOAD_MIN_BATCH"; fi

if [[ -n "$LOG_FILE" ]]; then mkdir -p "$(dirname "$LOG_FILE")"; fi

# ── Launch summary ───────────────────────────────────────────────────────────
echo "llama-server: $SERVER_VERSION"
echo "Binary:      $SERVER"
echo "Model:       $MODEL ($MODEL_GIB GiB on disk)"
if (( PARALLEL > 1 )); then
  echo "Context:     $CTX tokens shared by $PARALLEL slots (--kv-unified; slot 0 = main agent) | KV K=$KV_K V=$KV_V"
else
  echo "Context:     $CTX tokens | one slot | KV K=$KV_K V=$KV_V"
fi
echo "CPU MoE:     first $NCMOE of 40 layers kept in host RAM"
if [[ "$FIT" == "on" ]]; then
  echo "GPU layers:  $N_GPU_LAYERS | auto-fit ON, target ${FIT_TARGET} MiB"
else
  echo "GPU layers:  $N_GPU_LAYERS | auto-fit OFF (placement is manual: NCMOE=$NCMOE)"
fi
echo "MoE cache:   ${MOE_CACHE_MIB} MiB (if supported)"
echo "Think bound: fallback budget ${REASONING_BUDGET} tokens for requests without their own (plugin budgets stay authoritative)"
echo "KV/cache:    K=$KV_K V=$KV_V; idle prompt cache capped at ${CACHE_RAM} MiB (if supported)"
echo "Prompt cache: ~${EST_PROMPT_STATE_MIB} MiB estimated full-window state | cap ${CACHE_RAM} MiB"
echo "Checkpoints: max ${CTX_CHECKPOINTS:-server default} per slot | every ${CHECKPOINT_EVERY:-server default} tokens (~63 MiB host RAM each)"
echo "Batches:     batch=$BATCH | ubatch=$UBATCH | GPU-offload min batch=${OFFLOAD_MIN_BATCH:-default(32)}"
echo "If startup fails with CUDA OOM: LLM_UBATCH=256, or LLM_NCMOE=$((NCMOE+1)), or LLM_MOE_CACHE_MIB=256"
echo "Threads:     decode=$THREADS (physical=$PHYS) | batch=$THREADS_BATCH (logical=$LOGICAL)"
echo "Sampling:    temp=$TEMP top_p=$TOP_P top_k=$TOP_K min_p=$MIN_P"
if [[ "$THINKING" == "1" ]]; then
  echo "Thinking:    ENABLED (--reasoning on); reasoning tokens count toward the context"
else
  echo "Thinking:    disabled (--reasoning off)"
fi
echo "Ctx-shift:   disabled (--no-context-shift); client must compact before the context limit"
echo "Compaction:  client threshold ~$COMPACTION_AT tokens (75% of $CTX); server does not summarize history"
echo "MTP:         $USE_MTP"
echo "Vision:      ${MMPROJ:-disabled}"
echo "Server:      http://$HOST:$PORT"
echo "RAM policy:  mmap/default loading; no mlock, swap policy, or cgroup MemoryMax applied"

# Expert placement. --n-cpu-moe is only passed when > 0 so that LLM_NCMOE=0 leaves
# tensor overrides unset and --fit (if enabled) is free to place experts itself.
PLACEMENT=()
(( NCMOE > 0 )) && PLACEMENT+=(--n-cpu-moe "$NCMOE")
[[ "$FIT" == "on" ]] && PLACEMENT+=(--fit-target "$FIT_TARGET")

# Engram (n-gram PLE) placement: keep the ~11.5 GB per_layer_token_embd table
# CPU-side and mmap'd, reading rows on demand, so it never lands in VRAM or
# floods RSS. LLM_ENGRAM=0 drops both flags (debugging / older builds).
ENGRAM_ARGS=(--lazy-mode on --override-tensor per_layer_token_embd=CPU)
[[ "$ENGRAM" == "1" ]] || ENGRAM_ARGS=()

SERVER_ARGS=(
  --model "$MODEL"
  --alias qwen4-35b-a3b-ud-iq4-xs
  --n-gpu-layers "$N_GPU_LAYERS"
  --fit "$FIT"
  --ctx-size "$CTX"
  --parallel "$PARALLEL"
  --flash-attn on
  --cache-type-k "$KV_K"
  --cache-type-v "$KV_V"
  --batch-size "$BATCH"
  --ubatch-size "$UBATCH"
  --jinja
  --reasoning "$REASONING_MODE"
  --no-context-shift
  --temp "$TEMP"
  --top-p "$TOP_P"
  --top-k "$TOP_K"
  --min-p "$MIN_P"
  --presence-penalty "$PRESENCE_PENALTY"
  --threads "$THREADS"
  --threads-batch "$THREADS_BATCH"
  --host "$HOST"
  --port "$PORT"
  ${PLACEMENT[@]+"${PLACEMENT[@]}"}
  ${ENGRAM_ARGS[@]+"${ENGRAM_ARGS[@]}"}
  ${PARALLEL_ARGS[@]+"${PARALLEL_ARGS[@]}"}
  "${EXTRA[@]}"
)

# exec replaces this shell with llama-server, so SIGTERM/SIGINT from a terminal, `kill`, or a
# supervisor such as systemd reach the server itself and it can shut down cleanly. With the old
# `server | tee` pipeline bash stayed as the parent: SIGTERM killed bash and left the server
# running as an orphan, and Ctrl-C killed tee before the server's shutdown messages were logged.
# Logging therefore uses a process substitution whose tee ignores INT/TERM (dispositions set to
# "ignored" survive exec); it exits on its own when the server closes the pipe.
if [[ -n "$LOG_FILE" ]]; then
  if : >>"$LOG_FILE" 2>/dev/null; then
    echo "Logging to $LOG_FILE"
    exec > >(trap '' INT TERM; exec tee -a -- "$LOG_FILE") 2>&1
  else
    warn "Cannot write to $LOG_FILE; server output goes to the terminal only."
  fi
fi
exec "$SERVER" "${SERVER_ARGS[@]}"