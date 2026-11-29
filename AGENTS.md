# Repository guide for agents and contributors

This repo installs and configures a local coding agent: llama.cpp + Ornith-1.5-35B-A3B + OpenCode,
with an adaptive-reasoning controller and file-based memory. The full design is in
[`docs/spec.md`](docs/spec.md); status is tracked in [`docs/setup-phases.md`](docs/setup-phases.md).

## Invariants

- **One model, one slot.** No second model and no parallel agents; `--parallel 1` is deliberate.
- **Adaptive reasoning owns thinking.** FAST/NORMAL/DEEP policies and the two upgrade gates live in
  `config/plugins/adaptive-reasoning/`. Do not also set `--reasoning-budget` in the launcher.
- **Compaction is safe-point only.** `compaction.auto: false`; `deferred-compaction` decides.
- **Memory is files.** `HANDOFF.md` is rewritten at handoff (≤60 lines); `SCRATCH.md` is append-only.
- **No new components** outside the stack in `docs/spec.md` until a phase evaluation names a need.

## Commands

```bash
./scripts/01-install-deps.sh
./scripts/02-build-llama-cpp.sh
./scripts/03-download-model.sh                 # defaults: bartowski/Ornith IQ4_XS
./scripts/04-install-opencode-config.sh
./scripts/05-init-project.sh /path/to/project
./scripts/06-install-docker-isolation.sh       # optional, prompts for sudo
./scripts/ornith-1.5-35b-a3b/llm-up.sh         # start, dedicated terminal
./scripts/ornith-1.5-35b-a3b/llm-stop.sh       # never Ctrl+C
```

Every launcher knob is an env var; see the README table. `02` detects the GPU compute capability
and refuses mismatched CUDA versions.

## Where things live

| Path | Purpose |
|---|---|
| `config/opencode.json` | Provider, permissions, MCP servers, compaction settings |
| `config/AGENTS.global.md` | Global completion protocol, deployed as `~/.config/opencode/AGENTS.md` |
| `config/plugins/deferred-compaction/` | Safe-point compaction controller |
| `config/plugins/adaptive-reasoning/` | Policy classifier, upgrade gates, loop guard, tests |
| `config/project-templates/` | Project `AGENTS.md`, `HANDOFF.md`, `opencode.json` skeletons |
| `docs/` | Spec, architecture, decisions, phase checklist |
| `scripts/` | Install, build, download, config, project init, Docker isolation, launch |

## Testing

```bash
cd config/plugins/adaptive-reasoning
npx -y tsx reasoning-policy.test.ts
npx -y tsx reasoning-loop-guard.test.ts
npx -y tsx adaptive-reasoning.test.ts
```

`deferred-compaction` tests are documented in its README. After a design change, update
`docs/decisions.md`; after a phase check passes, update `docs/setup-phases.md`.
