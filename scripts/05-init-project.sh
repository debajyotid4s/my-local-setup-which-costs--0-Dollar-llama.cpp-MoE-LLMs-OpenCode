#!/usr/bin/env bash
# 05-init-project.sh /path/to/project
# Prepares a project for the "no re-teaching" workflow:
#   .agent/HANDOFF.md   long-term memory, auto-loaded on every request (keep it short and stable)
#   .agent/SCRATCH.md   working journal, NOT auto-loaded (append-only)
#   .agent/PLAN.md      task ledger written by /plan, updated by /verify (NOT auto-loaded)
#   opencode.json       project config that loads .agent/HANDOFF.md via "instructions"
#   AGENTS.md           skeleton (only if the project has none; run /init in OpenCode afterwards)
# Existing files are never overwritten.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$ROOT/config/project-templates"
PROJECT="${1:-}"

if [[ -z "$PROJECT" ]]; then
  echo "Usage: $0 /path/to/project" >&2
  exit 1
fi
mkdir -p "$PROJECT"
PROJECT="$(cd "$PROJECT" && pwd)"

mkdir -p "$PROJECT/.agent"

if [[ -f "$PROJECT/.agent/HANDOFF.md" ]]; then
  echo "kept existing .agent/HANDOFF.md"
else
  cp "$T/HANDOFF.md" "$PROJECT/.agent/HANDOFF.md"
  echo "created .agent/HANDOFF.md"
fi

if [[ -f "$PROJECT/.agent/SCRATCH.md" ]]; then
  echo "kept existing .agent/SCRATCH.md"
else
  : > "$PROJECT/.agent/SCRATCH.md"
  echo "created .agent/SCRATCH.md"
fi

if [[ -f "$PROJECT/.agent/PLAN.md" ]]; then
  echo "kept existing .agent/PLAN.md"
else
  cp "$T/PLAN.md" "$PROJECT/.agent/PLAN.md"
  echo "created .agent/PLAN.md (task ledger for /plan and /verify; NOT auto-loaded)"
fi

if [[ -f "$PROJECT/opencode.json" ]]; then
  echo
  echo "NOTE: $PROJECT/opencode.json already exists. Merge this key into it yourself:"
  echo '  "instructions": [".agent/HANDOFF.md"]'
else
  cp "$T/opencode.project.json" "$PROJECT/opencode.json"
  echo "created opencode.json"
fi

if [[ -f "$PROJECT/AGENTS.md" ]]; then
  echo "kept existing AGENTS.md"
else
  cp "$T/AGENTS.project.md" "$PROJECT/AGENTS.md"
  echo "created AGENTS.md skeleton (fill it in, or run /init in OpenCode to improve it)"
fi

# Read-only reviewer agent. Create once; never overwrite a project's own edits.
mkdir -p "$PROJECT/.opencode/agents"
if [[ -f "$PROJECT/.opencode/agents/reviewer.md" ]]; then
  echo "kept existing reviewer agent"
else
  cat > "$PROJECT/.opencode/agents/reviewer.md" <<'EOF'
---
description: Read-only reviewer for changed files, tests, and edge cases
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
---

You are a code reviewer with read-only access.

1. Read the files changed in this task (use the diff or list from the main agent).
2. Check for logic errors, unhandled edge cases, missing error handling.
3. Check that tests exist for the changed behaviour.
4. Check that the change is consistent with the existing architecture.
5. Report findings clearly: what is wrong, where, and why it matters.

Do not edit files. Do not run commands. Do not approve work that has untested failure paths.
EOF
  echo "created .opencode/agents/reviewer.md"
fi

# Keep the agent's memory files out of git without touching tracked files (local-only exclude).
if [[ -d "$PROJECT/.git" ]]; then
  EXCL="$PROJECT/.git/info/exclude"
  mkdir -p "$(dirname "$EXCL")"
  touch "$EXCL"
  if ! grep -qx '.agent/' "$EXCL"; then
    echo '.agent/' >> "$EXCL"
    echo "added .agent/ to .git/info/exclude"
  fi
fi

echo
echo "Project ready: $PROJECT"
echo "Start the model server (scripts/<model>/llm-up.sh), then run 'opencode' inside the project."
