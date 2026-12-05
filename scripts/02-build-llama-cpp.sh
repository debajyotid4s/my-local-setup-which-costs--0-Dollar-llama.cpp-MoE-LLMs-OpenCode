#!/usr/bin/env bash
# 02-build-llama-cpp.sh
# Builds llama.cpp from source for your NVIDIA GPU.
#
# The GPU compute capability is detected from nvidia-smi; override it when needed:
#   RTX 20xx=75, RTX 30xx=86, RTX 40xx=89, V100=70, GTX 10xx=61
#   CMAKE_CUDA_ARCHITECTURES=86 ./scripts/02-build-llama-cpp.sh
#
# Optional environment variables:
#   LLAMA_DIR   where to clone/build   (default: $HOME/llama.cpp)
#   LLAMA_REF   tag or commit to pin   (default: current default branch)
#   CMAKE_CUDA_ARCHITECTURES  GPU arch (default: detected, else 70)
set -Eeuo pipefail

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33mWARN: %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

LLAMA_DIR="${LLAMA_DIR:-$HOME/llama.cpp}"
LLAMA_REF="${LLAMA_REF:-}"
if [[ -n "${CMAKE_CUDA_ARCHITECTURES:-}" ]]; then
  ARCH="$CMAKE_CUDA_ARCHITECTURES"
else
  DETECTED_ARCH="$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -n1 | tr -d '. ')"
  ARCH="${DETECTED_ARCH:-70}"
  [[ -n "$DETECTED_ARCH" ]] || warn "Could not detect compute capability; defaulting to 70 (V100). Set CMAKE_CUDA_ARCHITECTURES to override."
fi

NVCC="$(command -v nvcc || true)"
if [[ -z "$NVCC" && -x /usr/local/cuda/bin/nvcc ]]; then
  NVCC=/usr/local/cuda/bin/nvcc
fi
[[ -n "$NVCC" ]] || die "nvcc not found. Install a CUDA toolkit and add its bin directory to PATH."
CUDA_MAJOR="$("$NVCC" --version | sed -n 's/.*release \([0-9]\+\)\..*/\1/p' | head -n1)"
[[ "${CUDA_MAJOR:-0}" =~ ^[0-9]+$ ]] || die "Could not read the CUDA version from nvcc."
(( CUDA_MAJOR >= 12 )) || die "CUDA ${CUDA_MAJOR} found; CUDA 12 or newer is required."
if [[ "$ARCH" == "70" && "$CUDA_MAJOR" != "12" ]]; then
  die "Volta (sm_70) needs CUDA 12.x; CUDA ${CUDA_MAJOR} is installed. Install CUDA 12.x, or set CMAKE_CUDA_ARCHITECTURES for a newer GPU."
fi
export CUDACXX="$NVCC"

say "Fetching llama.cpp into $LLAMA_DIR"
if [[ -d "$LLAMA_DIR/.git" ]]; then
  git -C "$LLAMA_DIR" fetch --tags origin
  git -C "$LLAMA_DIR" pull --ff-only || warn "Could not fast-forward (detached HEAD or local changes?). Building what is checked out."
else
  git clone https://github.com/ggml-org/llama.cpp "$LLAMA_DIR"
fi
if [[ -n "$LLAMA_REF" ]]; then
  git -C "$LLAMA_DIR" checkout "$LLAMA_REF"
fi
echo "Building commit: $(git -C "$LLAMA_DIR" rev-parse --short HEAD)"

say "Configuring (CUDA on, architecture ${ARCH})"
cmake -S "$LLAMA_DIR" -B "$LLAMA_DIR/build" \
  -DGGML_CUDA=ON \
  -DCMAKE_CUDA_ARCHITECTURES="$ARCH" \
  -DGGML_CUDA_FORCE_MMQ=ON \
  -DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0" \
  -DLLAMA_CURL=ON \
  -DCMAKE_BUILD_TYPE=Release

say "Compiling (this can take several minutes)"
cmake --build "$LLAMA_DIR/build" -j"$(nproc)" --target llama-server llama-cli llama-bench

SERVER="$LLAMA_DIR/build/bin/llama-server"
[[ -x "$SERVER" ]] || die "Build finished but $SERVER is missing."

say "Build OK. Flags available in this build:"
HELP="$("$SERVER" --help 2>&1 || true)"
for f in --n-cpu-moe --fit --flash-attn --jinja --ctx-checkpoints \
         --checkpoint-min-step --checkpoint-every-n-tokens \
         --reasoning-budget --chat-template-kwargs; do
  if grep -q -- "$f" <<<"$HELP"; then
    printf '  [x] %s\n' "$f"
  else
    printf '  [ ] %s   (not in this build)\n' "$f"
  fi
done
echo
echo "Next: scripts/03-download-model.sh"
