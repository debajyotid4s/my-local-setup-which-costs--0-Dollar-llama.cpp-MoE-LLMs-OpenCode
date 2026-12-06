#!/usr/bin/env bash
# Hidden reference tests for t2; run against the scratch dir ($1).
set -euo pipefail
python3 "$(dirname "$0")/verify_slugify.py" "$1"
