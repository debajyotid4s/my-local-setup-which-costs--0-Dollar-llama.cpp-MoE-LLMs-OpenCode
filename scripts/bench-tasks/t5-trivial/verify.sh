#!/usr/bin/env bash
# t5: trivial correctness. $1 = scratch dir (unused), $2 = answer file.
set -euo pipefail
[[ -f "$2" ]] || { echo "no answer file"; exit 1; }
grep -q '391' "$2"
