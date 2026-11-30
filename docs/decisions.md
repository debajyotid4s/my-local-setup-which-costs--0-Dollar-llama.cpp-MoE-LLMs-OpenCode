# Architecture decision records

## ADR-001 — One model, one slot

Only Ornith-1.5-35B-A3B IQ4_XS is served; the Qwen launcher and model entry were removed.
Parallel agents would compete for the single inference slot, so delegation is sequential.
Consequence: no second local model, no automatic parallel subagents.

## ADR-002 — Adaptive reasoning at the request boundary

Thinking is chosen per prompt (category) and upgraded at runtime (depth). The controller
mutates the native `http.request` body because that path is verified with OpenCode v2; the
`context` hook carries policy state. Tool responses are never re-classified.
Consequence: upgrades affect the next model request, never the in-flight completion.

## ADR-003 — Per-request budgets, not a CLI flag

FAST uses `reasoning_effort: none`; NORMAL/DEEP use `thinking_budget_tokens` 8192/32768.
The launcher deliberately does not set `--reasoning-budget`. llama.cpp only falls back to that
CLI value when the request field is `-1`, so per-request control stays authoritative.
Consequence: budget values are visible in the decision log and can be tuned without restart.

## ADR-004 — One-way gates

Gate 1 (FAST → NORMAL) fires on the first tool result; Gate 2 (NORMAL → DEEP) fires at four
distinct tool rounds. Upgrades persist for the session. There is no downgrade gate: spent
reasoning tokens cannot be recovered, so over-assignment is fixed by narrowing a classifier cue.

## ADR-005 — Two strikes on identical tool failures

A tool call failing twice with the same input injects one synthetic "change approach" notice.
The failure guard resets on each execution, so a later turn can retry legitimately.
Consequence: no silent infinite retry loop; no tool-output reclassification.

## ADR-006 — FAST sends both switches

The spec's `reasoning_effort: none` alone does not disable thinking on the running llama.cpp
build: a direct `/v1/chat/completions` test produced 24 `reasoning_content` chunks with that
field, and 0 with `chat_template_kwargs.enable_thinking: false`. FAST therefore sends both
fields. The spec field is preserved; the template switch makes it effective.

## ADR-007 — File-based memory

`.agent/HANDOFF.md` and `.agent/SCRATCH.md` are the only persistent state. No vector store or
database is introduced; git excludes the `.agent/` directory locally.

## ADR-008 — No cloud small model

`small_model` was removed from `opencode.json`. Title and auxiliary requests use the local model, so
a session never depends on a cloud provider or an API key.

## ADR-009 — Keep the 256K native window; cap large inputs instead

The 256K native window is a model property and stays the default (`LLM_CTX=262144`,
OpenCode limits 262144/229376/32768). The earlier incident was not a context-size bug: a 549 KB
notebook was @-attached, producing a 173k-token prompt and ~10 min of prefill on a single slot.
The prompt cache then made it worse: a 173k state is ~2.1 GiB against a 1.5 GiB `--cache-ram`, so
llama.cpp logged `prompt state size ... exceeds cache size limit, skipping` (112 times) and any
slot switch re-prefilled from zero.

Decision: keep 256K. Mitigate the inputs, not the window:
- `AGENTS.md` forbids @-attaching files over ~50 KB; sample datasets/notebooks with head/jq/python.
- `llm-up.sh` warns at startup when the estimated full-window prompt state exceeds `LLM_CACHE_RAM`.
- The README documents that sessions above ~123K tokens skip the prompt cache at the default cap.

Consequence: 256K remains available, but the prompt cache is only effective up to ~123K tokens.
`LLM_CTX=65536` is the supported profile when cache reuse matters more than window size; raising
`LLM_CACHE_RAM` is possible but competes with CPU-resident experts on a 16 GB host.
