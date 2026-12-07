# Homelab Agentic Coding System

A local-first coding agent for one NVIDIA GPU workstation. OpenCode orchestrates the work,
`llama-server` serves Qwen4-35B-A3B, and a small plugin stack decides how much thinking each
request gets. No API keys, no cloud inference, no vector database.

<img width="2560" height="1660" alt="homelab-agentic-diagram" src="https://github.com/user-attachments/assets/6c55b2ae-ea14-4da9-ad5f-2c0fc5b53877" />


- **One model.** Qwen4-35B-A3B UD-IQ4_XS on llama.cpp, 512K context (1M native); one slot by default, opt-in parallel slots.
- **Adaptive reasoning.** FAST/NORMAL/DEEP chosen per prompt, upgraded mid-turn when the work gets harder.
- **Parallel thinking.** `deliberate` runs independent reasoning paths side by side; disagreement means "ask the user".
- **Decision control.** Ask protocol and permission rules apply by default; the opt-in
  read-before-edit ledger (`decision-gate`) refuses edits of files the model never read.
- **File memory.** `.agent/HANDOFF.md` and `.agent/SCRATCH.md`, no database.
- **Safe tools.** Shell, files, git; Context7 + Playwright MCP; Docker isolation for untrusted code.

> This repo targets Qwen4-35B-A3B (UD-IQ4_XS). The earlier Ornith and Qwen 3.6 launchers were
> removed; if you want another model, check its Hugging Face card and adapt the launcher yourself.

Full design: [`docs/spec.md`](docs/spec.md). Phase status: [`docs/setup-phases.md`](docs/setup-phases.md).

## Requirements

| Item | Minimum | Notes |
|---|---|---|
| GPU | 16 GB VRAM | Developed on Tesla V100 (sm_70) |
| System RAM | 16 GB | 32 GB comfortable |
| OS | Debian/Ubuntu | Scripts use `apt-get` |
| CUDA | 12.x | Volta requires 12.x; newer GPUs accept 12.x or 13.x |
| Disk | ~35 GB free | Model is ~32 GB (two GGUF shards) + build output + headroom |
| Docker | Optional | Only for isolated execution and the server image |

The NVIDIA driver and CUDA toolkit must already be installed. `01-install-deps.sh` never installs
CUDA for you.

## Quick start

```bash
git clone <this-repo> homelab-agentic
cd homelab-agentic

./scripts/01-install-deps.sh                 # packages, hf CLI, OpenCode
./scripts/02-build-llama-cpp.sh              # detects the GPU arch
./scripts/03-download-model.sh               # ~32 GB, resumable
./scripts/04-install-opencode-config.sh      # deploy config/ to ~/.config/opencode/
./scripts/05-init-project.sh ~/code/myproject
```

`02` detects the compute capability from `nvidia-smi`; override it with
`CMAKE_CUDA_ARCHITECTURES=86` when detection is wrong. `03` defaults to
`unsloth/Qwen4-35B-A3B-GGUF` and `UD-IQ4_XS`; override with `MODEL_REPO`, `MODEL_QUANT`, or
`MODEL_DIR`.

Optional, for running untrusted code:

```bash
./scripts/06-install-docker-isolation.sh      # one-time; prompts for sudo
```

## wakeupdas — one command for the whole loop

`tools/wakeupdas` is a small Go CLI (stdlib only, no external installs) that wraps
the scripts above — the scripts stay the single source of truth for flags and policy.

```bash
cd tools/wakeupdas && go build -o wakeupdas . && install wakeupdas ~/.local/bin/

wakeupdas             # show the subcommand menu
wakeupdas up          # auto-check → auto-fix what's missing → wake the LLM
                      # simple logs on screen (errors/warnings only); full log
                      # in ~/llm-server.log; prints model, context, OpenCode wiring
wakeupdas stop        # graceful stop — run in any other terminal
wakeupdas status      # health, model, context, OpenCode wiring, VRAM
wakeupdas check       # preflight only: model shards, llama.cpp >= b12969, GPU,
                      # deps, deployed config vs repo, port. --json; exit 1 on fail
wakeupdas install     # run only the steps whose checks failed (01 -> 04), re-check
```

Daily flow — two terminals, nothing else:

```bash
terminal 1:  wakeupdas up       # loads the model, then stays quiet (simple logs)
terminal 2:  wakeupdas stop     # when you are done
```

`up` keeps everything that already matches (a complete model, an in-sync config,
an up-to-date build are never touched) and installs only what failed, then shows
a connected summary: model id, context size, and whether the deployed OpenCode
config actually points at this server (`✓ wired`).

It catches what used to fail late: a llama.cpp build without Qwen4 support,
missing or truncated GGUF shards, a `~/.config/opencode` deployed from an older
revision, CUDA 13 on PATH when sm_70 needs 12.x, a port held by another process.

## Daily use

Wake the model (its own terminal):

```bash
wakeupdas up
```

Check it before opening the agent:

```bash
curl -sf http://127.0.0.1:8080/health
curl -sf http://127.0.0.1:8080/v1/models | jq '.data[0].id'
curl -sf http://127.0.0.1:8080/slots | jq '.[0].n_ctx'
```

Then work in a project:

```bash
cd ~/code/myproject
opencode
```

Stop cleanly when done (from any terminal):

```bash
wakeupdas stop
pgrep -af llama-server        # no output means no orphan
```

## How it works

```
OpenCode (TUI / CLI)
  ├─ prompt hook      classify FAST | NORMAL | DEEP
  ├─ context hook     keep the policy for tool continuations
  ├─ http.request     upgrade gates + thinking budget
  └─ http.response    tap SSE reasoning; optional reasoning_end
        │
        ▼
llama-server :8080/v1   Qwen4-35B-A3B UD-IQ4_XS, --parallel 1
```

Tool calls are executed by OpenCode directly. Context compaction runs only at a safe point
(`deferred-compaction`, ~475K tokens of the 512K window). See [`docs/architecture.md`](docs/architecture.md).

## Adaptive reasoning

| Tier | Turn start | Continuation step | Assign when |
|---|---:|---:|---|
| FAST | off | off | greeting, ack, agent meta-question; no plausible tool use |
| L0 | 4,096 | 1,024 | default for all real work |
| L1 | 10,240 | 4,096 | "think hard/deeply/through", a named structure, or the failure gate |
| L2 | 32,768 | 10,240 | "ultrathink", "think harder", "max effort" |

The failure gate raises a turn to L1 on two consecutive failed tools or three identical calls, and drops it back after three
consecutive successes. Round count is not a difficulty signal (ADR-022/023). Every prompt is classified afresh; explicit
`reasoning_effort` / `thinking_budget_tokens` / `enable_thinking` from a user variant passes through untouched. Repeated
reasoning is cut through `/v1/chat/completions/control`; an identical tool failure twice injects a "change approach" notice.
Everything the plugin never rewrites (scripts, titles, compaction, direct API clients) is bounded server-side by
`LLM_REASONING_BUDGET=2048` with a wrap-up message.

Decisions are logged to `~/.local/share/opencode/adaptive-reasoning.log`. Details:
[`config/plugins/adaptive-reasoning/README.md`](config/plugins/adaptive-reasoning/README.md).

## Starting clean (retire an old setup, keep the models)

Unzip this repo into a NEW folder and leave the old one until you are done. Then:

```bash
./scripts/00-clean-old-setup.sh                    # dry run: lists what it would move, changes nothing
./scripts/00-clean-old-setup.sh --apply --llama all --keep-auth
# add --system to also remove the docker wrapper and its sudoers rule (asks for sudo)
```

It MOVES the old OpenCode config, data, state, cache, `~/llm-server.log*` and (with `--llama all`) `~/llama.cpp` into
`~/old-setup-archive-<time>/`; it deletes nothing, refuses to touch any folder that contains a `.gguf` file or your model
directory, and leaves the opencode binary, apt packages, pipx/`hf`, shell rc files and per-project files alone (rc files
and systemd units are only reported). `--keep-auth` leaves OpenCode's provider logins in place. Remove the archive yourself
once you are sure. Quit OpenCode first (the script refuses otherwise); it stops llama-server itself.

Then install: `01-install-deps.sh` (skip if already done), `02-build-llama-cpp.sh` (needed after `--llama all`; a fresh
clone also gives a current build), skip `03` while the GGUF is at `~/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf`,
`04-install-opencode-config.sh`, `06-install-docker-isolation.sh` if you use the isolated runner, `05-init-project.sh <project>`
per project, then `wakeupdas up`. `opencode --version` must be 2.x.

## Working loop (project tasks, model scripts)

`/plan <task>` frames the goal, writes runnable done-when checks and ordered sub-tasks to `.agent/PLAN.md`, asks about
anything that is yours to decide, and stops for your go-ahead. The agent then works one sub-task at a time and
keeps the plan current. A failed check means one hypothesis, one change, a rerun, and after 2 attempts per hypothesis
(3 hypotheses per sub-task) it stops and reports. `/verify` runs every check, quotes real output, calls `reviewer`,
and reports MET / NOT MET. For Python train/eval/infer files the rules in `config/AGENTS.global.md` require shared
preprocessing and model modules, a `--smoke` mode (CPU, 2 steps, checkpoint round-trip) and no real GPU training while
the llama.cpp server holds the card. This is prompting and structure: how well the model follows it is unmeasured
(ADR-015, Phase 6).

Optional plugins (parallel `deliberate`, `decision-gate`, `/stop`) install only with
`OPENCODE_EXTRAS=1 ./scripts/04-install-opencode-config.sh`.

## Parallel mode (opt-in)

```bash
LLM_PARALLEL=4 ./scripts/qwen4-35b-a3b/llm-up.sh 2>&1 | tee -a ~/llm-server.log
curl -s localhost:8080/slots | jq length        # 4
nvidia-smi --query-gpu=memory.free --format=csv  # want >= 400 MiB at idle
./scripts/bench-parallel.sh                      # aggregate tokens/s for 1..4 concurrent requests
```

All slots share the one 512K pool (`--kv-unified`), so the main session plus the other slots' prompts must stay
below `LLM_CTX`. Slot 0 serves the main agent; `deliberate` pins to slots 1-3, and parallel subagent calls land on the
free slots. If load fails with CUDA OOM, raise `LLM_NCMOE` or lower `LLM_MOE_CACHE_MIB`; if the bench shows little gain,
go back to `LLM_PARALLEL=1` (nothing else changes; `deliberate` then refuses).

## Benchmarks

```bash
./scripts/bench-context.sh    # per context size: TTFT, prefill/decode tok/s, peak VRAM/RAM,
                              # prompt-cache reuse, needle QA (5 sizes, ~1.6 h; one size = smoke)
./scripts/bench-agents.sh     # reasoning-controller A/B: 5 small tasks × {on, ADAPTIVE_REASONING_DISABLE=1}
./scripts/bench-parallel.sh   # concurrent decode throughput (needs LLM_PARALLEL>1)
```

Methodology and results live in [`docs/benchmarks.md`](docs/benchmarks.md); conclusions are ADRs in
[`docs/decisions.md`](docs/decisions.md).

Headline results (measured 2026-12-06 on this machine):

- Prefill degrades 517 → 303 tok/s from 32K to the full 524K window (TTFT ≈ 28.8 min at 524K);
  decode degrades 33 → 9 tok/s as the KV grows; peak VRAM is flat because the launcher
  preallocates the whole window at boot.
- Needle-in-haystack retrieval succeeded at every depth tested, including 524K.
- `thinking_budget_tokens` is enforced server-side, not by the template (ADR-021): a 250-token
  budget produced an answer in 1477 tokens; without a budget the model spent all 3000 tokens on
  reasoning and never answered.
- Controller A/B (ADR-022): 5/5 task correctness in both conditions, but the plugin was slower on
  every task — a one-line bug-fix took 783 s with the controller vs 39 s without, because the
  4-tool-round gate upgraded the trivial fix to DEEP. No correctness gain measured on this easy
  set; gate thresholds stay until a harder graded set justifies them.

## Decisions and evidence

The agent is told, and mechanically held, to ask instead of guess: static protocol in the system prompt, the
`deliberate` verdict (`split`/`needs_user` means ask), a read-before-edit ledger, and permission rules that ask before
dependency changes, history rewrites, config/lock files and anything outside the project. See
`config/plugins/decision-gate/README.md` and ADR-014. The rules are in `config/opencode.json`; loosen a rule there if it asks too often.

## Interrupting a turn

OpenCode's interrupt needs the key pressed twice within about a second ("esc again to interrupt"), and two Escapes that
arrive together are read as one key, which is easy to hit in a VS Code terminal. Order of attempts: Esc, short pause, Esc;
then `/stop`; then `scripts/llm-cancel.sh`; then `llm-stop.sh` + `llm-up.sh`. Run `scripts/diagnose-cancel.sh` once: it
tells you whether llama.cpp frees a slot on disconnect (then the problem is the keystroke path), or not (use `llm-cancel.sh`).
`scripts/llm-status.sh [-w]` shows slot state and live prefill progress, so a running prefill is never invisible.
The adaptive-reasoning log records `abort: slot released Ns after interrupt` or `abort: slot STILL BUSY` after every abort.
Optional extra key (tui.json): `{"$schema":"https://opencode.ai/tui.json","keybinds":{"session_interrupt":["escape","ctrl+g"]}}`.

## Memory

| File | Scope | Rule |
|---|---|---|
| `~/.config/opencode/AGENTS.md` | Global | Completion protocol, every session |
| `<project>/AGENTS.md` | Project | What it does, how to run and test |
| `<project>/.agent/HANDOFF.md` | Project | ≤60 lines, rewrite at handoff, git-excluded |
| `<project>/.agent/SCRATCH.md` | Project | Append-only journal, read with `tail -n 40` |

`05-init-project.sh` creates the project files, the read-only Reviewer agent
(`.opencode/agents/reviewer.md`), and excludes `.agent/` from git.

## Configuration

Global config lives in `config/` and is deployed to `~/.config/opencode/`. The launcher is
configured with environment variables:

| Variable | Default | Effect |
|---|---|---|
| `LLM_CTX` | `524288` | Context window; `262144` saves ~1.4 GB VRAM, `65536` fits the prompt cache |
| `LLM_NCMOE` | `24` | MoE layers whose experts stay in host RAM; lower = more VRAM |
| `LLM_UBATCH` / `LLM_BATCH` | 512 / 2048 | Micro-batch / batch |
| `LLM_KV_K` / `LLM_KV_V` | `q4_0` / `q4_0` | KV cache quantisation |
| `LLM_MOE_CACHE_MIB` | `512` | VRAM cache for CPU-resident experts; lower on OOM |
| `LLM_CACHE_RAM` | `1536` | Host-RAM cap for the idle prompt cache (MiB) |
| `LLM_REASONING_BUDGET` | `2048` | Fallback thinking ceiling for requests the plugin never rewrites (scripts, titles, compaction) |
| `LLM_PARALLEL` | `1` | Slots. `>1` adds `--kv-unified`; slot 0 = main agent (see Parallel mode) |
| `LLM_THINKING` | `1` | `0` = non-thinking sampling (0.7 / 0.8) |
| `LLM_MODEL` / `LLM_PORT` | — | Override GGUF path / port |

Do not set `--reasoning-budget` in the launcher: the adaptive controller owns per-request budgets.
Keep OpenCode's `limit.context` at or below `LLM_CTX`. A full-window prompt state at 512K is several
GiB, above `LLM_CACHE_RAM=1536`; llama.cpp skips saving states above the cap, so very long sessions
re-prefill after a slot switch. Use `LLM_CTX=65536` when you need the cache more than the window, or
raise `LLM_CACHE_RAM` only if host RAM allows. Resource safety: if the host reboots under load, raise
`LLM_NCMOE`, lower `LLM_CTX`, and add swap. The launcher keeps mmap and applies no cgroup cap.

## Repository layout

```
.
├── Dockerfile                     llama-server image (OpenCode stays on the host)
├── README.md
├── docs/                          spec, architecture, decisions, phase checklist
├── config/
│   ├── opencode.json              provider, permissions, MCP, compaction
│   ├── AGENTS.global.md           global completion protocol
│   ├── commands/                  handoff.md, plan.md, verify.md
│   ├── project-templates/         used by 05-init-project.sh
│   └── plugins/
│       ├── deferred-compaction/
│       ├── adaptive-reasoning/
│       ├── deliberate/            parallel multi-path reasoning tool
│       ├── decision-gate/         ask protocol + read-before-edit ledger
│       └── session-control/       /stop
├── tools/
│   └── wakeupdas/                  one-command CLI (Go): check, auto-fix, up, stop
└── scripts/
    ├── 00-clean-old-setup.sh
    ├── 01-install-deps.sh
    ├── 02-build-llama-cpp.sh
    ├── 03-download-model.sh
    ├── 04-install-opencode-config.sh
    ├── 05-init-project.sh
    ├── diagnose-cancel.sh  llm-status.sh  llm-cancel.sh
    ├── bench-parallel.sh  bench-context.sh  bench-agents.sh
    ├── bench-tasks/{t1-bugfix,t2-feature,t3-longctx,t4-testreport,t5-trivial}/
    ├── 06-install-docker-isolation.sh
    ├── docker-isolated.sh
    └── qwen4-35b-a3b/{llm-up.sh,llm-stop.sh}
```

## Docker

Two separate uses:

- **Server image:** `docker build --build-arg CMAKE_CUDA_ARCHITECTURES=70 -t local-llm-opencode:latest .`
  then run with `--gpus all -p 127.0.0.1:8080:8080` and the model mounted read-only. Default CMD is
  Qwen4 UD-IQ4_XS at 512K.
- **Untrusted code:** `sudo -n /usr/local/bin/opencode-isolated <command>` after
  `06-install-docker-isolation.sh`. Workspace is mounted read-only, `--network none`, and the agent
  never receives the Docker socket.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no kernel image is available` | Rebuild for the right `CMAKE_CUDA_ARCHITECTURES` |
| CUDA OOM at load | Raise `LLM_NCMOE`; lower `LLM_CTX` / `LLM_UBATCH` / `LLM_MOE_CACHE_MIB` |
| Low GPU utilisation | Expected: experts run on CPU. Lower `LLM_NCMOE` |
| Every turn re-reads history | Prompt state exceeds `LLM_CACHE_RAM` (log: `prompt state size ... exceeds cache size limit`); lower `LLM_CTX` or raise the cap. Do not edit `HANDOFF.md` mid-session |
| First prompt takes minutes / "hello" waits | Check `curl -s localhost:8080/slots`; a large @-attachment or a queued request is pre-filling. Do not @-attach notebooks or datasets. |
| ESC does not stop a prompt | See Interrupting a turn: Esc, pause, Esc; `/stop`; `scripts/llm-cancel.sh`; restart. `scripts/diagnose-cancel.sh` tells which layer fails |
| Request dies after ~5 min | `headerTimeout` and `chunkTimeout` must be `false` |
| Tool calls arrive as text | Ensure `--jinja`; re-download the GGUF |
| Port 8080 busy | `wakeupdas stop`, or set `LLM_PORT` and update `baseURL` |
| `apt-get update` fails on a third-party repo | `01` warns and continues; fix or remove that repo if install still fails |
| Config ignored | `opencode --version` must be 2.x |
| No policy log lines | Check `~/.local/share/opencode/adaptive-reasoning.log`; reload plugins |

## Development

```bash
cd config/plugins/adaptive-reasoning
npx -y tsx reasoning-policy.test.ts
npx -y tsx reasoning-loop-guard.test.ts
npx -y tsx adaptive-reasoning.test.ts
cd ../deliberate && npx -y tsx deliberate.test.ts
cd ../decision-gate && npx -y tsx decision-gate.test.ts
cd ../../tools/wakeupdas && go test ./...
```

`deferred-compaction` has its own tests in its README. Record design changes in
[`docs/decisions.md`](docs/decisions.md) and update [`docs/setup-phases.md`](docs/setup-phases.md)
when acceptance checks pass.
