<img width="1400" height="1120" alt="architecture" src="https://github.com/user-attachments/assets/b0a3e9e7-2193-4b94-988b-596a174bf62d" /># Homelab Agentic Coding System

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

1. **Fresh config.** It deletes `opencode.json`, `AGENTS.md`, `commands/`, `agents/`, `plugins/`, any stray
   `opencode.jsonc` / `config.json` and every `*.bak*` in `~/.config/opencode`, then copies each file again from
   `config/`. Nothing stale survives. It keeps `node_modules` and `package*.json` (the plugin SDK), `service.json`
   (OpenCode's service password) and `cli.json` (your TUI preferences). Use `--no-deploy` to skip this step.
2. **Checks and auto-fix.** Anything that already matches is left alone. A failing check runs the matching setup step.
3. **Start.** It launches llama-server with the plan from `LLM_*` variables, restores slot 0, and stays attached,
   printing only warnings and errors. The full log goes to `~/llm-server.log`. If the server is already running, it
   attaches instead.

`up --print` shows the launch plan and the exact argv without starting anything. Restart open OpenCode sessions after
`up` so they load the fresh config. Stop with `wakeupdas stop`, not Ctrl+C.

## How a request flows

```
OpenCode (TUI / CLI)
  ├─ prompt hook      classify FAST | L0 | L1 | L2  (effort:<tier> from /quick /think /deep wins)
  ├─ context hook     task ledger, goal reminder, drop reasoning before the last user message
  ├─ http.request     upgrade gates, thinking budget, slot pin (id_slot)
  └─ http.response    tap the reasoning stream; the loop guard cuts repeated reasoning
        │
        ▼
llama-server :8080/v1   slot 0 = main session · slot 1 = subagents, titles, /btw
```

Tool calls never re-classify the prompt; they only feed the gates. Upgrades are one-way within a turn. Explicit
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
- **Prompt cache.** An idle warm-up after each turn keeps the next turn's prefix cached (measured 0.34 s to first
  token).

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
Keep one active main session at a time, because two TUIs share slot 0. `LLM_PARALLEL=1` returns to a single slot.
`LLM_PARALLEL=3+` adds side lanes for `deliberate` and `bench parallel`.

`wakeupdas stop` saves slot 0 to `$LLM_SLOT_DIR/main.slot` when it holds at least `LLM_SLOT_MIN_TOKENS`, and `up`
restores it. A restart therefore does not re-prefill the session you were in.

```bash
curl -s localhost:8080/props | jq .total_slots                    # 2
grep ' route ' ~/.local/share/opencode/adaptive-reasoning.log     # "route generate ...: slot 1"
```

![Uploading architecture<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="1120" viewBox="0 0 1400 1120" font-family="-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif">
<style>
.t{font-size:12.5px;fill:#1f2328}
.m{white-space:pre;font-size:11.5px;fill:#1f2328;font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace}
.bt{font-size:13.5px;font-weight:700;fill:#1f2328}
.ph{font-size:15px;font-weight:700;fill:#ffffff}
.h1{font-size:24px;font-weight:700;fill:#1f2328}
.sub{font-size:13.5px;fill:#57606a}
.al{font-size:12px;font-weight:600;fill:#57606a}
.panel{fill:#f6f8fa;stroke-width:2}
.arrow{fill:none;stroke:#57606a;stroke-width:2}
</style>
<defs>
<marker id="ah" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#57606a"/></marker>
<marker id="ah-start" markerWidth="10" markerHeight="10" refX="1" refY="5" orient="auto"><path d="M10,0 L0,5 L10,10 z" fill="#57606a"/></marker>
</defs>
<rect width="1400" height="1120" fill="#ffffff"/>
<text x="700" y="38" class="h1" text-anchor="middle">Homelab agentic setup — architecture</text>
<text x="700" y="62" class="sub" text-anchor="middle">Qwen4-35B-A3B UD-IQ4_XS · llama.cpp b13005 · OpenCode 2.4.5 · one Tesla V100 16 GB · no cloud</text>
<rect x="30" y="80" width="620" height="44" rx="7" fill="#ffffff" stroke="#57606a" stroke-width="1.4"/>
<text x="46" y="107" class="bt" text-anchor="start">You — `opencode` in a project · prompts · /btw · Esc, Esc to interrupt</text>
<path d="M 340 124 L 340 146" class="arrow" marker-end="url(#ah)"/>
<rect x="30" y="148" width="620" height="600" rx="10" class="panel" stroke="#0969da"/>
<rect x="30" y="148" width="620" height="32" rx="10" fill="#0969da"/>
<rect x="30" y="170" width="620" height="10" fill="#0969da"/>
<text x="44" y="170" class="ph" text-anchor="start">OpenCode 2.4.5 — agent loop (host)</text>
<rect x="48" y="192" width="584" height="76" rx="7" fill="#ffffff" stroke="#0969da" stroke-width="1.4"/>
<text x="60" y="212" class="t" text-anchor="start">Main agent → slot 0 · subagents researcher, reviewer (read-only) → side slot</text>
<text x="60" y="229" class="t" text-anchor="start">Commands: /plan /verify /handoff /quick /think /deep · native /btw (no tools)</text>
<text x="60" y="246" class="t" text-anchor="start">Global rules: AGENTS.md — ask-before-deciding, 200-line files, docs/notes per task</text>
<rect x="48" y="282" width="584" height="152" rx="7" fill="#ddf4ff" stroke="#0969da" stroke-width="1.4"/>
<text x="60" y="302" class="bt" text-anchor="start">plugin: adaptive-reasoning</text>
<text x="60" y="321" class="m" text-anchor="start">prompt hook    tier FAST | L0 | L1 | L2; effort:&lt;tier&gt; overrides</text>
<text x="60" y="338" class="m" text-anchor="start">context hook   keep policy on tool steps; drop reasoning before last user msg</text>
<text x="60" y="355" class="m" text-anchor="start">http.request   upgrade gates · thinking budget · id_slot pin (slot-router)</text>
<text x="60" y="372" class="m" text-anchor="start">http.response  tap SSE reasoning → loop guard → /completions/control</text>
<text x="60" y="389" class="m" text-anchor="start">idle           one-token warm-up keeps the next turn's prefix cached</text>
<text x="60" y="406" class="m" text-anchor="start">budget tokens  FAST 0 · L0 4096/2048 · L1 12288/4096 · L2 32768/10240</text>
<rect x="48" y="464" width="584" height="112" rx="7" fill="#ddf4ff" stroke="#0969da" stroke-width="1.4"/>
<text x="60" y="484" class="bt" text-anchor="start">plugin: deferred-compaction</text>
<text x="60" y="503" class="m" text-anchor="start">trigger        87.5% of 256K = 229,376 tokens, at a safe point only</text>
<text x="60" y="520" class="m" text-anchor="start">task ledger    goal + requests verbatim + files, frozen into every checkpoint</text>
<text x="60" y="537" class="m" text-anchor="start">goal reminder  re-injected every 32K tokens near the tail of the context</text>
<text x="60" y="554" class="m" text-anchor="start">summary rules  keep facts, paths, numbers, decisions exact; mark unverified</text>
<rect x="48" y="590" width="282" height="140" rx="7" fill="#ffffff" stroke="#0969da" stroke-width="1.4"/>
<text x="60" y="610" class="bt" text-anchor="start">Built-in tools</text>
<text x="60" y="629" class="t" text-anchor="start">shell (long commands: background: true)</text>
<text x="60" y="646" class="t" text-anchor="start">builds · servers · training · downloads</text>
<text x="60" y="663" class="t" text-anchor="start">read · edit · grep · glob · git</text>
<text x="60" y="680" class="t" text-anchor="start">permission rules: ask / deny</text>
<text x="60" y="697" class="t" text-anchor="start">opt-in: deliberate, decision-gate</text>
<rect x="350" y="590" width="282" height="140" rx="7" fill="#ffffff" stroke="#0969da" stroke-width="1.4"/>
<text x="362" y="610" class="bt" text-anchor="start">MCP servers</text>
<text x="362" y="629" class="t" text-anchor="start">Context7 — library docs</text>
<text x="362" y="646" class="t" text-anchor="start">Playwright — browser</text>
<text x="362" y="663" class="t" text-anchor="start">Serena — symbol navigation (uvx)</text>
<text x="362" y="680" class="t" text-anchor="start">arXiv (uvx) · Hugging Face (HF_TOKEN)</text>
<text x="362" y="697" class="t" text-anchor="start">GitHub — read-only, off without token</text>
<rect x="740" y="80" width="630" height="392" rx="10" class="panel" stroke="#1a7f37"/>
<rect x="740" y="80" width="630" height="32" rx="10" fill="#1a7f37"/>
<rect x="740" y="102" width="630" height="10" fill="#1a7f37"/>
<text x="754" y="102" class="ph" text-anchor="start">llama-server :8080 — llama.cpp b13005</text>
<text x="756" y="130" class="m" text-anchor="start">/v1/chat/completions · /slots · /props · /tokenize · /health · …/completions/control</text>
<rect x="756" y="144" width="290" height="118" rx="7" fill="#dafbe1" stroke="#1a7f37" stroke-width="1.4"/>
<text x="768" y="164" class="bt" text-anchor="start">slot 0 — main session</text>
<text x="768" y="183" class="t" text-anchor="start">root turns + compaction</text>
<text x="768" y="200" class="t" text-anchor="start">cap 256K tokens (LLM_CTX)</text>
<text x="768" y="217" class="t" text-anchor="start">saved on stop, restored on up</text>
<text x="768" y="234" class="t" text-anchor="start">prefix stays warm between turns</text>
<rect x="1064" y="144" width="290" height="118" rx="7" fill="#dafbe1" stroke="#1a7f37" stroke-width="1.4"/>
<text x="1076" y="164" class="bt" text-anchor="start">slot 1 — side lane</text>
<text x="1076" y="183" class="t" text-anchor="start">subagents · titles · /btw · warm-up</text>
<text x="1076" y="200" class="t" text-anchor="start">sticky, least recently used side slot</text>
<text x="1076" y="217" class="t" text-anchor="start">never evicts slot 0</text>
<text x="1076" y="234" class="t" text-anchor="start">LLM_PARALLEL=3+ adds more lanes</text>
<rect x="756" y="276" width="598" height="44" rx="7" fill="#ffffff" stroke="#1a7f37" stroke-width="1.4"/>
<text x="768" y="303" class="m" text-anchor="start">--kv-unified pool 384K (256K main + 128K side) · KV q4_0 · --no-cache-idle-slots</text>
<rect x="756" y="334" width="598" height="122" rx="7" fill="#ffffff" stroke="#1a7f37" stroke-width="1.4"/>
<text x="768" y="354" class="bt" text-anchor="start">launch flags (from LLM_* env, built by wakeupdas)</text>
<text x="768" y="373" class="m" text-anchor="start">--jinja --reasoning on --flash-attn on --no-context-shift --parallel 2</text>
<text x="768" y="390" class="m" text-anchor="start">--temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 0</text>
<text x="768" y="407" class="m" text-anchor="start">--reasoning-budget 2048  (fallback for requests the plugin never rewrites)</text>
<text x="768" y="424" class="m" text-anchor="start">--batch-size 2048 --ubatch-size 1024 --cache-ram 1536 --slot-save-path</text>
<text x="768" y="441" class="m" text-anchor="start">--n-cpu-moe 22 --moe-cache-mib 512 --threads 4 --threads-batch 8</text>
<rect x="740" y="492" width="630" height="256" rx="10" class="panel" stroke="#bc4c00"/>
<rect x="740" y="492" width="630" height="32" rx="10" fill="#bc4c00"/>
<rect x="740" y="514" width="630" height="10" fill="#bc4c00"/>
<text x="754" y="514" class="ph" text-anchor="start">Hardware</text>
<rect x="756" y="536" width="290" height="112" rx="7" fill="#fff1e5" stroke="#bc4c00" stroke-width="1.4"/>
<text x="768" y="556" class="bt" text-anchor="start">GPU — Tesla V100-SXM2 16 GB</text>
<text x="768" y="575" class="t" text-anchor="start">sm_70 · CUDA 12.x build</text>
<text x="768" y="592" class="t" text-anchor="start">attention, dense weights, KV pool</text>
<text x="768" y="609" class="t" text-anchor="start">GPU-resident MoE experts</text>
<text x="768" y="626" class="t" text-anchor="start">expert cache 512 MiB for CPU experts</text>
<rect x="1064" y="536" width="290" height="112" rx="7" fill="#fff1e5" stroke="#bc4c00" stroke-width="1.4"/>
<text x="1076" y="556" class="bt" text-anchor="start">CPU + RAM — i3-10100, 16 GB</text>
<text x="1076" y="575" class="t" text-anchor="start">4 cores / 8 threads</text>
<text x="1076" y="592" class="t" text-anchor="start">experts of 22 MoE layers in host RAM</text>
<text x="1076" y="609" class="t" text-anchor="start">prompt cache ≤ 1536 MiB</text>
<text x="1076" y="626" class="t" text-anchor="start">model mmap'd from disk</text>
<rect x="756" y="662" width="598" height="70" rx="7" fill="#ffffff" stroke="#bc4c00" stroke-width="1.4"/>
<text x="768" y="682" class="m" text-anchor="start">~/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-0000{1,2}-of-00002.gguf  (20.5 + 11.5 GB)</text>
<text x="768" y="699" class="m" text-anchor="start">~/.cache/llama-slots/main.slot · ~/llm-server.log</text>
<rect x="30" y="778" width="620" height="322" rx="10" class="panel" stroke="#57606a"/>
<rect x="30" y="778" width="620" height="32" rx="10" fill="#57606a"/>
<rect x="30" y="800" width="620" height="10" fill="#57606a"/>
<text x="44" y="800" class="ph" text-anchor="start">wakeupdas — Go CLI (the whole toolchain)</text>
<rect x="48" y="822" width="584" height="182" rx="7" fill="#ffffff" stroke="#57606a" stroke-width="1.4"/>
<text x="60" y="842" class="bt" text-anchor="start">wakeupdas up</text>
<text x="60" y="861" class="m" text-anchor="start">1  fresh deploy   delete shipped config in ~/.config/opencode, copy config/</text>
<text x="60" y="878" class="m" text-anchor="start">                  (keeps node_modules, service.json, cli.json)</text>
<text x="60" y="895" class="m" text-anchor="start">2  check + fix    model · llama.cpp build · GPU/CUDA · deps · config · port</text>
<text x="60" y="912" class="m" text-anchor="start">                  runs deps → build → download → deploy only if failing</text>
<text x="60" y="929" class="m" text-anchor="start">3  plan + spawn   LLM_* env → buildServerArgs → llama-server</text>
<text x="60" y="946" class="m" text-anchor="start">4  restore        slot 0 from main.slot after /health is ok</text>
<text x="60" y="963" class="m" text-anchor="start">5  watch          warnings and errors only; full log in ~/llm-server.log</text>
<rect x="48" y="1016" width="584" height="70" rx="7" fill="#ffffff" stroke="#57606a" stroke-width="1.4"/>
<text x="60" y="1036" class="m" text-anchor="start">stop (save slot 0, SIGTERM) · status -w · cancel · check · install</text>
<text x="60" y="1053" class="m" text-anchor="start">init · deploy [--fresh] · clean · isolation (docker sandbox)</text>
<text x="60" y="1070" class="m" text-anchor="start">bench context | agents | parallel   (long: run in the background)</text>
<rect x="740" y="778" width="630" height="322" rx="10" class="panel" stroke="#8250df"/>
<rect x="740" y="778" width="630" height="32" rx="10" fill="#8250df"/>
<rect x="740" y="800" width="630" height="10" fill="#8250df"/>
<text x="754" y="800" class="ph" text-anchor="start">Files and memory</text>
<rect x="756" y="822" width="290" height="150" rx="7" fill="#fbefff" stroke="#8250df" stroke-width="1.4"/>
<text x="768" y="842" class="bt" text-anchor="start">repo config/ → ~/.config/opencode</text>
<text x="768" y="861" class="t" text-anchor="start">opencode.json (provider, limits,</text>
<text x="768" y="878" class="t" text-anchor="start">  permissions, MCP, compaction)</text>
<text x="768" y="895" class="t" text-anchor="start">AGENTS.global.md → AGENTS.md</text>
<text x="768" y="912" class="t" text-anchor="start">commands/ · agents/ · plugins/</text>
<text x="768" y="929" class="t" text-anchor="start">rewritten fresh on every up</text>
<rect x="1064" y="822" width="290" height="150" rx="7" fill="#fbefff" stroke="#8250df" stroke-width="1.4"/>
<text x="1076" y="842" class="bt" text-anchor="start">per project (wakeupdas init)</text>
<text x="1076" y="861" class="t" text-anchor="start">AGENTS.md — how to run and test</text>
<text x="1076" y="878" class="t" text-anchor="start">.agent/HANDOFF.md ≤60 lines, auto-loaded</text>
<text x="1076" y="895" class="t" text-anchor="start">.agent/PLAN.md · SCRATCH.md (append)</text>
<text x="1076" y="912" class="t" text-anchor="start">docs/notes/DATE-topic.md (every task)</text>
<text x="1076" y="929" class="t" text-anchor="start">.opencode/agents/reviewer.md</text>
<rect x="756" y="986" width="598" height="98" rx="7" fill="#ffffff" stroke="#8250df" stroke-width="1.4"/>
<text x="768" y="1006" class="bt" text-anchor="start">logs and state</text>
<text x="768" y="1025" class="m" text-anchor="start">~/.local/share/opencode/adaptive-reasoning.log — tiers, gates, routes, aborts</text>
<text x="768" y="1042" class="m" text-anchor="start">compaction checkpoint = &lt;conversation-checkpoint&gt; + &lt;task-ledger&gt;</text>
<text x="768" y="1059" class="m" text-anchor="start">slot 0 snapshot survives restarts; the ledger survives compaction</text>
<path d="M 650 300 L 740 300" class="arrow" marker-start="url(#ah-start)" marker-end="url(#ah)"/>
<text x="695" y="290" class="al" text-anchor="middle">HTTP + SSE</text>
<path d="M 1062 472 L 1062 492" class="arrow" marker-end="url(#ah)"/>
<text x="1072" y="486" class="al" text-anchor="start">runs on</text>
<path d="M 650 860 L 696 860 L 696 430 L 740 430" class="arrow" stroke-dasharray="6 4" marker-end="url(#ah)"/>
<text x="0" y="0" class="al" text-anchor="middle" transform="translate(712 650) rotate(-90)">spawns / stops llama-server</text>
<path d="M 650 1050 L 740 1050" class="arrow" marker-end="url(#ah)"/>
<text x="695" y="1040" class="al" text-anchor="middle">deploy</text>
<path d="M 900 778 L 900 760 L 340 760 L 340 748" class="arrow" stroke-dasharray="6 4" marker-end="url(#ah)"/>
<text x="620" y="773" class="al" text-anchor="middle">loaded at session start</text>
</svg>
.svg…]()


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
├── scripts/bench-tasks/           benchmark fixtures (t1–t5)
├── docs/                          spec, architecture, decisions, phases, benchmarks, comparison
└── Dockerfile                     llama-server image
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no kernel image is available` | Rebuild with the right `CMAKE_CUDA_ARCHITECTURES` |
| CUDA OOM at load | Raise `LLM_NCMOE`; lower `LLM_CTX`, `LLM_UBATCH` or `LLM_MOE_CACHE_MIB` |
| Low GPU utilisation | Expected: experts run on the CPU. Lower `LLM_NCMOE` if VRAM allows |
| Every turn re-reads the history | Two main sessions share slot 0, or `HANDOFF.md` / `AGENTS.md` was edited mid-session |
| First prompt takes minutes | A large @-attachment or a queued request is pre-filling; check `wakeupdas status -w` |
| Request dies after ~5 min | `headerTimeout` and `chunkTimeout` must be `false` in the provider settings |
| Tool calls arrive as text | `--jinja` must be on; re-download the GGUF |
| Port 8080 busy | `wakeupdas stop`, or set `LLM_PORT` and update `baseURL` |
| New config not picked up | Restart the OpenCode session; `wakeupdas check` must show config in sync |
| `opencode mcp list` says "No MCP servers configured" | The first call starts the background service; run it again |
| No policy log lines | Check `~/.local/share/opencode/adaptive-reasoning.log`; restart OpenCode |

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
