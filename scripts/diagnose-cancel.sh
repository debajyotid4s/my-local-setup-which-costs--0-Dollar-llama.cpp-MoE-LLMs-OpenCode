#!/usr/bin/env bash
# diagnose-cancel.sh: does llama-server free its slot when a client disconnects mid-prefill?
#
# This answers "is ESC broken in OpenCode, or does llama.cpp ignore disconnects?".
#   slot released within ~10 s  -> llama.cpp honours disconnects. If ESC still does not stop a
#                                  turn, the interrupt never reached OpenCode (double-Esc timing,
#                                  VS Code terminal, queued command) or OpenCode did not close the socket.
#   slot still busy after 60 s  -> this build ignores disconnects during prefill; only a restart
#                                  stops a runaway prefill (use llm-cancel.sh).
#
# It sends one long throw-away prompt to slot 0 and drops the connection after 6 s. That REPLACES the
# slot's cached prompt, so run it while no OpenCode session is mid-task.
set -Eeuo pipefail
HOST="${LLM_HOST:-127.0.0.1}"; PORT="${LLM_PORT:-8080}"
WORDS="${DIAG_WORDS:-30000}"          # ~40K tokens: prefill lasts well over 6 s
BASE="http://$HOST:$PORT"
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
curl -sf "$BASE/health" >/dev/null || { echo "server not healthy at $BASE" >&2; exit 1; }

busy() { curl -sf "$BASE/slots" | jq '[.[] | select(.is_processing == true)] | length'; }
[[ "$(busy)" == "0" ]] || { echo "a slot is busy right now; wait until idle and retry" >&2; exit 1; }

tmp="$(mktemp)"; fill="$(mktemp)"; trap 'rm -f "$tmp" "$fill"' EXIT
# Written to a file and read with --rawfile: a 200 KB prompt does not fit in one argv entry.
{ printf 'diag %s ' "$(date +%s%N)"
  awk -v n=$(( WORDS / 10 )) 'BEGIN { for (i = 0; i < n; i++) printf "alpha beta gamma delta epsilon zeta eta theta iota kappa " }'
} > "$fill"
jq -n --rawfile p "$fill" \
  '{messages:[{role:"user",content:$p}], stream:true, max_tokens:16, id_slot:0,
    chat_template_kwargs:{enable_thinking:false}}' > "$tmp"

echo "sending ~${WORDS}-word prompt, dropping the connection after 6 s ..."
curl -s -N --max-time 6 -H 'content-type: application/json' -d @"$tmp" "$BASE/v1/chat/completions" >/dev/null || true
echo "client disconnected; polling /slots"
start=$SECONDS
while :; do
  n="$(busy)"
  waited=$(( SECONDS - start ))
  if [[ "$n" == "0" ]]; then
    echo "RESULT: slot released ${waited}s after the disconnect -> llama.cpp honours disconnects."
    echo "        If Esc does not stop OpenCode, look at the keystroke path (README, 'Interrupting a turn')."
    exit 0
  fi
  if (( waited >= 60 )); then
    echo "RESULT: slot STILL BUSY ${waited}s after the disconnect -> this build ignores disconnects during prefill."
    echo "        Use scripts/llm-cancel.sh, or llm-stop.sh + llm-up.sh, to stop a runaway prefill."
    exit 2
  fi
  sleep 1
done
