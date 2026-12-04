#!/usr/bin/env bash
# 04-install-opencode-config.sh
# Installs the global OpenCode files into ~/.config/opencode (or $XDG_CONFIG_HOME/opencode):
#   opencode.json                   provider (llama.cpp), compaction, agent sampling
#   AGENTS.md                       global working rules for the local model
#   commands/handoff.md             the /handoff command
#   plugins/deferred-compaction/    V2 safe-point compaction controller
#   plugins/adaptive-reasoning/     per-turn reasoning policy, abort watchdog
#   commands/plan.md, verify.md     the /plan and /verify commands
#   (opt-in, OPENCODE_EXTRAS=1) plugins/deliberate, decision-gate, session-control
# Existing files that differ are backed up as <file>.bak.<timestamp>.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
STAMP="$(date +%Y%m%d-%H%M%S)"

die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

install_file() {
  local src="$1" dst="$2"
  [[ -f "$src" ]] || die "Missing source file: $src"
  mkdir -p "$(dirname "$dst")"
  if [[ -f "$dst" ]] && ! cmp -s "$src" "$dst"; then
    cp -a "$dst" "$dst.bak.$STAMP"
    echo "  backed up existing file -> $dst.bak.$STAMP"
  fi
  install -m 644 "$src" "$dst"
  echo "  installed $dst"
}

command -v python3 >/dev/null 2>&1 || die "python3 is required to validate the JSON."
python3 -m json.tool "$ROOT/config/opencode.json" >/dev/null || die "config/opencode.json is not valid JSON."

echo "Installing OpenCode files into $CFG"
install_file "$ROOT/config/opencode.json"                  "$CFG/opencode.json"
install_file "$ROOT/config/AGENTS.global.md"               "$CFG/AGENTS.md"
install_file "$ROOT/config/commands/handoff.md"            "$CFG/commands/handoff.md"
install_file "$ROOT/config/commands/plan.md"               "$CFG/commands/plan.md"
install_file "$ROOT/config/commands/verify.md"             "$CFG/commands/verify.md"
install_file "$ROOT/config/plugins/deferred-compaction/index.ts" "$CFG/plugins/deferred-compaction/index.ts"
install_file "$ROOT/config/plugins/deferred-compaction/plugin.ts" "$CFG/plugins/deferred-compaction/plugin.ts"
install_file "$ROOT/config/plugins/deferred-compaction/state.ts" "$CFG/plugins/deferred-compaction/state.ts"
install_file "$ROOT/config/plugins/adaptive-reasoning/index.ts" "$CFG/plugins/adaptive-reasoning/index.ts"
install_file "$ROOT/config/plugins/adaptive-reasoning/adaptive-reasoning.ts" "$CFG/plugins/adaptive-reasoning/adaptive-reasoning.ts"
install_file "$ROOT/config/plugins/adaptive-reasoning/reasoning-policy.ts" "$CFG/plugins/adaptive-reasoning/reasoning-policy.ts"
install_file "$ROOT/config/plugins/adaptive-reasoning/reasoning-loop-guard.ts" "$CFG/plugins/adaptive-reasoning/reasoning-loop-guard.ts"

# Optional plugins, OFF unless asked for: OPENCODE_EXTRAS=1 ./04-install-opencode-config.sh
# (deliberate needs LLM_PARALLEL>1; see README and ADR-013/014 for what they are and are not proven to do).
EXTRAS=""
[[ "${OPENCODE_EXTRAS:-0}" == "1" ]] && EXTRAS="deliberate decision-gate session-control"
for plugin in $EXTRAS; do
  for f in "$ROOT/config/plugins/$plugin/"*; do
    case "$f" in *.test.ts) continue ;; esac
    [[ -f "$f" ]] && install_file "$f" "$CFG/plugins/$plugin/$(basename "$f")"
  done
done

# The V1 plugin used the old @opencode-ai/plugin API and cannot load in V2.
# Keep it as a backup instead of leaving a broken file in the plugin directory.
if [[ -f "$CFG/plugins/better-compaction.ts" ]]; then
  mv "$CFG/plugins/better-compaction.ts" "$CFG/plugins/better-compaction.ts.v1.bak.$STAMP"
  echo "  retired V1 plugin -> $CFG/plugins/better-compaction.ts.v1.bak.$STAMP"
fi

# V2 plugins import from @opencode/plugin, not @opencode-ai/plugin.
# Keep the SDK on the same minor as the installed CLI (opencode --version).
PLUGIN_VERSION="2.4.2"
INSTALLED_VERSION=""
if [[ -f "$CFG/node_modules/@opencode/plugin/package.json" ]]; then
  INSTALLED_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' \
    "$CFG/node_modules/@opencode/plugin/package.json" 2>/dev/null || true)"
fi
if [[ "$INSTALLED_VERSION" != "$PLUGIN_VERSION" ]]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Installing @opencode/plugin@$PLUGIN_VERSION into $CFG ..."
    ( cd "$CFG" && npm install --no-fund --no-audit --save "@opencode/plugin@$PLUGIN_VERSION" )
  else
    echo "WARN: @opencode/plugin is missing or outdated and npm is unavailable." >&2
    echo "      Install it manually: cd $CFG && npm install @opencode/plugin@$PLUGIN_VERSION" >&2
  fi
fi

echo
echo "Done. Next: start the server (scripts/<model>/llm-up.sh), then initialise each project with"
echo "scripts/05-init-project.sh /path/to/project"
