#!/usr/bin/env bash
# llm-cancel.sh: stop whatever llama-server is computing WITHOUT restarting it, by destroying the
# established TCP connections to its port. llama.cpp frees a slot when its connection closes, so this
# works whenever diagnose-cancel.sh reports "slot released". OpenCode sees a connection error and the
# turn ends. Needs root and a kernel with socket destroy support (ss -K).
# If it cannot work, restart: scripts/ornith-1.5-35b-a3b/llm-stop.sh && llm-up.sh
set -Eeuo pipefail
PORT="${LLM_PORT:-8080}"
if sudo ss -K state established "( sport = :$PORT or dport = :$PORT )" 2>/dev/null | grep -q .; then
  echo "closed connections on port $PORT; check with scripts/llm-status.sh"
else
  echo "no connection was destroyed (none open, or ss -K is unsupported on this kernel)." >&2
  echo "Fallback: scripts/ornith-1.5-35b-a3b/llm-stop.sh && scripts/ornith-1.5-35b-a3b/llm-up.sh" >&2
  exit 1
fi
