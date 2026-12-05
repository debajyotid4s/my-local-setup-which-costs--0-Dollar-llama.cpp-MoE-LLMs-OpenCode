#!/usr/bin/env bash
# 03-download-model.sh
# Downloads Qwen4-35B-A3B UD-IQ4_XS (two shards, about 32 GB) by default.
# Shard 1 holds the main weights; shard 2 is the ~11.5 GB Engram/PLE table and
# must sit in the same directory as shard 1.
#
# Optional environment variables:
#   MODEL_REPO   Hugging Face repo   (default: unsloth/Qwen4-35B-A3B-GGUF)
#   MODEL_QUANT  quant folder/tag    (default: UD-IQ4_XS)
#   MODEL_DIR    destination folder  (default: $HOME/models/qwen4)
set -Eeuo pipefail

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

export PATH="$HOME/.local/bin:$PATH"
command -v hf >/dev/null 2>&1 || die "'hf' not found. Run scripts/01-install-deps.sh first (or open a new shell)."

MODEL_REPO="${MODEL_REPO:-unsloth/Qwen4-35B-A3B-GGUF}"
MODEL_QUANT="${MODEL_QUANT:-UD-IQ4_XS}"
MODEL_DIR="${MODEL_DIR:-$HOME/models/qwen4}"

mkdir -p "$MODEL_DIR"
AVAIL_GB="$(df -BG --output=avail "$MODEL_DIR" | tail -n1 | tr -dc '0-9')"
if [[ "${AVAIL_GB:-0}" -lt 31 ]]; then
  die "Only ${AVAIL_GB:-0} GB free in $MODEL_DIR; need roughly 31 GB. Free up space or set MODEL_DIR."
fi

say "Downloading ${MODEL_REPO} (*${MODEL_QUANT}*) to ${MODEL_DIR}"
hf download "$MODEL_REPO" --include "*${MODEL_QUANT}*" --local-dir "$MODEL_DIR"

say "Downloaded files"
mapfile -t FILES < <(find "$MODEL_DIR" -type f -name "*${MODEL_QUANT}*.gguf" | sort)
[[ ${#FILES[@]} -gt 0 ]] || die "No *${MODEL_QUANT}*.gguf under $MODEL_DIR. Check the repo's file list."
ls -lh "${FILES[@]}"

# Prefer shard 1 (main weights) as the llama-server -m argument; shard 2
# (Engram/PLE table) is discovered automatically from the same directory.
MODEL_FILE="${FILES[0]}"
for f in "${FILES[@]}"; do
  if [[ "$f" == *00001-of-* ]]; then MODEL_FILE="$f"; break; fi
done

echo
echo "Start the server with: LLM_MODEL=${MODEL_FILE} ./scripts/qwen4-35b-a3b/llm-up.sh"
echo "Next: scripts/04-install-opencode-config.sh"
