# Homelab Agentic Coding System

A local-first coding agent for one NVIDIA GPU workstation. OpenCode orchestrates the work,
`llama-server` serves Ornith-1.5-35B-A3B, and a small plugin stack decides how much thinking each
request gets. No API keys, no cloud inference, no vector database.

- **One model, one slot.** Ornith-1.5-35B-A3B IQ4_XS on llama.cpp, 256K context.
- **Adaptive reasoning.** FAST/NORMAL/DEEP policies, upgraded mid-turn when the work gets harder.
- **File memory.** `.agent/HANDOFF.md` and `.agent/SCRATCH.md`, no database.
- **Safe tools.** Shell, files, git; Context7 + Playwright MCP; Docker isolation for untrusted code.

> The Qwen 3.6-35B-A3B launcher was removed; this repo targets Ornith only. If you want Qwen,
> check its current Hugging Face card and adapt the launcher yourself.

Full design: [`docs/spec.md`](docs/spec.md). Phase status: [`docs/setup-phases.md`](docs/setup-phases.md).

## Requirements

| Item | Minimum | Notes |
|---|---|---|
| GPU | 16 GB VRAM | Developed on Tesla V100 (sm_70) |
| System RAM | 16 GB | 32 GB comfortable |
| OS | Debian/Ubuntu | Scripts use `apt-get` |
| CUDA | 12.x | Volta requires 12.x; newer GPUs accept 12.x or 13.x |
| Disk | ~25 GB free | Model is ~19.3 GB |
| Docker | Optional | Only for isolated execution and the server image |

The NVIDIA driver and CUDA toolkit must already be installed. `01-install-deps.sh` never installs
CUDA for you.

## Quick start

```bash
git clone <this-repo> homelab-agentic
cd homelab-agentic

./scripts/01-install-deps.sh                 # packages, hf CLI, OpenCode
./scripts/02-build-llama-cpp.sh              # detects the GPU arch
./scripts/03-download-model.sh               # ~19.3 GB, resumable
./scripts/04-install-opencode-config.sh      # deploy config/ to ~/.config/opencode/
./scripts/05-init-project.sh ~/code/myproject
```

`02` detects the compute capability from `nvidia-smi`; override it with
`CMAKE_CUDA_ARCHITECTURES=86` when detection is wrong. `03` defaults to
`bartowski/Ornith-1.5-35B-A3B-GGUF` and `IQ4_XS`; override with `MODEL_REPO`, `MODEL_QUANT`, or
`MODEL_DIR`.

Optional, for running untrusted code:

```bash
./scripts/06-install-docker-isolation.sh      # one-time; prompts for sudo
```

## Daily use

Start the server in its own terminal. Do not Ctrl+C it.

```bash
cd homelab-agentic
./scripts/ornith-1.5-35b-a3b/llm-up.sh 2>&1 | tee -a ~/llm-server.log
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

Stop cleanly when done:

```bash
cd homelab-agentic
./scripts/ornith-1.5-35b-a3b/llm-stop.sh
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
llama-server :8080/v1   Ornith-1.5-35B-A3B IQ4_XS, --parallel 1
```

Tool calls are executed by OpenCode directly. Context compaction runs only at a safe point
(`deferred-compaction`, 75% of the window). See [`docs/architecture.md`](docs/architecture.md).

## Adaptive reasoning

| Policy | Thinking | Request |
|---|---|---|
| FAST | off | `reasoning_effort: none` + `enable_thinking: false` |
| NORMAL | on | `thinking_budget_tokens: 8192` |
| DEEP | on | `thinking_budget_tokens: 32768` |

DEEP needs a named cue or a failed previous turn; ambiguity stays NORMAL. Upgrades are one-way for
the session: FAST → NORMAL on the first tool result, NORMAL → DEEP at four tool rounds. Repeated
reasoning is cut through `/v1/chat/completions/control`; an identical tool failure twice injects a
"change approach" notice.

Decisions are logged to `~/.local/share/opencode/adaptive-reasoning.log`. Details:
[`config/plugins/adaptive-reasoning/README.md`](config/plugins/adaptive-reasoning/README.md).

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
| `LLM_CTX` | `262144` | Context window; `131072` saves ~1.3 GB VRAM, `65536` fits the prompt cache |
| `LLM_NCMOE` | `18` | MoE layers whose experts stay in host RAM; lower = more VRAM |
| `LLM_UBATCH` / `LLM_BATCH` | 512 / 2048 | Micro-batch / batch |
| `LLM_KV_K` / `LLM_KV_V` | `q8_0` / `q8_0` | KV cache quantisation |
| `LLM_MOE_CACHE_MIB` | `1024` | VRAM cache for CPU-resident experts; lower on OOM |
| `LLM_CACHE_RAM` | `1536` | Host-RAM cap for the idle prompt cache (MiB) |
| `LLM_THINKING` | `1` | `0` = non-thinking sampling (0.7 / 0.8) |
| `LLM_MODEL` / `LLM_PORT` | — | Override GGUF path / port |

Do not set `--reasoning-budget` in the launcher: the adaptive controller owns per-request budgets.
Keep OpenCode's `limit.context` at or below `LLM_CTX`. At 256K a full prompt state is ~3.2 GiB,
above `LLM_CACHE_RAM=1536`; llama.cpp skips saving states above the cap, so sessions longer than
~123K tokens re-prefill after a slot switch. Use `LLM_CTX=65536` when you need the cache more than
the window, or raise `LLM_CACHE_RAM` only if host RAM allows. Resource safety: if the host reboots
under load, raise `LLM_NCMOE`, lower `LLM_CTX`, and add swap. The launcher keeps mmap and applies no
cgroup cap.

## Repository layout

```
.
├── Dockerfile                     llama-server image (OpenCode stays on the host)
├── README.md
├── docs/                          spec, architecture, decisions, phase checklist
├── config/
│   ├── opencode.json              provider, permissions, MCP, compaction
│   ├── AGENTS.global.md           global completion protocol
│   ├── commands/handoff.md
│   ├── project-templates/         used by 05-init-project.sh
│   └── plugins/
│       ├── deferred-compaction/
│       └── adaptive-reasoning/
└── scripts/
    ├── 01-install-deps.sh
    ├── 02-build-llama-cpp.sh
    ├── 03-download-model.sh
    ├── 04-install-opencode-config.sh
    ├── 05-init-project.sh
    ├── 06-install-docker-isolation.sh
    ├── docker-isolated.sh
    └── ornith-1.5-35b-a3b/{llm-up.sh,llm-stop.sh}
```

## Docker

Two separate uses:

- **Server image:** `docker build --build-arg CMAKE_CUDA_ARCHITECTURES=70 -t local-llm-opencode:latest .`
  then run with `--gpus all -p 127.0.0.1:8080:8080` and the model mounted read-only. Default CMD is
  Ornith IQ4_XS at 256K.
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
| ESC does not stop a prompt | This llama.cpp build has no HTTP cancel; run `llm-stop.sh` then `llm-up.sh` |
| Request dies after ~5 min | `headerTimeout` and `chunkTimeout` must be `false` |
| Tool calls arrive as text | Ensure `--jinja`; re-download the GGUF |
| Port 8080 busy | `llm-stop.sh`, or set `LLM_PORT` and update `baseURL` |
| `apt-get update` fails on a third-party repo | `01` warns and continues; fix or remove that repo if install still fails |
| Config ignored | `opencode --version` must be 2.x |
| No policy log lines | Check `~/.local/share/opencode/adaptive-reasoning.log`; reload plugins |

## Development

```bash
cd config/plugins/adaptive-reasoning
npx -y tsx reasoning-policy.test.ts
npx -y tsx reasoning-loop-guard.test.ts
npx -y tsx adaptive-reasoning.test.ts
```

`deferred-compaction` has its own tests in its README. Record design changes in
[`docs/decisions.md`](docs/decisions.md) and update [`docs/setup-phases.md`](docs/setup-phases.md)
when acceptance checks pass.
