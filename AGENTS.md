# Repository guide for agents and contributors

This repo installs and configures a local coding agent: llama.cpp + Qwen4-35B-A3B (UD-IQ4_XS, 256K context) + OpenCode,
with an adaptive-reasoning controller and file-based memory. The full design is in
[`docs/spec.md`](docs/spec.md); status is tracked in [`docs/setup-phases.md`](docs/setup-phases.md).

## Invariants

- **One model, two lanes.** No second model. `LLM_PARALLEL=2` is the default (ADR-025): one `--kv-unified` pool of
  `LLM_CTX + LLM_SIDE_CTX`, each slot capped at `LLM_CTX`, `--no-cache-idle-slots`. Slot 0 is the main session; the
  adaptive-reasoning slot router pins subagents, titles and generate calls to slots 1..N-1, and `deliberate` pins there
  too (ADR-013). `LLM_PARALLEL=1` restores the single slot.
- **Adaptive reasoning owns thinking.** FAST/L0/L1/L2 tiers, the upgrade gates and the `effort:` override live in
  `config/plugins/adaptive-reasoning/`. The launcher's `--reasoning-budget` is only the `LLM_REASONING_BUDGET`
  fallback for requests the plugin never rewrites (ADR-023); do not use it to set per-request budgets.
- **Compaction is safe-point only.** `compaction.auto: false`; `deferred-compaction` decides.
- **Memory is files.** `HANDOFF.md` is rewritten at handoff (≤60 lines); `SCRATCH.md` is append-only.
- **No new components** outside the stack in `docs/spec.md` until a phase evaluation names a need.

## Commands

```bash
cd tools/wakeupdas && go build -o wakeupdas . && install wakeupdas ~/.local/bin/   # the only CLI (Go, stdlib)
wakeupdas check                  # preflight; `wakeupdas install` runs only the failing steps
wakeupdas deps                   # apt packages, hf CLI, OpenCode
wakeupdas build                  # llama.cpp; detects the compute capability, refuses mismatched CUDA
wakeupdas download               # defaults: unsloth/Qwen4-35B-A3B-GGUF UD-IQ4_XS
wakeupdas deploy [--fresh]       # config/ -> ~/.config/opencode (--fresh: delete shipped files first)
wakeupdas init /path/to/project
wakeupdas isolation              # optional, prompts for sudo
wakeupdas up                     # fresh config deploy, then start; dedicated terminal (`--print`: plan only, `--no-deploy`: keep config)
wakeupdas stop                   # never Ctrl+C
```

Every launcher knob is an `LLM_*` env var; see the README table. There are no shell scripts: the Go CLI replaced
them (ADR-026), and plugins stay TypeScript.

## Where things live

| Path | Purpose |
|---|---|
| `config/opencode.json` | Provider, permissions, MCP servers, compaction settings |
| `config/AGENTS.global.md` | Global completion protocol, deployed as `~/.config/opencode/AGENTS.md` |
| `config/plugins/deferred-compaction/` | Safe-point compaction controller |
| `config/plugins/adaptive-reasoning/` | Policy classifier, per-turn gates, loop guard, abort watchdog, tests |
| `config/plugins/deliberate/` | Parallel multi-path reasoning tool (opt-in install) |
| `config/plugins/decision-gate/` | Ask-protocol reminder, read-before-edit ledger (opt-in install) |
| `config/commands/plan.md`, `verify.md`, `config/project-templates/PLAN.md` | Working loop: plan ledger, `/plan`, `/verify` |
| `config/plugins/session-control/` | `/stop` command (opt-in install) |
| `config/project-templates/` | Project `AGENTS.md`, `HANDOFF.md`, `opencode.json` skeletons |
| `docs/` | Spec, architecture, decisions, phase checklist |
| `tools/wakeupdas/` | Go CLI: install, build, download, deploy, project init, isolation, launch, benchmarks |
| `scripts/bench-tasks/` | Benchmark task fixtures (prompts, seed code, Python checkers) |

## Testing

```bash
cd config/plugins/adaptive-reasoning
npx -y tsx reasoning-policy.test.ts
npx -y tsx reasoning-loop-guard.test.ts
npx -y tsx adaptive-reasoning.test.ts
npx -y tsx slot-router.test.ts
cd ../deferred-compaction && npx -y tsx state.test.ts && npx -y tsx plugin.test.ts
cd ../deliberate && npx -y tsx deliberate.test.ts
cd ../decision-gate && npx -y tsx decision-gate.test.ts
cd ../../tools/wakeupdas && go test ./...
```

After a design change, update
`docs/decisions.md`; after a phase check passes, update `docs/setup-phases.md`.
