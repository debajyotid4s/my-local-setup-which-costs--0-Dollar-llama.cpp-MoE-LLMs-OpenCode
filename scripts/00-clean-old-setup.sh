#!/usr/bin/env bash
# 00-clean-old-setup.sh: retire a previous OpenCode + llama.cpp + Ornith setup before installing this one.
#
#   ./00-clean-old-setup.sh                        dry run: lists what it would move (default, changes nothing)
#   ./00-clean-old-setup.sh --apply                moves the items into ~/old-setup-archive-<time>/
#   options:
#     --llama keep|build|all   keep ~/llama.cpp (default), move only its build/ folder, or move all of it
#     --keep-auth              leave OpenCode's auth.json in place (provider logins) after moving the data dir
#     --system                 also remove the root-owned docker wrapper and its sudoers rule (asks for sudo)
#
# Safety rules (all enforced in code):
#   * Nothing is deleted. Items are MOVED into the archive; you remove the archive yourself when sure.
#   * Model files are never touched. A path is skipped if it contains any *.gguf file or contains the
#     model directory (default ~/models/ornith1.5, or the folder of $LLM_MODEL). ~/models and the
#     Hugging Face cache are not on the list at all.
#   * Programs are not touched: the opencode binary, apt packages, pipx/hf, CUDA.
#   * It refuses to run --apply while opencode is running; it stops llama-server gracefully first.
#   * Shell rc files, systemd units and per-project files are only REPORTED, never edited.
set -Eeuo pipefail

APPLY=0; LLAMA=keep; KEEP_AUTH=0; SYSTEM=0
while (( $# )); do
  case "$1" in
    --apply) APPLY=1 ;;
    --keep-auth) KEEP_AUTH=1 ;;
    --system) SYSTEM=1 ;;
    --llama) shift; LLAMA="${1:-}" ;;
    -h|--help) sed -n 2,20p "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done
case "$LLAMA" in keep|build|all) ;; *) echo "--llama must be keep, build or all" >&2; exit 1 ;; esac

STAMP="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="$HOME/old-setup-archive-$STAMP"
LLAMA_DIR="${LLAMA_DIR:-$HOME/llama.cpp}"
MODEL_FILE="${LLM_MODEL:-$HOME/models/ornith1.5/Ornith-1.5-35B-A3B-IQ4_XS.gguf}"
MODEL_DIR="${MODEL_DIR:-$(dirname "$MODEL_FILE")}"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"

say() { printf '%s\n' "$*"; }
real() { readlink -f -- "$1" 2>/dev/null || printf '%s' "$1"; }

# True when moving $1 could take model files with it.
holds_models() {
  local path="$1" rp rm
  rp="$(real "$path")"; rm="$(real "$MODEL_DIR")"
  [[ "$rm" == "$rp" || "$rm" == "$rp"/* ]] && return 0
  [[ -n "$(find "$path" -name '*.gguf' -print -quit 2>/dev/null)" ]] && return 0
  return 1
}

show_models() {
  local found=0 f
  say "Model files in $MODEL_DIR:"
  for f in "$MODEL_DIR"/*.gguf; do
    [[ -e "$f" ]] || continue
    found=1
    say "  $(du -h -- "$f" | cut -f1)  $f"
  done
  (( found )) || say "  (none found: check MODEL_DIR / LLM_MODEL before doing anything)"
}

declare -a LABELS=() PATHS=()
add() { # label path
  [[ -e "$2" || -L "$2" ]] || return 0
  LABELS+=("$1"); PATHS+=("$2")
}

add opencode-config "$CONFIG_HOME/opencode"
add opencode-data   "$DATA_HOME/opencode"
add opencode-state  "$STATE_HOME/opencode"
add opencode-cache  "$CACHE_HOME/opencode"
for f in "$HOME"/llm-server.log "$HOME"/llm-server.log.*; do add llm-log "$f"; done
case "$LLAMA" in
  build) add llama-build "$LLAMA_DIR/build" ;;
  all)   add llama-all   "$LLAMA_DIR" ;;
esac

say "== Plan ($( ((APPLY)) && echo APPLY || echo 'DRY RUN, nothing changes' ))"
show_models
say
if (( ${#PATHS[@]} == 0 )); then say "No old user-level setup files found."; fi
for i in "${!PATHS[@]}"; do
  p="${PATHS[$i]}"
  size="$(du -sh -- "$p" 2>/dev/null | cut -f1)"
  if holds_models "$p"; then
    say "SKIP  ${LABELS[$i]}: $p  (contains model files; never moved)"
  else
    say "MOVE  ${LABELS[$i]}: $p  ($size) -> $ARCHIVE/${LABELS[$i]}"
  fi
done
if [[ "$LLAMA" == keep && -d "$LLAMA_DIR" ]]; then
  say "KEEP  llama.cpp: $LLAMA_DIR  (use --llama build or --llama all to retire it)"
  if [[ -d "$LLAMA_DIR/.git" ]] && [[ -n "$(git -C "$LLAMA_DIR" status --short 2>/dev/null | head -n 1)" ]]; then
    say "      note: it has uncommitted changes; --llama all would archive them"
  fi
fi
if (( SYSTEM )); then
  for f in /usr/local/bin/opencode-isolated /etc/sudoers.d/opencode-isolated; do
    [[ -e "$f" ]] && say "SUDO  remove $f (copy kept in the archive)"
  done
fi

say
say "== Only reported, never edited"
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  [[ -r "$rc" ]] && grep -n -E 'LLM_|LLAMA|opencode|OPENCODE' "$rc" 2>/dev/null | sed "s|^|  $rc:|" || true
done
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user list-units --all --no-legend 2>/dev/null | grep -i -E 'llm|llama|opencode' | sed 's/^/  user unit: /' || true
fi
say "  per-project leftovers (remove by hand if you want a clean slate): <project>/opencode.json,"
say "  <project>/.opencode/, <project>/.agent/. 05-init-project.sh keeps files that already exist."

if (( ! APPLY )); then
  say
  say "Dry run only. Re-run with --apply to move the items above."
  exit 0
fi

# ───────────── apply ─────────────
if pgrep -x opencode >/dev/null 2>&1; then
  say "opencode is running. Quit it (including the VS Code extension's terminal) and run again." >&2
  exit 1
fi

if pgrep -x llama-server >/dev/null 2>&1; then
  say "Stopping llama-server (graceful) ..."
  pkill -TERM -x llama-server || true
  waited=0
  while pgrep -x llama-server >/dev/null 2>&1 && (( waited < 30 )); do sleep 1; waited=$(( waited + 1 )); done
  if pgrep -x llama-server >/dev/null 2>&1; then
    say "llama-server did not exit within 30 s. Stop it yourself (llm-stop.sh --force) and run again." >&2
    exit 1
  fi
fi

mkdir -p "$ARCHIVE"
moved=0
for i in "${!PATHS[@]}"; do
  p="${PATHS[$i]}"
  if holds_models "$p"; then continue; fi
  mv -- "$p" "$ARCHIVE/${LABELS[$i]}"
  say "moved $p"
  moved=$(( moved + 1 ))
done

if (( KEEP_AUTH )) && [[ -f "$ARCHIVE/opencode-data/auth.json" ]]; then
  mkdir -p "$DATA_HOME/opencode"
  cp -a "$ARCHIVE/opencode-data/auth.json" "$DATA_HOME/opencode/auth.json"
  say "kept auth.json in place (also copied in the archive)"
fi

if (( SYSTEM )); then
  mkdir -p "$ARCHIVE/system"
  for f in /usr/local/bin/opencode-isolated /etc/sudoers.d/opencode-isolated; do
    if [[ -e "$f" ]]; then
      sudo cp -a "$f" "$ARCHIVE/system/" && sudo rm -f "$f" && say "removed $f"
    fi
  done
fi

say
say "Done: $moved item(s) moved to $ARCHIVE"
say "The archive may contain provider logins (auth.json) and old sessions."
say "When you are sure you do not need it:  rm -rf '$ARCHIVE'   (this script never does that for you)"
say
show_models
