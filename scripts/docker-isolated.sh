#!/usr/bin/env bash
# Root-side executor for untrusted code. Installed as
# /usr/local/bin/opencode-isolated by 06-install-docker-isolation.sh.
# Called as: sudo -n /usr/local/bin/opencode-isolated <command> [args...]
set -Eeuo pipefail

if [[ $# -eq 0 ]]; then
  echo "usage: opencode-isolated <command> [args...]" >&2
  exit 2
fi

IMAGE="${ISOLATED_IMAGE:-alpine:3.20}"
WORKDIR="$(pwd -P)"

exec docker run --rm --network none \
  -v "$WORKDIR":/workspace:ro \
  -w /workspace \
  "$IMAGE" "$@"
