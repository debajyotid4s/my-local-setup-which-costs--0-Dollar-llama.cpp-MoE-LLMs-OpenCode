# Homelab Agentic Coding System — architecture

Source of truth: [`docs/spec.md`](spec.md). This file is the working export; update it when the
implementation diverges from the spec.

## Purpose

A single-GPU workstation runs one local model and one agent orchestrator. OpenCode owns all
tool execution; llama.cpp serves Qwen4-35B-A3B UD-IQ4_XS; the adaptive-reasoning plugin
decides how much reasoning each request gets. Memory is files. Nothing is added outside the
stack table until Phase 4 evaluation names a need.

## Components

| Component | Role |
|---|---|
| Qwen4-35B-A3B UD-IQ4_XS | Only inference model |
| llama.cpp (b12375+) | Server, `--parallel 2` lanes (`--kv-unified`, per-slot cap), `--no-context-shift`, `--jinja`, `--slot-save-path` |
| OpenCode v2 | Session orchestration, tools, plugins |
| deferred-compaction | Safe-point context compaction at 87.5% (229,376) of 256K |
| adaptive-reasoning | Per-request reasoning policy and upgrade gates |
| Git / Docker | Change tracking / isolated untrusted execution |
| Context7 / Playwright MCP | Phase 3: docs and browser |

## Request path

```
user prompt -> prompt hook: classify tier (FAST/L0/L1/L2)
            -> context hook: keep policy, fallback L0
            -> http.request: apply upgrade gates + transform body
            -> llama.cpp /v1/chat/completions (thinking budget)
            -> http.response: tap SSE, guard repetition
            -> optional /v1/chat/completions/control reasoning_end
```

Tool calls never re-classify the prompt; they only feed the upgrade gates.

## Policies and gates

| Tier | Thinking | Turn start | Step | Assign when |
|---|---|---|---:|---:|---|
| FAST | off | off | off | greeting, ack, agent meta-question; no plausible tool use |
| L0 | on | 4,096 | 2,048 | default for all real work |
| L1 | on | 12,288 | 4,096 | named depth cue, named structure, task category, prior-turn failure, or the failure gate |
| L2 | on | 32,768 | 10,240 | "ultrathink", "think harder", "max effort" |

Ambiguity is L0. FAST is a semantic exclusion of tool use. Upgrades are one-way **within a
turn** (ADR-010/023): every prompt is classified afresh, so one hard task does not pin the session
at L1/L2. Gate 1 promotes FAST → L0 on the first tool result of the turn. Gate 2 is the failure
gate: two consecutive failed tools or three identical calls promote to L1; three consecutive
successes drop a failure-driven L1 back. Round count is not a difficulty signal. A tool failing
twice with the same input also produces a synthetic "change approach" message. Explicit
`reasoning_effort` / `thinking_budget_tokens` / `enable_thinking` passes through untouched.

## Memory and roles

- `~/.config/opencode/AGENTS.md`: global completion protocol (under 100 lines).
- `<project>/AGENTS.md`: project architecture, run and test commands.
- `<project>/.agent/HANDOFF.md`: ≤60 lines, rewritten at handoff, git-excluded.
- `<project>/.agent/SCRATCH.md`: append-only journal, git-excluded.

Agents: built-in Build, Plan, Explore; a global read-only Researcher (`config/agents/researcher.md`); one
custom read-only Reviewer per project. Two lanes by default (ADR-025): slot 0 holds the main session and the
adaptive-reasoning slot router pins subagents, titles and `generate` calls to slot 1, so delegation does not
evict the main cache. Slot 0 is leased to the first open project used; other projects' sessions go to slot 1 (ADR-030).
`deliberate` uses slots 1..N-1 and refuses on a single slot (ADR-013).
