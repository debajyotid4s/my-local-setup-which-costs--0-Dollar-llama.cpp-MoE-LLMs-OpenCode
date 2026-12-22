# Homelab Agentic Coding System

A local coding agent on one NVIDIA GPU that aims to work inside the way Claude Code does. `llama-server` (llama.cpp)
serves **Qwen4-35B-A3B UD-IQ4_XS** at 256K context. OpenCode runs the agent loop, and a small TypeScript plugin stack
controls how much the model thinks, when the context compacts, and what it must never forget. One Go binary,
`wakeupdas`, installs, deploys and runs all of it. There are no API keys, no cloud inference and no vector database.

- **One model, two lanes.** Slot 0 holds the main session. Subagents, titles and `/btw` run on slot 1, so they never
  evict the main session's prompt cache.
- **Adaptive reasoning.** Each prompt gets a thinking tier (FAST / L0 / L1 / L2). Tool failures can raise the tier
  mid-turn, and `/quick`, `/think` and `/deep` override it.
- **Context that stays true.** Compaction runs only at a safe point, at 87.5% of the window. The original goal and
  your requests are kept word for word in a task ledger that survives every compaction. A goal reminder comes back
  every 32K tokens, and reasoning from earlier turns is dropped so it cannot steer new ones.
- **Claude Code-style workflow.** `/btw` side questions, background shells for long commands, `/plan` → work →
  `/verify`, read-only `researcher` and `reviewer` subagents, and file-based memory.
- **Tools.** Shell, files and git, behind permission rules. MCP servers: Context7, Playwright, Serena, arXiv, Hugging
  Face and GitHub (read-only). Optional Docker isolation for untrusted code.

How it compares with Claude Code, area by area: [`docs/claude-code-comparison.md`](docs/claude-code-comparison.md).

## Requirements

| Item | Minimum | Notes |
|---|---|---|
| GPU | 16 GB VRAM | Developed on a Tesla V100-SXM2 16GB (sm_70) |
| System RAM | 16 GB | 32 GB is comfortable; MoE experts live in host RAM |
| OS | Debian / Ubuntu | `wakeupdas deps` uses `apt-get` |
| CUDA | 12.x | Volta needs 12.x; newer GPUs accept 12.x or 13.x |
| Disk | ~35 GB free | The model is ~32 GB in two GGUF shards |
| Go | 1.24+ | Builds the CLI (standard library only) |
| Docker | Optional | Isolated execution and the server image |

The NVIDIA driver and CUDA toolkit must already be installed; `wakeupdas` never installs CUDA.

## Quick start

```bash
git clone https://github.com/debajyotid4s/my-local-setup-which-costs--0-Dollar-llama.cpp-MoE-LLMs-OpenCode.git homelab-agentic
cd homelab-agentic
(cd tools/wakeupdas && go build -o wakeupdas . && install -m755 wakeupdas ~/.local/bin/)

wakeupdas install              # deps → build → download → deploy, only the steps whose checks fail
wakeupdas init ~/code/myproject
wakeupdas up                   # fresh OpenCode config, then start the model
```

Then, in another terminal:

```bash
cd ~/code/myproject && opencode
```

`build` reads the compute capability from `nvidia-smi` (override with `CMAKE_CUDA_ARCHITECTURES=86`). `download`
fetches `unsloth/Qwen4-35B-A3B-GGUF`, quant `UD-IQ4_XS`; override with `MODEL_REPO`, `MODEL_QUANT` or `MODEL_DIR`.

## wakeupdas

`tools/wakeupdas` is the whole toolchain (ADR-026). Run it with no arguments for the menu.

| Command | What it does |
|---|---|
| `up` | Reinstalls the OpenCode config from the repo, checks everything, fixes what is missing, starts llama-server, and shows warnings and errors only |
| `stop` | Graceful stop from any terminal; saves slot 0 so the next `up` restores the session's cache |
| `status [-w]` | Health, model, context, slot activity and prefill progress, OpenCode wiring, VRAM (`-w` keeps it live) |
| `cancel` | Drops client connections so the server aborts a stuck request |
| `check [--json]` | Preflight: model shards, llama.cpp build, GPU/CUDA, deps, config drift, port. Exits 1 on failure |
| `install [--dry-run]` | Runs only the setup steps whose checks fail |
| `deps` / `build` / `download` | Packages and OpenCode, the llama.cpp build, the model |
| `deploy [--fresh]` | Copies `config/` to `~/.config/opencode/`; `--fresh` deletes the shipped files first |
| `init <project>` | Adds `AGENTS.md`, `.agent/`, a project `opencode.json` and the reviewer agent; never overwrites |
| `clean [--apply]` | Archives an old setup (dry run by default; never touches a folder holding a `.gguf`) |
| `isolation` | One-time install of the Docker sandbox wrapper (asks for sudo) |
| `bench context\|agents\|parallel` | Benchmarks; long, run them in the background |
| `diagnose-cancel` | Shows whether a client disconnect frees the slot |

### What `up` does on every start

`up` always runs what the repo holds. After a `git pull` or a local edit, run `wakeupdas up` and nothing else.

1. **Fresh CLI.** If any CLI source in `tools/wakeupdas` is newer than the running binary and `go` is installed, it
   rebuilds itself in place and re-executes with the same arguments. Set `WAKEUPDAS_NO_REBUILD=1` to skip this.
2. **Config mirror.** `~/.config/opencode` becomes an exact mirror of `config/`. Files whose bytes differ are
   rewritten and listed (`updated: plugins/…`). Files the repo no longer ships, any stray `opencode.jsonc` /
   `config.json` and every `*.bak*` are deleted. Identical files are left alone, so the OpenCode service reloads only
   on a real change. It keeps `node_modules` and `package*.json` (the plugin SDK), `service.json` (OpenCode's service
   password) and `cli.json` (your TUI preferences). Use `--no-deploy` to skip this step.
3. **Checks and auto-fix.** Anything that already matches is left alone. A failing check runs the matching setup step.
4. **Start.** It launches llama-server with the plan from `LLM_*` variables, restores slot 0, and stays attached,
   printing only warnings and errors. The full log goes to `~/llm-server.log`. If the server is already running, it
   attaches instead.

`up --print` shows the launch plan and the exact argv without starting anything. Restart open OpenCode sessions after
`up` so they load the fresh config. Stop with `wakeupdas stop`, not Ctrl+C.

## Architecture

![Architecture: you talk to OpenCode (main agent, subagents, adaptive-reasoning and deferred-compaction plugins), which calls llama-server over HTTP/SSE (slot 0 main session, slot 1 side lane, unified KV pool, Qwen4-35B-A3B on a V100); memory files and MCP servers feed the agent; wakeupdas up rebuilds itself, mirrors the config, checks and starts the model](docs/architecture.png)

Drawn in Lucidchart; the image is `docs/architecture.png`.

## How a request flows

```
OpenCode (TUI / CLI)
  ├─ prompt hook      classify FAST | L0 | L1 | L2  (effort:<tier> from /quick /think /deep wins)
  ├─ context hook     task ledger, goal reminder
  ├─ http.request     upgrade gates, thinking budget, past-turn reasoning stripped, slot pin (id_slot)
  └─ http.response    tap the reasoning stream; the loop guard cuts repeated reasoning
        │
        ▼
llama-server :8080/v1   slot 0 = main session · slot 1 = subagents, titles, /btw
```

Tool calls never re-classify the prompt; they only feed the gates. A turn starts at a real prompt: the notices
OpenCode injects mid-turn (a background shell exiting, a `continue` after a length cut) neither restart the budget
nor strip the turn's own reasoning, so the cached prefix survives them (ADR-028). Upgrades are one-way within a turn. Explicit
`reasoning_effort`, `thinking_budget_tokens` or `enable_thinking` from a user variant pass through untouched. Decisions
are logged to `~/.local/share/opencode/adaptive-reasoning.log`. Full design: [`docs/spec.md`](docs/spec.md) and
[`docs/architecture.md`](docs/architecture.md).

### Thinking tiers

| Tier | First request | Later steps | Assigned when |
|---|---:|---:|---|
| FAST | 0 | 0 | Greeting, acknowledgement, question about the agent; no plausible tool use |
| L0 | 4,096 | 2,048 | Default for real work |
| L1 | 12,288 | 4,096 | "think hard", a named structure, a substantial task (investigate, multi-file, race/leak), or the failure gate |
| L2 | 32,768 | 10,240 | "ultrathink", "think harder", "max effort" |

FAST keeps thinking enabled with a zero budget rather than turning it off, because the thinking flag is part of the
cached prompt prefix; switching it would throw the cache away on every tier change (ADR-026). The failure gate raises
a turn to L1 after two consecutive failed tools or three identical calls. Requests the plugin never rewrites are
capped server-side by `LLM_REASONING_BUDGET=2048`.

### Context, compaction and memory

- **Compaction** is the `deferred-compaction` plugin, never OpenCode's auto mode. It triggers at 87.5% of the window
  (229,376 of 262,144 tokens) and waits for a safe point, never in the middle of a tool chain.
- **Task ledger.** The goal and every request are recorded word for word, together with the files touched. Each
  compaction summary carries the ledger and keeps facts, paths, numbers and decisions exact.
- **Goal reminder.** It is re-injected near the end of the context every 32K tokens, where a long-context model
  attends best.
- **Prompt cache.** An idle warm-up after each turn, and again after each compaction, keeps the next turn's prefix
  cached (measured 0.34 s to first token).

| File | Scope | Rule |
|---|---|---|
| `~/.config/opencode/AGENTS.md` | Global | Agent rules for every session (from `config/AGENTS.global.md`) |
| `<project>/AGENTS.md` | Project | What it is, how to run and test it |
| `<project>/.agent/HANDOFF.md` | Project | ≤60 lines, rewritten at `/handoff`, loaded every session, git-excluded |
| `<project>/.agent/SCRATCH.md` | Project | Append-only journal |
| `<project>/.agent/PLAN.md` | Project | Written by `/plan`, checked by `/verify` |

## Daily workflow

- **`/plan <task>`** writes the goal, runnable done-when checks and ordered sub-tasks to `.agent/PLAN.md`, then
  waits for your go-ahead.
- **Retry limits.** The agent works one sub-task at a time. A failed check gets one hypothesis and one change, and
  the agent stops after two attempts per hypothesis.
- **`/verify`** runs every check, quotes the real output, calls the read-only `reviewer`, and reports MET / NOT MET.
- **`/btw <question>`** answers from the current context on the side lane. It has no tools and is not written to
  history.
- **Long commands** (builds, servers, training, downloads) run through the shell tool with `background: true`.
- **Effort overrides.** `/quick`, `/think` and `/deep` set the thinking tier for one prompt.
- **Two always-rules** (ADR-027). Code files the agent creates stay at or under 200 lines, and every change, finding
  or research leaves a short note in the project at `docs/notes/YYYY-MM-DD-<topic>.md`. `/verify` checks both.
- **`researcher`** is a global read-only subagent for investigation; it cannot edit files or run shell commands.

## Lanes and slot persistence

`LLM_PARALLEL=2` (the default) gives one `--kv-unified` pool of `LLM_CTX + LLM_SIDE_CTX` (256K + 128K), with each slot
capped at `LLM_CTX` and `--no-cache-idle-slots`. Without that flag, idle-slot caching would clear the main slot.
Slot 0 belongs to the first open project you work in after the server starts (ADR-030). While it is busy, other
projects run on slot 1. Once it is idle, waiting for your answer, or closed, the next open project you prompt takes
slot 0; if none asks, nothing changes. Each handover costs one full re-read of the history. Work on slot 1 shares GPU
speed, and a subagent or title there evicts it. Sessions of projects you do not have open are stopped when OpenCode
tries to resume them after a restart; prompt them to continue. `LLM_PARALLEL=1` returns to a single slot.
`LLM_PARALLEL=3+` adds side lanes for `deliberate` and `bench parallel`.

`wakeupdas stop` saves slot 0 to `$LLM_SLOT_DIR/main.slot` when it holds at least `LLM_SLOT_MIN_TOKENS`, and `up`
restores it. A restart therefore does not re-prefill the session you were in.

```bash
curl -s localhost:8080/props | jq .total_slots                    # 2
grep ' route ' ~/.local/share/opencode/adaptive-reasoning.log     # "route generate ...: slot 1"
```


## MCP servers

| Server | Runs as | Notes |
|---|---|---|
| Context7 | remote | Library documentation |
| Playwright | `npx @playwright/mcp` | Browser automation |
| Serena | `uvx` from git, `--context opencode --project-from-cwd` | Symbol-level code navigation; the first start builds from git (up to 5 min) |
| arXiv | `uvx arxiv-mcp-server` | Paper search and reading; cache in `~/.arxiv-mcp-server` |
| Hugging Face | remote, `Bearer {env:HF_TOKEN}` | Models, datasets, Spaces |
| GitHub | remote, read-only (`X-MCP-Readonly`) | Disabled until a token is set |

To enable GitHub:
1. Create a fine-grained read-only token and `export GITHUB_MCP_TOKEN=...` in your shell profile.
2. Remove `"disabled": true` from the `github` entry in `config/opencode.json`.
3. Run `wakeupdas up` (or `deploy`).

Tokens are read only from the environment through `{env:...}`. Check the servers with `opencode mcp list`.

## Configuration

`config/` is the source of truth; `up` and `deploy` copy it to `~/.config/opencode/`. The launcher reads `LLM_*`
variables (parsed in `tools/wakeupdas/launch.go`):

| Variable | Default | Effect |
|---|---|---|
| `LLM_CTX` | `262144` | Main context window; OpenCode's `limit.context` must stay ≤ this |
| `LLM_SIDE_CTX` | `131072` | Extra pool tokens shared by the side lanes |
| `LLM_PARALLEL` | `2` | Slots; `>1` adds `--kv-unified --no-cache-idle-slots` |
| `LLM_NCMOE` | `22` | MoE layers whose experts stay in host RAM; raise on CUDA OOM |
| `LLM_UBATCH` / `LLM_BATCH` | `1024` / `2048` | Micro-batch / batch (ubatch 2048 runs out of VRAM at load) |
| `LLM_KV_K` / `LLM_KV_V` | `q4_0` / `q4_0` | KV cache quantisation |
| `LLM_MOE_CACHE_MIB` | `512` | VRAM cache for CPU-resident experts |
| `LLM_CACHE_RAM` | `1536` | Host-RAM cap for the prompt cache (MiB) |
| `LLM_REASONING_BUDGET` | `2048` | Thinking ceiling for requests the plugin never rewrites |
| `LLM_SLOT_PERSIST` / `LLM_SLOT_DIR` / `LLM_SLOT_MIN_TOKENS` | `1` / `~/.cache/llama-slots` / `4096` | Slot 0 save and restore |
| `LLM_THINKING` | `1` | `0` = non-thinking sampling |
| `LLM_MODEL` / `LLM_PORT` | — | Override the GGUF path / port |

Never add `--reasoning-budget` by hand: the plugin owns per-request budgets. The opt-in plugins (`deliberate`,
`decision-gate`, `/stop`) install with `OPENCODE_EXTRAS=1 wakeupdas up`.

## Benchmarks

```bash
wakeupdas bench context    # TTFT, prefill/decode tok/s, peak VRAM/RAM, cache reuse, needle QA per size
wakeupdas bench agents     # 5 graded tasks × {controller on, ADAPTIVE_REASONING_DISABLE=1}
wakeupdas bench parallel   # concurrent decode throughput (needs LLM_PARALLEL>1)
```

Measured on the V100 (details in [`docs/benchmarks.md`](docs/benchmarks.md)):

- **Throughput (2026-12-20, current defaults `LLM_NCMOE=22`, `LLM_UBATCH=1024`):** ~746 tok/s prefill and ~30 tok/s
  decode, up from 406 and 20.
- **Free VRAM:** ≥584 MiB with a 163K main prompt and a concurrent side request.
- **Needle retrieval (2026-12-06):** found the needle at every depth tested, up to a 524K window.
- **Budgets are real:** `thinking_budget_tokens` is enforced server-side (ADR-021).

Decisions and their evidence are in [`docs/decisions.md`](docs/decisions.md) (ADR-001 to ADR-027).

## Interrupting a turn

Press Esc, pause, then Esc again. If the turn keeps running, try `/stop` (extras), then `wakeupdas cancel`, then
`wakeupdas stop` and `wakeupdas up`. `wakeupdas status -w` shows live slot state, and `wakeupdas diagnose-cancel`
tells you which layer fails.

## Docker

- **Server image.** Build with `docker build --build-arg CMAKE_CUDA_ARCHITECTURES=70 -t local-llm-opencode .` and run
  with `--gpus all -p 127.0.0.1:8080:8080`, mounting the model read-only. OpenCode stays on the host.
- **Untrusted code.** After `wakeupdas isolation`, run `sudo -n /usr/local/bin/opencode-isolated <command>`. The
  workspace is mounted read-only with `--network none`, and the agent never gets the Docker socket.

## Repository layout

```
.
├── config/                        deployed to ~/.config/opencode by `up` / `deploy`
│   ├── opencode.json              provider, permissions, MCP, compaction, limits
│   ├── AGENTS.global.md           global agent rules
│   ├── commands/                  /plan /verify /handoff /quick /think /deep
│   ├── agents/                    researcher (read-only)
│   ├── project-templates/         used by `wakeupdas init`
│   └── plugins/
│       ├── adaptive-reasoning/    tiers, budgets, loop guard, slot router, warm-up
│       ├── deferred-compaction/   safe-point compaction, task ledger, goal reminder
│       ├── deliberate/            parallel reasoning paths (opt-in)
│       ├── decision-gate/         read-before-edit ledger (opt-in)
│       └── session-control/       /stop (opt-in)
├── tools/wakeupdas/               the Go CLI
├── scripts/bench-tasks/           benchmark task prompts (t1–t5; t1/t2 code lives in benchfixtures.go)
├── docs/                          spec, architecture, decisions, phases, benchmarks, comparison
└── Dockerfile                     llama-server image
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no kernel image is available` | Rebuild with the right `CMAKE_CUDA_ARCHITECTURES` |
| CUDA OOM at load | Raise `LLM_NCMOE`; lower `LLM_CTX`, `LLM_UBATCH` or `LLM_MOE_CACHE_MIB` |
| Low GPU utilisation | Expected: experts run on the CPU. Lower `LLM_NCMOE` if VRAM allows |
| Every turn re-reads the history | Two main sessions too big for the pool together (`pool too small to share` in the plugin log), subagents evicting another project's session on slot 1, or `HANDOFF.md` / `AGENTS.md` was edited mid-session |
| First prompt takes minutes | A large @-attachment or a queued request is pre-filling; check `wakeupdas status -w` |
| Request dies after ~5 min | `headerTimeout` and `chunkTimeout` must be `false` in the provider settings |
| Tool calls arrive as text | `--jinja` must be on; re-download the GGUF |
| Port 8080 busy | `wakeupdas stop`, or set `LLM_PORT` and update `baseURL` |
| New config not picked up | Restart the OpenCode session; `wakeupdas check` must show config in sync |
| `opencode mcp list` says "No MCP servers configured" | The first call starts the background service; run it again |
| No policy log lines | Check `~/.local/share/opencode/adaptive-reasoning.log`; restart OpenCode |
| Compaction never fires | The service log must show `[deferred-compaction] requested compaction`; `wakeupdas check` must show config in sync (fixed for default-model sessions in ADR-028) |

## Development

Plugins are plain TypeScript tested with `node:test` through `tsx` (no build step). The CLI is standard-library Go.

```bash
cd config/plugins/adaptive-reasoning
for t in *.test.ts; do npx -y tsx "$t"; done
cd ../deferred-compaction && for t in *.test.ts; do npx -y tsx "$t"; done
cd ../deliberate && npx -y tsx deliberate.test.ts
cd ../decision-gate && npx -y tsx decision-gate.test.ts
cd ../../../tools/wakeupdas && go vet ./... && go test ./...
```

Record design changes as an ADR in [`docs/decisions.md`](docs/decisions.md) and tick
[`docs/setup-phases.md`](docs/setup-phases.md) when an acceptance check passes.
