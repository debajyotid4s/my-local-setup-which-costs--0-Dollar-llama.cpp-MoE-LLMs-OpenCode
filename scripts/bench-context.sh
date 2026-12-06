#!/usr/bin/env bash
# bench-context.sh: measure TTFT, prefill/decode rates, peak VRAM/RAM, prompt-cache reuse and
# needle-in-haystack quality at several context sizes against the local llama-server.
#
# Usage:
#   scripts/bench-context.sh                 # default sizes (full window is clamped: see below)
#   scripts/bench-context.sh 4096 32768      # subset; a single size is a smoke run
#   BENCH_FILLER=/path/to/filler.txt scripts/bench-context.sh
#
# Per size it sends a needle prompt of ~N tokens twice (thinking off: `reasoning_effort: none`
# plus `chat_template_kwargs.enable_thinking: false` — the template keeps thinking without the
# explicit false, see adaptive-reasoning.ts:313):
#   R1 streamed  -> TTFT (first content delta), timings, usage, needle answer, decode rate
#   R2 same body -> prompt-cache reuse (prompt_ms + cached_tokens)
# A background sampler records peak VRAM and host RAM across both.
#
# Results are written into docs/benchmarks.md between the bench:context:rows markers, and one
# progress line per size goes to stdout. The full matrix (incl. 524000) takes ~1.5-2 h: prefill
# at the large sizes is 15-25 min per request. Run it in the background with a long timeout.
set -Eeuo pipefail

HOST="${LLM_HOST:-127.0.0.1}"; PORT="${LLM_PORT:-8080}"
BASE="http://$HOST:$PORT"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$REPO/docs/benchmarks.md"
FILLER="${BENCH_FILLER:-/tmp/opencode/filler.txt}"
NEEDLE="INC-4471"
# The rendered prompt also carries ~35 tokens of chat template, and max_tokens reserves 200:
# content above ~524040 overflows n_ctx=524288 with --no-context-shift. Hence the default top
# size is 524000, not the raw window minus a token or two.
MAX_CONTENT=524000
REQUEST_TIMEOUT="${BENCH_REQUEST_TIMEOUT:-5400}"   # seconds per request; 512K prefill is ~25 min
SAMPLER=""; SAMPLER_PID=""; PEAK_VRAM=0; PEAK_HOST=0; PROMPT=""; PROMPT_TOKENS=0
# Linux caps one argv at ~128 KB (MAX_ARG_STRLEN), so prompts larger than ~24K tokens can never
# be passed via --arg/-d "$BODY": everything goes through files (--rawfile / -d @file).
PROMPT_FILE="$(mktemp)"

command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
curl -sf -m 5 "$BASE/health" >/dev/null || { echo "server not healthy at $BASE" >&2; exit 1; }
[[ -r "$FILLER" ]] || { echo "filler not readable: $FILLER" >&2; exit 1; }
[[ -w "$OUT" ]] || { echo "cannot write $OUT" >&2; exit 1; }

SIZES=("$@")
if ((${#SIZES[@]} == 0)); then SIZES=(4096 32768 131072 393216 524000); fi
for s in "${SIZES[@]}"; do [[ "$s" =~ ^[0-9]+$ ]] || { echo "bad size: $s" >&2; exit 1; }; done
RUN_ID="$(date +%s)"

# Warm-up: the first completion after boot pays CUDA-graph/sampler init inside prompt_ms
# (observed 25 s on a 44-token prompt vs 0.5 s on the repeat). Pay it once here so the first
# measured size is not taxed.
curl -sf -m 120 "$BASE/v1/chat/completions" -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"Say OK."}],"max_tokens":8,"reasoning_effort":"none","chat_template_kwargs":{"enable_thinking":false},"temperature":0}' \
  >/dev/null || echo "WARN: warm-up request failed (proceeding)" >&2

# ── helpers ────────────────────────────────────────────────────────────────────────────────────
tokenize_count() { # token count of the current $PROMPT_FILE contents (raw content only)
  jq -n --rawfile c "$PROMPT_FILE" '{content: $c}' \
    | curl -sf -m 300 "$BASE/tokenize" -H 'Content-Type: application/json' --data-binary @- \
    | jq '.tokens | length'
}

build_prompt() { # $1 = target content tokens -> sets $PROMPT (needle at ~50% depth + question)
  local target="$1" chars count i
  chars=$(( target * 5297 / 1000 ))   # first guess: filler density ~5.297 chars/token
  (( chars > 4096 )) || chars=4096
  for i in $(seq 1 8); do
    local half=$(( chars / 2 ))
    # Run-id first: the prompt cache keys on the prefix, so a unique token at position 0
    # guarantees a cold prefill even when an earlier run measured the same size.
    # Boring fact, not a "secret": the codeword phrasing made compliance flip between
    # "✓ found it" and "I cannot provide the secret codeword" even at temperature 0
    # (observed 3x each way on identical prompts; GPU kernel tie-flips), which would pollute
    # the quality column with refusals instead of retrieval failures.
    PROMPT="$(printf 'Session: %s. ' "$RUN_ID"; \
              head -c "$half" "$FILLER"; printf ' NOTE: The incident ticket reference is %s. ' "$NEEDLE"; \
              head -c "$chars" "$FILLER" | tail -c +$((half + 1)); \
              printf '\n\nQuestion: what is the incident ticket reference? Reply with the ticket number, then write exactly 50 words about why the sea is salty.')"
    printf '%s' "$PROMPT" >"$PROMPT_FILE"
    count="$(tokenize_count)"
    if (( count <= 0 )); then echo "tokenize failed" >&2; exit 1; fi
    local diff=$(( count - target ))
    if (( diff < 0 )); then diff=$((-diff)); fi
    local tol=$(( target / 500 )); (( tol < 8 )) && tol=8
    if (( diff <= tol )); then PROMPT_TOKENS="$count"; return 0; fi
    chars=$(( chars * target / count ))
    (( chars > 4096 )) || chars=4096
  done
  echo "could not land prompt on $target tokens (last: $count)" >&2; exit 1
}

start_sampler() {
  SAMPLER=$(mktemp)
  ( while :; do
      printf '%s %s\n' \
        "$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null || echo 0)" \
        "$(free -m | awk 'NR==2{print $3}')"
      sleep 1
    done ) >"$SAMPLER" 2>/dev/null &
  SAMPLER_PID=$!
}
stop_sampler() {
  if [[ -n "$SAMPLER_PID" ]]; then
    kill "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
    SAMPLER_PID=""
  fi
  if [[ -n "$SAMPLER" && -f "$SAMPLER" ]]; then
    PEAK_VRAM="$(awk '{if ($1+0 > m) m=$1+0} END {print m+0}' "$SAMPLER" 2>/dev/null || echo 0)"
    PEAK_HOST="$(awk '{if ($2+0 > m) m=$2+0} END {print m+0}' "$SAMPLER" 2>/dev/null || echo 0)"
    rm -f "$SAMPLER"
    SAMPLER=""
  fi
}
trap 'stop_sampler; rm -f "$PROMPT_FILE"' EXIT

wait_for_idle() { # do not start a 25-minute prefill behind someone else's request
  local busy
  for _ in $(seq 1 60); do
    busy="$(curl -sf -m 5 "$BASE/slots" | jq '[.[].is_processing] | any' 2>/dev/null || echo true)"
    [[ "$busy" == "false" ]] && return 0
    sleep 2
  done
  echo "WARN: slot still busy after 120s; timings may be queued" >&2
}

write_rows() { # $1 = rows file (header + sep + this run's rows) -> merge into OUT between markers
  local tmp keep merged
  tmp="$(mktemp)"; keep="$(mktemp)"; merged="$(mktemp)"
  # keep rows from earlier runs for sizes this run did not measure (partial reruns, e.g. 4096)
  awk -v sizes=" ${SIZES[*]} " '
    /^\| [0-9]+ \|/ { sz=$2; gsub(/ /,"",sz); if (index(sizes, " " sz " ") == 0) print }
  ' "$OUT" >"$keep" 2>/dev/null || true
  { grep -E '^\| [0-9]+ \|' "$1" || true; cat "$keep"; } | sort -t'|' -k2,2n >"$merged"
  { head -2 "$1"; cat "$merged"; } >"$1.all"
  awk -v rows="$1.all" '
    /<!-- bench:context:rows -->/  { print; while ((getline line < rows) > 0) print line; skip=1; next }
    /<!-- \/bench:context:rows -->/ { skip=0; print; next }
    !skip { print }
  ' "$OUT" >"$tmp" && mv "$tmp" "$OUT"
  rm -f "$keep" "$merged" "$1.all"
}

# Prefill warm-up: the completion above is decode-only; the first SIZEABLE prefill after boot
# additionally pays CUDA-graph capture on the prefill path (observed: 100 tok/s fresh boot vs
# 460+ on the next request). Burn it on a throwaway 4K prefill so the first measured row is clean.
# Salt the run-id: with the same RUN_ID the warm-up prompt would be byte-identical to the
# measured 4096 prompt and poison it with a full cache hit (observed: prompt_ms 170).
echo "[warmup] 4K prefill…"
RUN_ID="${RUN_ID}w"
build_prompt 4096
RUN_ID="${RUN_ID%w}"
jq -n --rawfile p "$PROMPT_FILE" \
  '{messages:[{role:"user",content:$p}], max_tokens:8, reasoning_effort:"none",
    chat_template_kwargs:{enable_thinking:false}, temperature:0}' >"$PROMPT_FILE.warm"
curl -sf -m 300 "$BASE/v1/chat/completions" -H 'Content-Type: application/json' \
  -d @"$PROMPT_FILE.warm" >/dev/null || echo "WARN: prefill warm-up failed (proceeding)" >&2
rm -f "$PROMPT_FILE.warm"

# ── main loop ──────────────────────────────────────────────────────────────────────────────────
ROWS="$(mktemp)"
printf '| size | TTFT ms | prompt ms | prefill tok/s | decode tok/s | peak VRAM MiB | peak host MiB | needle | R2 prompt ms | R2 cached tok |\n' >"$ROWS"
printf '|---:|---:|---:|---:|---:|---:|---:|:---:|---:|---:|\n' >>"$ROWS"

for size in "${SIZES[@]}"; do
  (( size > MAX_CONTENT )) && size=$MAX_CONTENT
  echo "[$size] building prompt…"
  wait_for_idle
  build_prompt "$size"

  REQ1="$PROMPT_FILE.req1"; REQ2="$PROMPT_FILE.req2"
  jq -n --rawfile p "$PROMPT_FILE" \
    '{messages:[{role:"user",content:$p}], max_tokens:200, reasoning_effort:"none",
      chat_template_kwargs:{enable_thinking:false},
      temperature:0, stream:true, stream_options:{include_usage:true}}' >"$REQ1"
  jq -n --rawfile p "$PROMPT_FILE" \
    '{messages:[{role:"user",content:$p}], max_tokens:200, reasoning_effort:"none",
      chat_template_kwargs:{enable_thinking:false}, temperature:0}' >"$REQ2"

  STAMPED="$(mktemp)"; PAYLOADS="$(mktemp)"
  start_sampler
  t0="$(date +%s%N)"
  set +e
  curl -sN -m "$REQUEST_TIMEOUT" "$BASE/v1/chat/completions" \
       -H 'Content-Type: application/json' -d @"$REQ1" 2>/dev/null \
    | while IFS= read -r line; do printf '%s\t%s\n' "$(date +%s%N)" "$line"; done >"$STAMPED"
  curl_rc=$?
  set -e
  t1="$(date +%s%N)"
  cut -f2- "$STAMPED" | sed -n 's/^data: //p' | grep -v '^\[DONE\]$' >"$PAYLOADS" || true

  first_ns="$(grep -m1 -E '"delta":\{"(content|reasoning_content)":"' "$STAMPED" | cut -f1 || true)"
  TTFT_MS="NA"
  [[ -n "$first_ns" ]] && TTFT_MS=$(( (first_ns - t0) / 1000000 ))

  # PAYLOADS holds one JSON object per line (blank SSE separators never pass the sed filter),
  # so a plain JSON slurp works; -rs would parse-and-fail and hide errors behind 2>/dev/null.
  TIMINGS_JSON="$(jq -s '[.[] | select(has("timings"))] | last | .timings // empty' "$PAYLOADS" || true)"
  USAGE_JSON="$(jq -s '[.[] | select(has("usage"))] | last | .usage // empty' "$PAYLOADS" || true)"
  CONTENT="$(jq -s '[.[] | .choices[]?.delta.content // empty] | join("")' "$PAYLOADS" || true)"

  # R2: identical request, non-streamed -> cache reuse
  R2_JSON="$(curl -s -m "$REQUEST_TIMEOUT" "$BASE/v1/chat/completions" \
       -H 'Content-Type: application/json' -d @"$REQ2" 2>/dev/null || true)"
  stop_sampler
  rm -f "$REQ1" "$REQ2"

  prompt_ms="$(jq -r '.prompt_ms // empty' <<<"$TIMINGS_JSON" 2>/dev/null || true)"
  prompt_tps="$(jq -r '.prompt_per_second // empty' <<<"$TIMINGS_JSON" 2>/dev/null || true)"
  decode_tps="$(jq -r '.predicted_per_second // empty' <<<"$TIMINGS_JSON" 2>/dev/null || true)"
  r2_prompt_ms="$(jq -r '.timings.prompt_ms // empty' <<<"$R2_JSON" 2>/dev/null || true)"
  r2_cached="$(jq -r '.usage.prompt_tokens_details.cached_tokens // "n/a"' <<<"$R2_JSON" 2>/dev/null || true)"
  prompt_n="$(jq -r '.prompt_n // empty' <<<"$TIMINGS_JSON" 2>/dev/null || true)"

  needle="✗"
  [[ "$CONTENT" == *"$NEEDLE"* ]] && needle="✓"
  note=""
  if (( curl_rc != 0 )); then note=" (curl rc=$curl_rc)"; fi
  if [[ -z "$prompt_ms" && -z "$r2_prompt_ms" ]]; then note="$note NO TIMINGS"; fi
  [[ "$needle" == "✗" ]] && note="$note answer: $(printf '%s' "$CONTENT" | head -c 60)"

  fmt() { [[ -n "${1:-}" ]] && printf '%.0f' "$1" || printf '—'; }

  printf '| %s | %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' \
    "${prompt_n:-$size}" "${TTFT_MS}" "$(fmt "$prompt_ms")" "$(fmt "$prompt_tps")" \
    "$(fmt "$decode_tps")" "${PEAK_VRAM:-0}" "${PEAK_HOST:-0}" "$needle$note" \
    "$(fmt "$r2_prompt_ms")" "$r2_cached" >>"$ROWS"
  echo "[$size] TTFT=${TTFT_MS}ms prompt=$(fmt "$prompt_ms")ms prefill=$(fmt "$prompt_tps")tok/s decode=$(fmt "$decode_tps")tok/s needle=$needle vram_peak=${PEAK_VRAM}MiB"

  rm -f "$STAMPED" "$PAYLOADS"
done

write_rows "$ROWS"
echo "rows written to $OUT"
