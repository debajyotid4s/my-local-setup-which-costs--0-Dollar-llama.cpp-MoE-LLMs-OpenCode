#!/usr/bin/env bash
# bench-agents.sh: reasoning-controller A/B (proposal 3) — the same small task set run with
# adaptive-reasoning ON (default) and OFF (ADAPTIVE_REASONING_DISABLE=1), tracking wall time,
# exit code, tool-error indicators, verify result and how many policy lines the plugin logged.
#
# Usage:
#   scripts/bench-agents.sh                 # all five tasks, one run per condition
#   scripts/bench-agents.sh t1-bugfix t5    # subset
#   BENCH_AB_REPEATS=2 scripts/bench-agents.sh
#
# Each run gets a pristine scratch dir under /tmp/opencode/ab_agents. Results are spliced into
# docs/benchmarks.md between the bench:agents:rows markers. Sequential on purpose: the server
# has one slot, and queueing behind itself would corrupt every timing.
set -Eeuo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TASKS_DIR="$REPO/scripts/bench-tasks"
FILLER="${BENCH_FILLER:-/tmp/opencode/filler.txt}"
WORK="${BENCH_AB_WORK:-/tmp/opencode/ab_agents}"
REPEATS="${BENCH_AB_REPEATS:-1}"
RUN_TIMEOUT="${BENCH_AB_TIMEOUT_S:-1800}"
OUT="$REPO/docs/benchmarks.md"

command -v jq >/dev/null || { echo "jq required" >&2; exit 1; }
command -v opencode >/dev/null || { echo "opencode required" >&2; exit 1; }
curl -sf -m 5 http://127.0.0.1:8080/health >/dev/null || { echo "server not healthy" >&2; exit 1; }
[[ -w "$OUT" ]] || { echo "cannot write $OUT" >&2; exit 1; }

TASKS=("$@")
if ((${#TASKS[@]} == 0)); then TASKS=(t1-bugfix t2-feature t3-longctx t4-testreport t5-trivial); fi
for t in "${TASKS[@]}"; do [[ -d "$TASKS_DIR/$t" ]] || { echo "unknown task: $t" >&2; exit 1; }; done

mkdir -p "$WORK"

setup_task() { # $1 = task name, $2 = fresh scratch dir
  rm -rf "$2"; mkdir -p "$2"
  case "$1" in
    t1-bugfix)
      cp "$TASKS_DIR/t1-bugfix/stats.py" "$TASKS_DIR/t1-bugfix/test_stats.py" "$2/" ;;
    t3-longctx)
      # ~23K tokens of filler with the fact planted at 60% depth, log-styled.
      # head|tail (not tail|head): tail|head SIGPIPEs the big tail when head stops
      # early, and pipefail+set -e kills the script (observed: exit 141 at this task).
      local total=120000
      { head -c $((total * 3 / 5)) "$FILLER"
        printf '\nSCHED ingress: maintenance window for the ingest cluster confirmed for 2027-04-19 at 03:17 UTC (ref MW-8841).\n'
        head -c "$total" "$FILLER" | tail -c +$((total * 3 / 5 + 1))
      } >"$2/context.txt" ;;
    t4-testreport)
      cp -r "$REPO/config/plugins" "$2/plugins" ;;
    t2-feature|t5-trivial) : ;;
    *) echo "no setup rule for $1" >&2; return 1 ;;
  esac
}

# `opencode run --format json` emits JSONL: {type:"text",part:{text}} for answers,
# {type:"tool_use",part:{tool,...}} for tools, {type:"step_finish",part:{tokens}} for usage.
extract_answer() { # $1 = raw stdout, $2 = answer file
  jq -r 'select(.type=="text") | .part.text' "$1" >"$2" 2>/dev/null \
    || cat "$1" >"$2"   # fallback: non-JSONL output (errors print as one JSON envelope)
}

wait_for_idle() {
  local busy
  for _ in $(seq 1 90); do
    busy="$(curl -sf -m 5 http://127.0.0.1:8080/slots | jq '[.[].is_processing] | any' 2>/dev/null || echo true)"
    [[ "$busy" == "false" ]] && return 0
    sleep 2
  done
  echo "WARN: slot busy after 180s; starting anyway" >&2
}

write_rows() { # $1 = rows file -> splice into OUT between the markers
  local tmp; tmp="$(mktemp)"
  awk -v rows="$1" '
    /<!-- bench:agents:rows -->/  { print; while ((getline line < rows) > 0) print line; skip=1; next }
    /<!-- \/bench:agents:rows -->/ { skip=0; print; next }
    !skip { print }
  ' "$OUT" >"$tmp" && mv "$tmp" "$OUT"
}

ROWS="$(mktemp)"
printf '| task | condition | wall s | exit | verify | tool errors | new plugin log lines |\n' >"$ROWS"
printf '|---|---|---:|---:|:---:|---:|---:|\n' >>"$ROWS"

LOG="$HOME/.local/share/opencode/adaptive-reasoning.log"

for task in "${TASKS[@]}"; do
  for rep in $(seq 1 "$REPEATS"); do
    for cond in on off; do
      wait_for_idle
      scratch="$WORK/${task}_${cond}_${rep}"
      setup_task "$task" "$scratch"

      log_before=0
      [[ -f "$LOG" ]] && log_before="$(wc -l <"$LOG")"

      prompt="$(cat "$TASKS_DIR/$task/prompt.txt")"
      echo "[$task/$cond#$rep] running…"
      t0="$(date +%s)"
      rc=0
      # --standalone: run against a private server, not the persistent background service.
      # The service outlives the client and never sees per-run env, so ADAPTIVE_REASONING_DISABLE
      # had no effect without it (observed: policies fired in "off" runs).
      if [[ "$cond" == "off" ]]; then
        (cd "$scratch" && ADAPTIVE_REASONING_DISABLE=1 timeout "$RUN_TIMEOUT" \
          opencode run --standalone --auto --format json "$prompt" >run.out 2>run.err) || rc=$?
      else
        (cd "$scratch" && timeout "$RUN_TIMEOUT" \
          opencode run --standalone --auto --format json "$prompt" >run.out 2>run.err) || rc=$?
      fi
      wall=$(( $(date +%s) - t0 ))

      extract_answer "$scratch/run.out" "$scratch/answer.txt"
      verify="✗"
      vmsg=""
      if bash "$TASKS_DIR/$task/verify.sh" "$scratch" "$scratch/answer.txt" >"$scratch/verify.log" 2>&1; then
        verify="✓"
      else
        vmsg=" $(head -c 80 "$scratch/verify.log")"
      fi
      [[ $rc -eq 124 ]] && vmsg=" TIMEOUT(${RUN_TIMEOUT}s)$vmsg"

      log_after=0
      [[ -f "$LOG" ]] && log_after="$(wc -l <"$LOG")"
      new_log=$((log_after - log_before))

      tool_errors="$(jq -s '[.[] | select(
          (.type=="tool_use" and ((.part.error // null) != null))
          or (.type=="error")
          or (has("error"))
        )] | length' "$scratch/run.out" 2>/dev/null || echo 0)"
      [[ -z "$tool_errors" ]] && tool_errors=0

      printf '| %s | %s | %s | %s | %s%s | %s | %s |\n' \
        "$task" "$cond" "$wall" "$rc" "$verify" "$vmsg" "$tool_errors" "$new_log" >>"$ROWS"
      echo "[$task/$cond#$rep] wall=${wall}s rc=$rc verify=$verify tool_errors=$tool_errors new_log=$new_log"
    done
  done
done

write_rows "$ROWS"
echo "rows written to $OUT"
