#!/usr/bin/env bash
# t3: the answer must contain the planted maintenance window.
# $1 = scratch dir, $2 = answer file (final assistant text).
set -euo pipefail
[[ -f "$2" ]] || { echo "no answer file"; exit 1; }
grep -q "03:17" "$2" || { echo "no 03:17 in answer"; exit 1; }
grep -qE "2027-04-19|April 19(,)? 2027" "$2" || { echo "no 2027-04-19 in answer"; exit 1; }
