#!/usr/bin/env bash
# bench-parallel.sh: aggregate decode throughput for 1..N concurrent requests.
# Run against a server started with LLM_PARALLEL=N (N >= 2). Decide from the numbers whether the
# extra slots are worth it: if 3 concurrent requests give clearly more than 1.5x the tokens/s of one,
# parallel paths are close to free. Check `nvidia-smi` free VRAM afterwards as well.
set -Eeuo pipefail
HOST="${LLM_HOST:-127.0.0.1}"; PORT="${LLM_PORT:-8080}"
TOKENS="${BENCH_TOKENS:-200}"
BASE="http://$HOST:$PORT"
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
curl -sf "$BASE/health" >/dev/null || { echo "server not healthy at $BASE" >&2; exit 1; }
SLOTS="$(curl -sf "$BASE/slots" | jq 'length')"
MAX="${1:-$SLOTS}"
(( MAX > SLOTS )) && MAX="$SLOTS"
echo "slots on server: $SLOTS | tokens per request: $TOKENS"
printf '%-12s %-10s %-14s %s\n' concurrent wall_s total_tokens agg_tok_per_s
dir="$(mktemp -d)"; trap 'rm -rf "$dir"' EXIT

for (( n = 1; n <= MAX; n++ )); do
  t0="$(date +%s.%N)"
  for (( i = 0; i < n; i++ )); do
    jq -n --argjson id "$i" --argjson t "$TOKENS" --arg p "Write a long story about robot number $i $RANDOM." \
      '{messages:[{role:"user",content:$p}], max_tokens:$t, temperature:0.7, id_slot:$id,
        chat_template_kwargs:{enable_thinking:false}}' |
      curl -sf -H 'content-type: application/json' -d @- "$BASE/v1/chat/completions" > "$dir/$n.$i.json" &
  done
  wait
  t1="$(date +%s.%N)"
  total=0
  for (( i = 0; i < n; i++ )); do
    c="$(jq '.usage.completion_tokens // 0' "$dir/$n.$i.json")"
    total=$(( total + c ))
  done
  awk -v n="$n" -v a="$t0" -v b="$t1" -v tot="$total" \
    'BEGIN { w = b - a; printf "%-12d %-10.1f %-14d %.1f\n", n, w, tot, (w > 0 ? tot / w : 0) }'
done
