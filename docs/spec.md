# Homelab Agentic Coding System — Implementation Specification

Nov 29, 2026 · @themachinist

## Purpose and scope

This document is the complete implementation specification for a professional-grade local agentic coding system on a single NVIDIA GPU workstation. An agent reading this should use it to build the target state from scratch, verify an existing installation, or extend it in phase order.

The system is intentionally narrow: OpenCode orchestrates all tasks, the adaptive reasoning controller decides how much thinking each request gets, and llama.cpp serves Qwen4-35B-A3B (UD-IQ4_XS) as the single inference endpoint. Memory is files. Tools are shell, files, git, and two MCP servers. Phase 4 evaluation named three further needs, now in the stack table below: parallel multi-path reasoning (`deliberate`), an ask-or-verify layer (`decision-gate`), and a working-loop command set (`/plan`, `/verify`, `/stop`).

**Implementation rule:** complete Phase 1 through 4 in order. Phase 4 evaluation (ADR-013, ADR-014, ADR-015) named specific needs; those components are in the stack table below and install only on request (`OPENCODE_EXTRAS=1`). Do not add anything further outside the table until a later phase evaluation names a need.

## Architecture

&#91;embedded content: system architecture · 5 components, 2 paths from OpenCode\]

All inference flows through the adaptive reasoning controller, which sets the thinking budget before forwarding to llama.cpp. Tool calls are executed directly by OpenCode — shell, files, git without MCP; browser and docs via Context7 and Playwright MCP servers.

## Repository structure

Repo layout after full setup. Files marked `← build` are created during the phase listed.

```
Agentic_Setup/
├── Dockerfile
├── README.md
├── docs/
│   ├── spec.md                ← this document (source of truth)
│   ├── architecture.md        ← working export of this document
│   ├── decisions.md           ← ADR-001..015
│   └── setup-phases.md        ← phase checklist (track progress here)
├── config/
│   ├── opencode.json
│   ├── AGENTS.global.md       ← global agent instructions, all projects
│   ├── commands/
│   │   ├── handoff.md
│   │   ├── plan.md            ← /plan (Phase 6)
│   │   └── verify.md          ← /verify (Phase 6)
│   ├── project-templates/     ← used by `wakeupdas init`
│   └── plugins/
│       ├── deferred-compaction/
│       │   ├── index.ts  plugin.ts  state.ts  README.md
│       ├── adaptive-reasoning/    ← build Phase 2
│       │   ├── index.ts  adaptive-reasoning.ts  reasoning-policy.ts
│       │   ├── reasoning-loop-guard.ts  README.md  *.test.ts
│       ├── deliberate/            ← Phase 5 (opt-in, OPENCODE_EXTRAS=1)
│       │   ├── index.ts  deliberate.ts  deliberate.test.ts  README.md
│       ├── decision-gate/         ← Phase 5 (opt-in)
│       │   ├── index.ts  decision-gate.ts  decision-gate.test.ts  README.md
│       └── session-control/       ← Phase 5 (opt-in): /stop
├── tools/
│   └── wakeupdas/                     the only CLI (Go, stdlib; ADR-026): deps, build, download, deploy,
│                                      init, clean, isolation, up/stop/status/cancel, bench
└── scripts/
    └── bench-tasks/                   benchmark fixtures (prompts, seed code, Python checkers)
```

Each project initialized by `wakeupdas init`:

```
<project>/
├── AGENTS.md                  ← project context (auto-loaded every session)
├── .opencode/
│   └── agents/
│       └── reviewer.md        ← Reviewer agent definition
└── .agent/                    ← git-excluded
    ├── HANDOFF.md             ← persistent cross-session state, max 60 lines
    └── SCRATCH.md             ← append-only session journal
```

## Stack

Final decisions. Phase 4 evaluation (ADR-013/014/015) named three further needs; those rows are marked Phase 5–6 and install only with `OPENCODE_EXTRAS=1`. Add nothing else until a later evaluation names a need.

| Component | Status | Purpose |
| --- | --- | --- |
| Qwen4-35B-A3B UD-IQ4\_XS | Keep (256K window, ADR-024) | Primary inference |
| llama.cpp (b12969+) | Keep | Model serving |
| OpenCode v2.3+ | Keep | Agent orchestration |
| deferred-compaction plugin | Keep | Context lifecycle management |
| adaptive-reasoning plugin | Keep — Phase 2 | Per-turn reasoning policy and upgrade gates |
| `deliberate` plugin | Add — Phase 5 (opt-in) | Parallel multi-path reasoning; disagreement means ask |
| `decision-gate` plugin | Add — Phase 5 (opt-in) | Ask protocol, read-before-edit ledger |
| `session-control` plugin | Add — Phase 5 (opt-in) | `/stop` command |
| `/plan`, `/verify` commands | Add — Phase 6 | Plan ledger, definition-of-done checks |
| `wakeupdas` CLI (Go) | Add — ADR-019 | One command: preflight, auto-fix, wake the LLM, simple logs, stop |
| Git | Use | Recovery and change tracking |
| Docker | Use | Isolated execution for untrusted code |
| Context7 MCP | Keep — Phase 3 | Current library documentation |
| Playwright MCP | Keep — Phase 3 | Browser automation |
| Tailscale | Optional | Remote access only if needed |
| PostgreSQL / Qdrant / Redis | Do not add | No established need |
| n8n / Kubernetes / Langfuse | Do not add | No established need |

## Adaptive reasoning controller

Classifies each user prompt once, stores the policy for the session, and upgrades it mid-turn when actual work exceeds the prediction. Tool responses are never re-classified.

### Policy definitions

| Tier | Thinking | Turn start | Step | Assign when |
| --- | --- | ---: | ---: | --- |
| FAST | Off | off | off | Greeting, ack, meta-question about the agent. No plausible tool use. If ambiguous: L0. |
| L0 | On | 4 096 | 1 024 | Default for all real work: code, edits, debugging, explanations. |
| L1 | On | 10 240 | 4 096 | Named depth cue ("think hard/deeply/through", "review this"), named structure (architecture, security review, root cause, postmortem), or the runtime failure gate. |
| L2 | On | 32 768 | 10 240 | Explicit max cue: "ultrathink", "think harder", "max effort". |

The tier is chosen per prompt; the start budget applies to the first request of the turn and the step budget to every
continuation after a tool result. A warm step should decide, not re-deliberate. FAST is a semantic exclusion of tool use —
if ambiguous in any direction, FAST is wrong. Round count is not a difficulty signal.

Each tier also carries a reasoning-loop guard: a character safety cap plus a repetition detector. L2's cap is 120,000 characters — it must sit above what the 32,768-token start budget can produce, otherwise the guard silently makes L2 shallower than L1 (ADR-010/023). L1's cap is 48,000; L0 and FAST have no character cap. The cap is a safety limit, not an effort level; the token budget remains the real ceiling.

### Classifier (once per user prompt)

```
1. Explicit max cue?
   ultrathink / think harder / max effort
   -> L2

2. Any L1 signal?
   User cue:  think hard / think deeply / think through / reason step by step /
              why is X wrong / is this correct / review this / audit this
   Task type: architecture design, security review, postmortem, root-cause
   Context:   previous turn ended in test failure or unresolved error
   -> L1

3. All FAST conditions true?
   - Greeting, ack, or meta-question about the agent itself
   - No plausible file, shell, or external tool need
   - Single short exchange expected
   -> FAST

4. Otherwise -> L0
```

### Upgrade gates (at every http.request before forwarding)

Upgrades are one-way **within a turn** (ADR-010/ADR-023). Every user prompt is classified afresh, so a session does not stay L1/L2 forever because of one hard task. The gates count only messages after the last user message.

**Gate 1 — FAST to L0.** Trigger: `policy === 'FAST'` and a message with `role === 'tool'` exists in the current turn. A correctly classified FAST prompt never produces a tool call; if one appears, the classification was wrong by definition.

**Gate 2 — failure gate, L0 to L1.** Trigger: two consecutive failed tool calls, or three identical calls. A failure-driven L1 drops back to the turn's base tier after three consecutive successful tool results. There is no round-count gate: a long turn is not necessarily a hard problem (ADR-022).

```typescript
function firstRequestOfTurn(messages: Message[]): boolean {
  return !currentTurn(messages).some(m => m.role === 'tool');
}
// budget = firstRequest ? policy.startBudget : policy.stepBudget
```

### Request transform

```typescript
function applyPolicy(req: CompletionRequest, policy: Policy, first: boolean): CompletionRequest {
  if (req.reasoning_effort || req.thinking_budget_tokens || req.chat_template_kwargs?.enable_thinking !== undefined) {
    return req; // explicit user/agent variant: pass through unchanged
  }
  switch (policy.mode) {
    case 'FAST': return { ...req, reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } };
    case 'L0':   return { ...req, thinking_budget_tokens: first ? 4_096 : 1_024 };
    case 'L1':   return { ...req, thinking_budget_tokens: first ? 10_240 : 4_096 };
    case 'L2':   return { ...req, thinking_budget_tokens: first ? 32_768 : 10_240 };
  }
}
```

**API note:** the per-request field is `thinking_budget_tokens`, not `reasoning_budget_tokens`. Do not set a per-request `--reasoning-budget` in the launcher (`wakeupdas up`; only the ADR-023 fallback) — the CLI flag overrides the per-request value and disables the controller. Apply via the OpenCode V2 `context` hook so the policy covers the primary request and all tool continuations without re-classifying tool responses.

## Agent roles

Use OpenCode's built-in Build, Plan, and Explore agents without modification. Add one custom agent.

### Built-in roles

| Agent | Purpose |
| --- | --- |
| Build | Primary coding and implementation |
| Plan | Breaks multi-step tasks into an ordered plan |
| Explore | Reads and maps unfamiliar codebases |

### Reviewer (custom)

Read-only. Catches errors, missing tests, and unhandled edge cases after implementation, before the final report. File location: `.opencode/agents/reviewer.md` per project, created by `wakeupdas init`.

```markdown
You are a code reviewer with read-only access.

1. Read the files changed in this task (use the diff or list from the main agent).
2. Check for logic errors, unhandled edge cases, missing error handling.
3. Check that tests exist for the changed behaviour.
4. Check that the change is consistent with the existing architecture.
5. Report findings clearly: what is wrong, where, and why it matters.

Do not edit files. Do not run commands. Do not approve work that has untested failure paths.
```

### Execution model

Sequential delegation, on a separate lane. The main session keeps slot 0; one subagent at a time runs on the side lane (ADR-025), so delegating no longer evicts the main session's cache, but both share the GPU.

```
User request
  -> Build (primary)
      -> Plan   (if multi-step)
      -> Explore (if codebase is unfamiliar)
      -> Implement
      -> Test
      -> Reviewer (if non-trivial)
  -> Final report
```

## Memory system

File-based. No vector database.

| File | Scope | Constraint | Purpose |
| --- | --- | --- | --- |
| `~/.config/opencode/AGENTS.md` | Global | Under 100 lines | System-wide agent behaviour rules, every session |
| `<project>/AGENTS.md` | Project | — | What the project does, architecture, test commands; auto-loaded at session start |
| `<project>/.agent/HANDOFF.md` | Project | Max 60 lines; rewrite, do not append; git-excluded | Persistent cross-session state: decisions, current status, next steps |
| `<project>/.agent/SCRATCH.md` | Project | Append only; read with `tail -n 40`; git-excluded | Within-session journal: tool results, findings, milestones |

### AGENTS.md project template

```markdown
# <Project name>

## What this project does
<One paragraph: what problem it solves, what it produces.>

## Architecture
<Key components, how they connect, languages and frameworks.>

## How to run
<Exact commands to start the project.>

## How to test
<Exact test commands. What a passing run looks like.>

## Current status
<What is working, what is in progress, what is known to be broken.>

## Decisions
<Decisions already made that should not be revisited without strong reason.>
```

### HANDOFF.md template

```markdown
# Handoff — <Project name>  ·  <date>

## Current task
<What was being worked on.>

## State
<What is done, what is pending, what is blocked.>

## Key decisions this session
<Decisions made, with brief rationale.>

## Next steps
<Concrete next actions, in order.>
```

## Tool configuration

### Built-in tools

No configuration needed. Available by default: file read/write, shell, search, git.

### MCP servers

Add in phase order. Each MCP server's tool descriptions consume context budget — install only what is actively used.

| Server | Purpose | Phase |
| --- | --- | --- |
| Context7 | Current library documentation | 3 |
| Playwright | Real browser automation | 3 |
| GitHub | Autonomous issue/PR management | Only if needed after Phase 4 |

### Permissions

Require explicit approval before executing:

- Destructive shell commands: `rm -rf`, `truncate`, `kill`, `format`, `dd`
- Deployments: `docker push`, `kubectl apply`, production `ssh`
- Anything touching credentials, secrets, or environment variables

No approval needed for:

- Read-only shell: `cat`, `ls`, `grep`, `find`, `git status/log/diff`
- Test execution: `pytest`, `cargo test`, `npm test`, `make test`
- File reads and writes within the project directory
- Git: branch creation, staging, commits

### Isolated execution for untrusted code

```bash
docker run --rm --network none \
  -v "$(pwd)":/workspace:ro \
  -w /workspace \
  <image> <command>
```

Do not give the agent access to the Docker socket. Do not mount the host filesystem read-write unless the specific task requires it.

## Inference configuration

### Server invariants

- `--no-context-shift`: required. Deferred-compaction depends on the server erroring at the context limit, not silently truncating history. Any build at or above commit 77e2db8 has this flag.
- `--jinja`: required for the Qwen4 chat template.
- `--reasoning on/off`: set by the launcher per `LLM_THINKING`. Do not set `--reasoning-budget` at the CLI — it overrides per-request `thinking_budget_tokens` and disables the adaptive reasoning controller.
- `--parallel 2 --kv-unified --no-cache-idle-slots --kv-unified-per-slot $LLM_CTX`, pool `LLM_CTX + LLM_SIDE_CTX` (ADR-025): slot 0 is the main session, side lanes 1..N-1 take root sessions of other projects (ADR-030), subagents, titles and `generate` calls (pinned by the adaptive-reasoning slot router) and `deliberate` (ADR-013). `LLM_PARALLEL=1` restores one slot; `deliberate` then refuses. `--slot-save-path` lets `wakeupdas stop`/`wakeupdas up` save and restore slot 0.
- Sampling defaults are mode-dependent (Qwen3 model card):
  - Thinking on: `temp=0.6  top_p=0.95  top_k=20  min_p=0.0`
  - Thinking off: `temp=0.7  top_p=0.8   top_k=20  min_p=0.0`

### Health check (run before each OpenCode session)

```bash
# Server healthy
curl -sf http://127.0.0.1:8080/health | jq .status      # expect "ok"

# Model identity and live context size
curl -sf http://127.0.0.1:8080/v1/models | jq '.data[0].id'
curl -sf http://127.0.0.1:8080/slots | jq '.[0].n_ctx'
```

`opencode.json` `limit.context` must be <= `LLM_CTX` on the server. The default operating point is
`LLM_CTX=262144` with `limit.context/input/output = 262144/229376/32768` and deferred compaction at
87.5% (229,376). Keep the three tied together; the Q4_0 KV alone costs ~5.6 KiB/token on the 10 QSA layers,
so prompt states above `LLM_CACHE_RAM` are skipped and re-prefill on a slot switch. Use
`LLM_CTX=65536` when cache reuse matters more than window size.

### Resource monitoring during long sessions

```bash
# VRAM (run in a separate terminal)
nvidia-smi --query-gpu=memory.used,memory.free --format=csv -l 5

# Server log: tool calls, timing, context fill level
tail -f ~/llm-server.log
```

## Completion protocol

This is the exact content of `config/AGENTS.global.md`, deployed to `~/.config/opencode/AGENTS.md`. It applies to every session on every project. Project-level `AGENTS.md` adds project-specific context on top.

```markdown
# Agent behaviour

## Task completion

For every task:

1. Understand the requested outcome before taking any action.
2. Inspect the existing code, files, or context before changing anything.
3. For multi-step tasks, write a plan before implementing.
4. Implement the requested changes.
5. Run the relevant tests and checks.
6. Inspect the final diff before reporting completion.
7. Fix failures where possible; report them honestly where not.
8. Report: what was done, what tests passed, what remains open.

Never claim a test passed without observing its output.
Never repeat a failing tool call more than twice without changing approach.
Never silently abandon unfinished work.

## Tool use discipline

- Read before writing. Inspect the file or function before editing it.
- One change at a time. Make the smallest change that moves toward the goal.
- After each edit, verify: run tests, grep for the changed symbol, read the diff.
- If the same approach fails twice, stop and reassess. Do not retry identically.
- Do not invent file names, function signatures, flags, or API fields. Inspect the source.

## Memory

- Append milestones and key findings to .agent/SCRATCH.md during the session.
- Before ending a session, update .agent/HANDOFF.md with current state and next steps.
- Keep HANDOFF.md under 60 lines. Rewrite it; do not append indefinitely.
- Do not edit HANDOFF.md mid-session while the prompt cache is active.

## Context and compaction

- Automatic compaction is off; `deferred-compaction` compacts at 87.5% (229,376 tokens) of the 256K window at a safe point (idle, no tool in flight).
- Do not run /compact manually unless a session is near the limit and idle.
- Use /handoff + /new only for a deliberate session reset, not routine compaction.
```

## Implementation phases

### Phase 1 — Stable foundation

Acceptance: server starts cleanly, tool calling works end-to-end, git-based recovery is verified.

- [ ] `wakeupdas up` starts without errors; `curl http://127.0.0.1:8080/health` returns `{"status":"ok"}`
- [ ] VRAM usage consistent with model load (expect 10–14 GB on V100 16 GB)
- [ ] `opencode api get /api/model/default` returns correct model and context size
- [ ] Tool call round-trip verified: ask the agent to read a file and report its line count
- [ ] Git workflow: agent creates a branch, edits a file, commits
- [ ] Deferred-compaction plugin appears in server log on session start
- [ ] `wakeupdas stop` shuts down cleanly with no orphaned processes

### Phase 2 — Agent intelligence

Acceptance: reasoning mode switches correctly per policy; upgrade gates fire on the right triggers; Reviewer produces useful output.

- [ ] `config/plugins/adaptive-reasoning/index.ts` created and loaded by OpenCode
- [ ] FAST prompt: no reasoning tokens in response (verify via server log or response metadata)
- [ ] L0 turn start: `thinking_budget_tokens: 4096`, step `1024` in outgoing requests (verify via plugin log)
- [ ] L2 prompt: `thinking_budget_tokens: 32768` at turn start, `10240` on steps
- [ ] Gate 1: greeting classified FAST, tool call triggered mid-turn, tier upgrades to L0
- [ ] Gate 2: two consecutive failed tools (or 3 identical calls) upgrades the turn to L1; 3 successes drop it back
- [ ] Reviewer reads changed files and produces findings without editing or running commands
- [ ] `wakeupdas init` creates `.agent/` structure, `AGENTS.md`, and `.opencode/agents/reviewer.md`
- [ ] `config/AGENTS.global.md` updated with completion protocol from Section 10

### Phase 3 — Real-world capabilities

Acceptance: documentation retrieval and browser automation work in a live task; isolated execution is verified.

- [ ] Context7 MCP configured; agent retrieves current docs for a library in an active project
- [ ] Playwright MCP configured; agent navigates to a URL and reads page content
- [ ] Docker isolated execution: agent runs untrusted code inside a `--network none` container
- [ ] Tailscale set up and tested if remote access is required

### Phase 4 — Evaluation

Acceptance: performance measured against concrete tasks; tuning decisions logged in `docs/decisions.md`.

- [ ] Greeting answered in < 3 s, no reasoning tokens spent
- [ ] Single-file edit: implemented, tested, committed in < 2 min
- [ ] Multi-file refactor: completed without manual intervention
- [ ] Debugging task (>= 4 tool rounds): Gate 2 fires, task resolves correctly
- [ ] Long session (> 100K tokens): compaction fires at ~229K, session continues without `/new`
- [ ] Repeated identical failing tool call stops at 2 attempts
- [ ] VRAM and RAM steady-state usage recorded; `LLM_NCMOE` and cache settings adjusted if needed
- [ ] All findings logged in `docs/decisions.md`

### Performance targets

Record actual results after Phase 4.

| Capability | Target behaviour |
| --- | --- |
| Simple questions | Direct answer, no reasoning, < 3 s first token |
| Single-file edits | Inspect, edit, test, report in < 2 min |
| Multi-file refactor | Complete without manual intervention |
| Debugging | Investigate, test hypothesis, verify fix |
| Architecture tasks | Plan first, implement in steps, checkpoint progress |
| Browser tasks | Navigate, extract, act on real pages |
| Long sessions | Compact without losing essential state |
| Repeated failures | Stop after 2 identical attempts, reassess, report |
| Risky operations | Ask for approval before destructive or sensitive commands |
