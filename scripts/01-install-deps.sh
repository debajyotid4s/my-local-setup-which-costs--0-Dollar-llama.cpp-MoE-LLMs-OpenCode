#!/usr/bin/env bash
# 01-install-deps.sh
# System packages, Hugging Face CLI, OpenCode, plus sanity checks for the NVIDIA driver and CUDA.
# Targets Debian/Ubuntu. The NVIDIA driver and a compatible CUDA toolkit must already be installed.
# CUDA 12.x is required for Volta (V100); CUDA 12.x or 13.x for Turing and newer.
# This script never installs CUDA for you.
#
# Optional environment variables:
#   SKIP_OPENCODE=1   do not install OpenCode
set -Eeuo pipefail

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33mWARN: %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

command -v apt-get >/dev/null 2>&1 || die "apt-get not found. This script targets Debian/Ubuntu; install the equivalent packages manually."

say "Installing build dependencies"
# A broken third-party repository must not abort setup before the packages are
# installed. Keep the existing package lists and let install report real errors.
if ! sudo apt-get update; then
  warn "apt-get update reported errors (often a third-party repo); continuing with existing package lists."
fi
sudo apt-get install -y build-essential cmake git curl wget pkg-config \
  libcurl4-openssl-dev python3 python3-pip pipx pciutils jq

say "Checking the NVIDIA driver and GPU"
command -v nvidia-smi >/dev/null 2>&1 || die "nvidia-smi not found. Install the NVIDIA driver first."
GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1 | xargs)"
GPU_DRIVER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -n1)"
echo "GPU: $GPU_NAME | Driver: $GPU_DRIVER"
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader

say "Checking the CUDA toolkit"
NVCC="$(command -v nvcc || true)"
if [[ -z "$NVCC" && -x /usr/local/cuda/bin/nvcc ]]; then
  NVCC=/usr/local/cuda/bin/nvcc
fi
[[ -n "$NVCC" ]] || die "nvcc not found. Install a CUDA toolkit and add its bin directory to PATH."
CUDA_MAJOR="$("$NVCC" --version | sed -n 's/.*release \([0-9]\+\)\..*/\1/p' | head -n1)"
echo "nvcc: $NVCC (CUDA major version: ${CUDA_MAJOR:-unknown})"

# CUDA compatibility: some CUDA 13 distributions dropped Volta (sm_70) support.
# If your GPU is Volta (V100, GV100, Titan V, TX2), use CUDA 12.x.
# For Turing (sm_75) and newer, CUDA 12.x or 13.x both work.
CUDA_OK=1
case "$GPU_NAME" in
  *V100*|*GV100*|*Titan*V*)
    # Volta (sm_70): CUDA 13 dropped offline support for this architecture.
    [[ "${CUDA_MAJOR:-0}" == "12" ]] || die "$GPU_NAME is Volta (sm_70) and needs CUDA 12.x; found CUDA ${CUDA_MAJOR:-unknown}."
    ;;
esac

if [[ "$CUDA_OK" -eq 1 ]]; then
  case "${CUDA_MAJOR:-0}" in
    12|13) echo "CUDA $CUDA_MAJOR: OK for this GPU." ;;
    *) die "CUDA ${CUDA_MAJOR:-unknown} is not supported. Install CUDA 12.x (Volta) or 12.x/13.x." ;;
  esac
fi

[[ "$CUDA_OK" -eq 1 ]] || warn "CUDA/GPU compatibility check failed. See above warnings."

say "Installing the Hugging Face CLI (via pipx)"
pipx ensurepath >/dev/null 2>&1 || true
export PATH="$HOME/.local/bin:$PATH"
if command -v hf >/dev/null 2>&1; then
  echo "hf already installed: $(command -v hf)"
else
  pipx install "huggingface_hub[cli]" || pipx install huggingface_hub
fi
command -v hf >/dev/null 2>&1 || warn "'hf' not on PATH yet. Open a new shell (or run: export PATH=\"\$HOME/.local/bin:\$PATH\")."

if [[ "${SKIP_OPENCODE:-0}" != "1" ]]; then
  say "Installing OpenCode"
  if command -v opencode >/dev/null 2>&1; then
    OPENCODE_VERSION="$(opencode --version 2>/dev/null || true)"
    OPENCODE_MAJOR="$(printf '%s' "$OPENCODE_VERSION" | sed -E 's/^v?([0-9]+).*/\1/')"
    if [[ "$OPENCODE_MAJOR" =~ ^[0-9]+$ ]] && (( OPENCODE_MAJOR < 2 )); then
      die "OpenCode ${OPENCODE_VERSION} is too old; this bundle needs 2.x. Remove it and rerun, or install 2.x from opencode.ai."
    fi
    echo "opencode already installed: ${OPENCODE_VERSION:-version unknown}"
  else
    # Official install script from opencode.ai/docs (installs the current release).
    curl -fsSL https://opencode.ai/install | bash
  fi
  warn "This bundle targets OpenCode 2 (v2.3.0 or newer). Check with: opencode --version"
fi

say "Done"
echo "Next: scripts/02-build-llama-cpp.sh"
