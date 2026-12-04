# Homelab Agentic Coding System — architecture

Source of truth: [`docs/spec.md`](spec.md). This file is the working export; update it when the
implementation diverges from the spec.

## Purpose

A single-GPU workstation runs one local model and one agent orchestrator. OpenCode owns all
tool execution; llama.cpp serves Ornith-1.5-35B-A3B IQ4_XS; the adaptive-reasoning plugin
decides how much reasoning each request gets. Memory is files. Nothing is added outside the
stack table until Phase 4 evaluation names a need.

## Components

| Component | Role |
|---|---|
| Ornith-1.5-35B-A3B IQ4_XS | Only inference model |
| llama.cpp (b12375+) | Server, `--parallel 1`, `--no-context-shift`, `--jinja` |
| OpenCode v2 | Session orchestration, tools, plugins |
| deferred-compaction | Safe-point context compaction at 75% |
| adaptive-reasoning | Per-request reasoning policy and upgrade gates |
| Git / Docker | Change tracking / isolated untrusted execution |
| Context7 / Playwright MCP | Phase 3: docs and browser |

## Request path

```
user prompt -> prompt hook: classify category (FAST/NORMAL/DEEP)
            -> context hook: keep policy, fallback NORMAL
            -> http.request: apply upgrade gates + transform body
            -> llama.cpp /v1/chat/completions (thinking budget)
            -> http.response: tap SSE, guard repetition
            -> optional /v1/chat/completions/control reasoning_end
```

Tool calls never re-classify the prompt; they only feed the upgrade gates.

## Policies and gates

| Policy | Thinking | Request field | Assign when |
|---|---|---|---|
| FAST | off | `reasoning_effort: none` | greeting, ack, agent meta-question; no plausible tool use |
| NORMAL | on | `thinking_budget_tokens: 8192` | default for all real work |
| DEEP | on | `thinking_budget_tokens: 32768` | named cue, named structure, or prior turn failure |

DEEP needs a positive named signal; ambiguity is NORMAL. FAST is a semantic exclusion of tool
use. Upgrades are one-way **within a turn** (ADR-010): every prompt is classified afresh, so one
hard task does not pin the session at DEEP. Gate 1 promotes FAST → NORMAL on the first tool
result of the turn; Gate 2 promotes NORMAL → DEEP at four distinct tool rounds of the turn. A tool
failing twice with the same input produces a synthetic "change approach" message.

## Memory and roles

- `~/.config/opencode/AGENTS.md`: global completion protocol (under 100 lines).
- `<project>/AGENTS.md`: project architecture, run and test commands.
- `<project>/.agent/HANDOFF.md`: ≤60 lines, rewritten at handoff, git-excluded.
- `<project>/.agent/SCRATCH.md`: append-only journal, git-excluded.

Agents: built-in Build, Plan, Explore; one custom read-only Reviewer per project. Delegation is
sequential by default (one slot). `LLM_PARALLEL=N` is opt-in (ADR-013) and `deliberate` uses the
extra slots; it refuses on a single slot.
