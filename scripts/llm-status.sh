#!/usr/bin/env bash
# llm-status.sh [-w]: what is llama-server doing right now? Shows each slot and the latest prefill
# progress from the server log, so a queued or running prefill never looks like "nothing is happening".
set -Eeuo pipefail
HOST="${LLM_HOST:-127.0.0.1}"; PORT="${LLM_PORT:-8080}"
LOG="${LLM_LOG_FILE-$HOME/llm-server.log}"
BASE="http://$HOST:$PORT"
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

show() {
  if ! curl -sf "$BASE/health" >/dev/null; then echo "server not healthy at $BASE"; return; fi
  curl -sf "$BASE/slots" | jq -r '.[] | "slot \(.id): \(if .is_processing then "BUSY" else "idle" end)  n_ctx=\(.n_ctx)"'
  if [[ -r "$LOG" ]]; then
    last="$(grep 'prompt processing progress' "$LOG" | tail -n 1 || true)"
    [[ -n "$last" ]] && echo "last prefill line: ${last##*| }"
  fi
}
if [[ "${1:-}" == "-w" ]]; then while :; do clear; date; show; sleep 2; done; else show; fi
