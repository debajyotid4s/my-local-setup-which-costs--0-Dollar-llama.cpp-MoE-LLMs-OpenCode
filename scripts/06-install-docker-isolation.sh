#!/usr/bin/env bash
# One-time privileged setup for isolated execution of untrusted code.
# Run from the repo root; it will prompt once for your sudo password.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WRAPPER=/usr/local/bin/opencode-isolated
SUDOERS=/etc/sudoers.d/opencode-isolated

command -v docker >/dev/null 2>&1 || { echo "docker CLI not found" >&2; exit 1; }
[[ -S /var/run/docker.sock ]] || { echo "Docker daemon socket missing; start it with: sudo systemctl start docker" >&2; exit 1; }

echo "Installing root-owned wrapper to $WRAPPER"
sudo install -o root -g root -m 755 "$ROOT/scripts/docker-isolated.sh" "$WRAPPER"

echo "Installing passwordless sudo rule for that exact wrapper only"
printf '%s\n' \
  "Cmnd_Alias OPENCODE_ISOLATED = $WRAPPER" \
  "$(id -un) ALL=(root) NOPASSWD: OPENCODE_ISOLATED" |
  sudo tee "$SUDOERS" >/dev/null
sudo chmod 440 "$SUDOERS"
sudo visudo -cf "$SUDOERS"

if ! sudo docker image inspect alpine:3.20 >/dev/null 2>&1; then
  echo "Pulling alpine:3.20"
  sudo docker pull alpine:3.20
fi

echo "Verifying isolation"
cd "$ROOT"
sudo -n "$WRAPPER" echo isolated-ok
echo "Done. Agent command: sudo -n $WRAPPER <command> [args...]"
