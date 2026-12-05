# Architecture decision records

## ADR-001 — One model, one slot (default; opt-in parallel mode is ADR-013)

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

## ADR-004 — One-way gates (scope narrowed to a single turn by ADR-010)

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

## ADR-010 — Gates and policy are per turn; DEEP must not be shallower than NORMAL

Review of the controller found three defects, each reproduced by a test that fails on the old code:
1. `countToolRounds` / `hasToolResult` ran over the whole request, which carries the entire history, so after
   four tool results anywhere in a session every later request was DEEP, and FAST could never apply again.
2. The prompt hook merged the new classification with `higherPolicy`, so the policy never went down across prompts.
   Together: after the first hard task a session stayed at a 32,768-token budget for good.
3. DEEP's safety cap was 24,000 characters (about 6k tokens) while NORMAL had no character cap and an 8,192-token
   budget, so DEEP reasoned less than NORMAL.
Decision: classify afresh on every user prompt; gates count only messages after the last user message and still only
ratchet upward inside the turn; DEEP's cap is 120,000 characters and a test asserts DEEP >= NORMAL.
Consequence: a session returns to NORMAL/FAST after a hard turn, so thinking time is spent where the task needs it.

## ADR-011 — Pass-through stream tap and abort watchdog

The SSE tap used `response.clone()`. A tee'd stream is cancelled upstream only when both branches are cancelled, so a
background reader could keep the socket to llama.cpp open after OpenCode stopped reading, and llama.cpp releases a slot
only when the connection closes. The tap is now an in-line `TransformStream`; a cancel from the consumer travels back to
the socket (tested). After an abort the controller polls `/slots` and logs the release time or `STILL BUSY`, with an
optional restart command for single-slot servers. README's earlier claim that "llama.cpp has no HTTP cancel" is not
supported by upstream behaviour (mainline logs `cancel task` on disconnect); `scripts/diagnose-cancel.sh` measures it on this build.

## ADR-012 — Interrupting a turn

OpenCode's interrupt keybind acts on the second press of the key within about a second, and two Escape bytes that reach
the terminal together are read as one key (anomalyco/opencode#67359, #53653); a VS Code terminal makes that easy to hit.
Order of tools: (1) press Esc, pause about half a second, press Esc again; (2) `/stop` (`session-control`, uses
`session.interrupt`); (3) `scripts/llm-cancel.sh` (destroys the TCP connections, llama.cpp frees the slot);
(4) `llm-stop.sh` + `llm-up.sh`. Run `scripts/diagnose-cancel.sh` once to learn which layer fails.

## ADR-013 — Parallel slots, opt-in (the `deliberate` plugin installs only with OPENCODE_EXTRAS=1)

Amends ADR-001. `LLM_PARALLEL=N` starts N slots with `--kv-unified` (one shared pool; without it each slot would get
LLM_CTX/N). Slot 0 belongs to the main agent; the `deliberate` tool and subagents use the others, and `deliberate`
pins `id_slot` to 1..N-1 so the main KV state is never evicted. The default stays 1 because VRAM headroom is about 1 GiB
and the gain is unmeasured on this machine: run `scripts/bench-parallel.sh` and check free VRAM before adopting it.
`deliberate` refuses on a single slot (it would force a full re-prefill of the main conversation).

## ADR-014 — Ask-or-verify layers (decision-gate plugin installs only with OPENCODE_EXTRAS=1)

Status: unproven. No evidence yet that these change this model's behaviour; they are enabled by the installer only on request. The permission rules and the AGENTS.global.md protocol are on by default and are the first thing to loosen if they ask too often.

A rule in AGENTS.md fades after long contexts and compaction. Four layers now back it: (1) a short static protocol is
injected into the system prompt of primary agents on every request; (2) `deliberate` turns disagreement between
independent samples into a `split`/`needs_user` verdict that tells the agent to call `question`; (3) a read-before-edit
ledger refuses edits to existing files that were not read this session; (4) static permission rules ask before
dependency changes, history rewrites, config/lock files and paths outside the project (V2's default policy allows
`external_directory` silently). Not done: a hard "approved plan before first edit" gate; revisit if the model still
decides alone after this.

## ADR-015 — A working loop, not a checklist

Review against the core agent loop (frame, decompose, research, implement, verify, iterate, keep state) found the setup
had the inspect/implement/test steps as a linear checklist and little else: no testable definition of done, no
decomposition or ordering, no structured state, no bounded retry policy, and only `/handoff` as a command.
Added: `AGENTS.global.md` "Working loop" (done-when checks first; sub-tasks by dependency and risk; ground unknowns;
one hypothesis and one change per retry; 2 attempts per hypothesis, 3 hypotheses per sub-task, then report);
`.agent/PLAN.md` ledger (not auto-loaded, so it does not touch the prompt cache); `/plan` (decompose, write the plan,
stop for go-ahead) and `/verify` (run every check, quote output, call `reviewer`); a Python train/eval/infer section
(shared data and model modules, `--smoke` with checkpoint round-trip on CPU, V100 has no native bf16, the GPU is nearly
full while llama.cpp runs). Not done, and honest limits: all of it is prompting and structure, so adherence by a
3B-active IQ4_XS model is unmeasured; no hard gate stops the agent from claiming done without evidence (candidate
for a later plugin only if /verify is skipped in practice); no dedicated researcher/explorer agents (the built-in
`explore` is referenced "if available"; unverified in this OpenCode build).

## ADR-016 — Skip compaction for over-window sessions

`deferred-compaction`'s `tick()` returned a session for compaction whenever `promptTokens >= 0.75 × limit`,
with the comment "Failures retry forever with a capped backoff". When `promptTokens > limit` the compaction
summary request itself exceeds the context window, so it can never succeed: the session wedged behind an
impossible request, retrying forever.
Decision: `tick()` skips a session while `promptTokens > limit` and sets an `overWindow` flag (cleared when
the count drops back, e.g. after `/new` or a revert). `plugin.ts` logs each over-window session once so the
state is visible instead of silent.
Consequence: an over-window session is no longer compacted — it is reported and left for the user to resolve
(`/new`, manual compaction, or a revert). The retry loop can no longer spin forever.

## ADR-017 — The request size guard covers compaction and is token-aware

The oversized-request guard ran only for `kind === "primary"`, so a compaction request (which carries the
whole history and can be just as oversized) bypassed it. The default was also loose: 4 MiB ≈ 1M tokens, far
above the 256K window.
Decision: the guard now covers `primary` and `compaction`; the reasoning policy still applies to `primary`
only (a summarisation request must not get thinking-budget fields). The default dropped to 1 MiB
(1048576 bytes), which sits at roughly 262,144 tokens at the ~4 bytes/token ratio observed on this model,
so it rejects requests that would exceed the window while allowing legitimate near-limit ones (a compaction
at the 196,608-token threshold is ~672 KiB). The rejection message now states the estimated token count.
Consequence: an oversized compaction request is rejected with a clear message instead of failing cryptically
at the server; `ADAPTIVE_REASONING_MAX_REQUEST_BYTES` remains the tuning knob.

## ADR-018 — Migrate to Qwen4-35B-A3B; default window 512K

Ornith-1.5-35B-A3B (256K) is replaced by Qwen4-35B-A3B UD-IQ4_XS: native 1,048,576 tokens, two
GGUF shards (20.5 GB main + 11.5 GB Engram/PLE table), hybrid layout where only the 10 QSA layers
keep a growing KV cache (Q4_0 ~5,760 bytes/token -> 512K ~2.81 GiB; Q8_0 would be ~5.31 GiB).
Decision: default operating point 512K — `LLM_CTX=524288`, OpenCode limits 524288/458752/65536,
deferred compaction at 393,216 (75%); launcher validation ceiling raised to the native 1,048,576.
K/V defaults Q8_0 -> Q4_0 (build compiles q4_0/q8_0 FA kernels plus MMQ for SM70), `LLM_NCMOE`
18 -> 24, thinking temp 0.6 -> 1.0 with non-thinking gaining presence_penalty 1.5 (Qwen4 model
card). The Engram table is pinned CPU-side and read lazily (`--lazy-mode on
-ot per_layer_token_embd=CPU`; disable with `LLM_ENGRAM=0`). llama.cpp must be >= b12969
(PR #33626); the Dockerfile pins b12973. The adaptive-reasoning guard default rises 1 MiB -> 2 MiB
so the compaction request at ~393K tokens (~1.5 MiB at 4 bytes/token) is not rejected — the guard
exists to stop requests that cannot fit the window, not to block a legitimate summary (follow-on to
ADR-017). The launcher moved from `scripts/ornith-1.5-35b-a3b/` to `scripts/qwen4-35b-a3b/`.
ADR-009's "keep 256K" is superseded for the window only; its input-mitigation rules (@-attach ban,
size guard) remain.
Consequence: config-side migration is complete and offline-tested (51/51 plugin tests), but it is
unverified on hardware — see the Qwen4 pending checklist in setup-phases.md (template
`thinking_budget_tokens` support, actual KV/RSS sizes, NCMOE fit). Historical ADRs keep their
Ornith-era numbers.
