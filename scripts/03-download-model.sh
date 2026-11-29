#!/usr/bin/env bash
# 03-download-model.sh
# Downloads Ornith-1.5-35B-A3B IQ4_XS (about 19.3 GB) by default.
#
# Optional environment variables:
#   MODEL_REPO   Hugging Face repo   (default: bartowski/Ornith-1.5-35B-A3B-GGUF)
#   MODEL_QUANT  quant tag           (default: IQ4_XS)
#   MODEL_DIR    destination folder  (default: $HOME/models/ornith1.5)
set -Eeuo pipefail

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

export PATH="$HOME/.local/bin:$PATH"
command -v hf >/dev/null 2>&1 || die "'hf' not found. Run scripts/01-install-deps.sh first (or open a new shell)."

MODEL_REPO="${MODEL_REPO:-bartowski/Ornith-1.5-35B-A3B-GGUF}"
MODEL_QUANT="${MODEL_QUANT:-IQ4_XS}"
MODEL_DIR="${MODEL_DIR:-$HOME/models/ornith1.5}"

mkdir -p "$MODEL_DIR"
AVAIL_GB="$(df -BG --output=avail "$MODEL_DIR" | tail -n1 | tr -dc '0-9')"
if [[ "${AVAIL_GB:-0}" -lt 25 ]]; then
  die "Only ${AVAIL_GB:-0} GB free in $MODEL_DIR; need roughly 25 GB. Free up space or set MODEL_DIR."
fi

say "Downloading ${MODEL_REPO} (*${MODEL_QUANT}*) to ${MODEL_DIR}"
hf download "$MODEL_REPO" --include "*${MODEL_QUANT}*" --local-dir "$MODEL_DIR"

say "Downloaded files"
shopt -s nullglob
FILES=("$MODEL_DIR"/*"${MODEL_QUANT}"*.gguf)
[[ ${#FILES[@]} -gt 0 ]] || die "No *${MODEL_QUANT}*.gguf found in $MODEL_DIR. Check the repo's file list."
ls -lh "${FILES[@]}"

echo
echo "Start the server with: LLM_MODEL=${FILES[0]} ./scripts/ornith-1.5-35b-a3b/llm-up.sh"
echo "Next: scripts/04-install-opencode-config.sh"
