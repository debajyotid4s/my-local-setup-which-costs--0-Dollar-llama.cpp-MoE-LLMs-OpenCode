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

## ADR-019 — wakeupdas: a Go CLI that wraps the setup scripts

Setting up or re-verifying this stack meant running six numbered scripts in order and watching for
silent failures: a llama.cpp build too old for the model, a truncated GGUF shard, a
`~/.config/opencode` deployed from an older revision. Decision: add `tools/wakeupdas`
(working name `llmctl`, renamed when the daily verb became `up`), a dependency-free Go CLI
(stdlib only, installed to `~/.local/bin`, no external installs) whose verbs wrap the existing
scripts — the scripts stay the single source of truth for launch flags and policy (chosen
design: wrap, not replace):

- bare `wakeupdas` — prints the subcommand menu, exit 0 (the entry point for the daily flow).
- `check` — preflight: repo root, both GGUF shards (presence + size), llama-server build
  >= b12969 with Qwen4 flags, GPU, runtime deps (hf/jq/curl/python3), build deps (git/cmake/go,
  WARN-only), opencode 2.x, deployed config vs repo (mirrors 04's install list), port/health.
  PASS/FAIL/WARN per line, `--json`, exit 1 on required failure.
- `install` — runs only the scripts whose checks failed, in README order (01 -> 02 -> 03 -> 04),
  prints `keep` for satisfied steps (matching requirements are never touched), then re-runs
  `check` so the end state is observed, not assumed.
- `up` — the daily command: preflight, auto-fix (same shared step logic as `install`), then
  starts `qwen4-35b-a3b/llm-up.sh` and streams **simple logs** — only lines matching
  error/warn/failed/oom reach the terminal; the full stream goes to `~/llm-server.log`
  (the Go process owns the log file; the script's tee is disabled via env). On `/health=200`
  it prints a connected summary: model id, context size, and a wiring verdict
  (`wiringStatus`) proving the deployed `opencode.json` baseURL port and model id match the
  live server. `--raw` bypasses the filter. Signals are handled by wakeupdas (own process
  group, forwarded to the child), so Ctrl+C and `stop` both shut down cleanly.
- `stop` — delegates to `llm-stop.sh`, runnable from any other terminal; `status` shows
  /health, model id, context, wiring, llama.cpp version, VRAM.

Root discovery: `WAKEUPDAS_ROOT`, walk up from cwd, then the compile-time source location.
Build: `cd tools/wakeupdas && go build -o wakeupdas . && install wakeupdas ~/.local/bin/`
(Go >= 1.24, no module dependencies).
Consequence: setup failures became named FAIL lines with a fix command. The first live run
caught build 12298 < 12969 and six drifted deployed config files in one pass; running
`install` then exposed the CUDA issue recorded in ADR-020. Verified by
`cd tools/wakeupdas && go test ./...` (10 tests) plus the live run.

## ADR-020 — Build prefers an installed CUDA 12.x for sm_70 and refreshes stale CMake caches

`02-build-llama-cpp.sh` took nvcc from PATH. This machine has CUDA 13.5 as `/usr/local/cuda`
first on PATH with CUDA 12.9 installed alongside it; CUDA 13 dropped offline Volta (sm_70)
compilation, so the build died at configure time. Forcing 12.9 via `CUDACXX` then failed at
compile time too: CMake's cache still pinned `CMAKE_CUDA_COMPILER` to the 13.5 nvcc
(`nvcc fatal: Unsupported gpu architecture 'compute_70'`).
Decision: when `ARCH=70` and the PATH nvcc is not CUDA 12, `02` searches
`/usr/local/cuda-12*/bin/nvcc` and automatically prefers a real 12.x (warning when it
redirects); the final guard still dies if no 12.x exists anywhere. Before configuring, the
script compares the cache's `CMAKE_CUDA_COMPILER` (readlink-resolved) against the chosen nvcc;
on mismatch it reconfigures with `cmake --fresh` (CMake >= 3.24; otherwise it deletes
`CMakeCache.txt`) so the compiler change actually takes effect. The deprecated
`-DLLAMA_CURL=ON` flag was dropped (upstream ignores it now).
Consequence: the build is self-healing on multi-CUDA hosts; the old silent failure mode
(configure succeeds, compile dies deep in ggml-cuda) is now a warning plus one fresh configure.

Addendum (same day, found by the first realtime `wakeupdas up`): compiling with 12.9 was not
enough. CMake resolved the *toolkit* separately (`CUDAToolkit_NVCC_EXECUTABLE` =
`/usr/local/cuda/bin/nvcc`, i.e. 13.5), so `libggml-cuda.so` linked `libcublas.so.13`/
`libcudart.so.13` with a RUNPATH into cuda-13.5 while the cubins were built for sm_70 by
nvcc 12.9. The model loaded, then the first decode aborted in `cublasCreate_v2`
("the function requires an architectural feature absent from the device") — CUDA 13 has no
Volta code. Decision: `02` now derives `CUDA_ROOT` from the chosen nvcc, exports and passes
`-DCUDAToolkit_ROOT="$CUDA_ROOT"` so compile and link use one toolkit, and the stale-cache
check also compares `CUDAToolkit_NVCC_EXECUTABLE` against the chosen nvcc (a mismatch forces
the same `--fresh` reconfigure). Verified by rebuilding and re-running the live inference.

## ADR-021 — Qwen4 thinking controls verified: `thinking_budget_tokens` is enforced server-side

The Qwen4 migration left an open question (setup-phases, Qwen4 section): does the template honour
`enable_thinking`, and is `thinking_budget_tokens` honoured — or are the per-request budgets of
ADR-003 cosmetic? Verified on the live server (build 13005):

- The rendered chat template (11,373 bytes from `GET /props`) references `enable_thinking` (×10)
  and `reasoning_effort` (×15, including a conflict check against `enable_thinking`) but contains
  no `budget*` variable at all. So the budget is not a template input.
- The server reads it anyway: `server-common.cpp:1780-1781` parses `reasoning_budget_tokens` with
  `thinking_budget_tokens` as the fallback key, and — only when the rendered session produced
  thinking end tags (line 1786) — passes it to the sampling layer (`server-schema.cpp:355`,
  `server-context.cpp:3107-3114`), which force-ends the thinking block at the budget.
  `reasoning_effort` is parsed at `server-common.cpp:1747-1765`; `none`/`off` disables thinking
  (the FAST path relies on this).
- Live A/B, identical prompt ("estimate grains of sand covering Earth's beaches", max_tokens 3000,
  temp 1.0): with `thinking_budget_tokens: 250` the model produced 1477 completion tokens total
  (914 reasoning chars) and a complete answer; without a budget it spent all 3000 tokens on
  reasoning (8364 chars) and never reached an answer. The budget cut thinking short and forced the
  answer — it is a real ceiling, not a cosmetic field.
- Side observation: the repeat of the same 44-token prompt hit `cached_tokens: 40` — prompt-cache
  reuse works at small sizes (consistent with ADR-009's ~123K ceiling).

Decision: keep the per-request budgets as sent by `adaptive-reasoning` (NORMAL 8192, DEEP 32768);
no launcher-level `--reasoning-budget` is needed. On the wire NORMAL and DEEP differ only in the
budget value (both send `enable_thinking: true`, no `reasoning_effort`) plus the plugin-side
character/repeat guards, so the budget is the real NORMAL-vs-DEEP lever and it works.
Consequence: setup-phases' thinking-controls box is ticked; runaway thinking without a budget
(observed above) is exactly what the abort watchdog exists for.

## ADR-022 — Reasoning-controller A/B: no correctness gain on this task set, real latency cost, and the DEEP gate over-fires

Proposal 3 asked whether the adaptive-reasoning controller actually helps — correctness, tests
passed, tool errors, time — not just whether the FAST/NORMAL/DEEP gates fired. Measured with
`scripts/bench-agents.sh`: five repeatable tasks (seeded bug-fix; feature+test against hidden
reference tests; needle QA in a generated ~23K-token document; test-suite report; trivial
question), each run once with the plugin on and once with `ADAPTIVE_REASONING_DISABLE=1`, each in
a pristine scratch dir, each verified by the task's own independent check — never by the model's
report. Full table: `docs/benchmarks.md`.

Results (on vs off, wall seconds): t1 783 vs 39; t2 87 vs 43; t3 46 vs 47; t4 22 vs 17;
t5 17 vs 7. Verify: 5/5 both conditions. Tool errors: 0 both conditions.

Conclusions:

1. **No correctness difference on this set** — both conditions solved all five tasks. The set is
   too easy to exercise the controller's intended benefit (deeper reasoning on hard problems);
   that side of the ledger is unmeasured, not proven absent.
2. **The latency cost is real and one-sided.** Every task was slower with the plugin, and t1 — a
   one-line `+ 1` bug — took 20x longer (783 s vs 39 s). The plugin log shows why: the turn hit
   the 4-tool-round gate and upgraded NORMAL → DEEP ("4 tool rounds"), spending a 32K-token
   budget on a trivial fix. This is exactly the concern the proposal named: the tool-round
   threshold is a heuristic, and a long turn is not necessarily a hard problem.
3. **No gate misfires in the other direction** were observed (no task needed DEEP and stayed
   NORMAL), but with n=1 per condition that is an absence of evidence, not a result.

Decision: keep the controller as-is for now — changing the gate thresholds on one slow task is
not evidence-driven — but do not claim it improves outcomes until a harder, graded task set shows
a correctness delta worth the latency. Revisit `ADAPTIVE_REASONING_TOOL_ROUNDS` only with that
data.

Harness fact recorded for future A/Bs: `opencode run` delegates to the persistent background
service, which never sees per-run environment — the first attempt's "off" rows were invalid
(policies still fired). Per-run env isolation requires `opencode run --standalone` (private
server). Verified: the off runs now log exactly one line, `disabled by ADAPTIVE_REASONING_DISABLE=1`.

## ADR-023 — Tiered step budgets, a server-side fallback, and compaction at 475K

ADR-022 kept the controller as-is because round count looked like the only depth signal. A normal
turn showed the opposite failure: steps 5–13 of one turn ran at 32,768 tokens, and an incoming
explicit "off" was overridden. A warm step should decide, not re-deliberate.

Tiers: FAST off; L0 4,096 start / 1,024 step; L1 10,240 / 4,096; L2 32,768 / 10,240. L1 triggers
on "think hard/deeply/through", a named structure, a prior-turn failure, or the failure gate. L2
needs "ultrathink", "think harder" or "max effort". The round-count gate is removed. The failure
gate promotes to L1 on two consecutive failed tools or three identical calls; three consecutive
successes drop a failure-driven L1 back to the prompt's base tier.

A body carrying `reasoning_effort`, `thinking_budget_tokens`, `reasoning_budget_tokens` or
`enable_thinking` is a user/agent variant and passes through verbatim; only the response tap and
abort watchdog are attached. The template was checked live: it accepts `reasoning_effort`
`xhigh|high|low|off` and `preserve_thinking` (default true), so explicit variants are meaningful.

Everything the plugin never rewrites now has a server-side bound: `llm-up.sh` passes
`--reasoning-budget 2048` and a wrap-up message. The CLI value is only the fallback when the
request carries no budget (ADR-003), so plugin budgets stay authoritative. The request guard rises
from 2 to 3 MiB: at ~477K tokens, 2 MiB rejects anything denser than 4.4 bytes/token, and a full
window of 5.3-bytes/token prose is ~2.65 MiB.

Compaction moves from 75% to 475,000/524,288, leaving ~49K tokens (about three max read pages).
The compaction watchdog rises from 30 to 120 minutes because a cold ~475K prefill plus a summary
decode does not fit in 30 and the old timer queued a duplicate. `LLM_MOE_CACHE_MIB` drops from
1024 to 512 (free VRAM was 132 MiB, below the 400 MiB target). `AGENTS.global.md` now states the
prefix and slot discipline: append-only history, no mid-session HANDOFF/AGENTS edits, retrieval at
the tail, one request on the slot, script/subagent rules, and no subagents above ~60K tokens unless
cache reuse is measured.

Consequence: live A/B and VRAM numbers are recorded in `docs/benchmarks.md`; the tier matrix and
fallback are verified by the plugin and launcher tests. The +512 MiB VRAM gain and the decode cost
of the smaller MoE cache are measured, not assumed.

## ADR-024 — 256K window, compaction at 87.5%, task-category L1 and an explicit effort override

The 512K window did not fit this host. On 2026-12-20 the running server (512K, `LLM_NCMOE=24`) showed
682 MiB free VRAM and 7.5 GiB of swap in use on a 16 GB-RAM machine (i3-10100, 4C/8T), and ADR-023's
benchmark measured decode falling from 33 to 9 tok/s as the KV grew. `LLM_CTX` drops to 262,144
(~1.4 GiB less Q4_0 KV), with OpenCode `limit.context/input/output = 262144/229376/32768`.

Compaction: the owner fixed the threshold at 87.5% of `limit.context` (229,376 tokens, equal to
`limit.input`) and ruled out anything lower. The plugin default, its fallback limit and the launcher's
informational value now agree (they were 475K/524K in the plugin vs 75% in the launcher). Risk accepted:
a tool loop that crosses the threshold mid-turn only compacts at the next safe point, so the 32K output
reserve is the only headroom. The compaction watchdog drops from 120 to 60 minutes (cold ~230K prefill).

Reasoning tiers follow the modification plan: L0 4,096 start / 2,048 step (was 1,024: warm steps were
cut off mid-decision), L1 12,288 / 4,096, L2 unchanged at 32,768 / 10,240. L1 also starts on a narrow
task category (investigate, research, compare options/trade-offs, across the codebase, multi-file,
migrate from/to, race condition, deadlock, memory leak, flaky test, performance regression). A
leading `effort:<fast|l0|l1|l2>` tag, written by the new `/quick`, `/think` and `/deep` commands,
overrides every other signal, so the user has a deterministic way to set depth. Workflow-phase
signals stay out: the plugin has no trustworthy phase input.

Model: UD-IQ4_XS stays. The comparison in `agentic-setup-modification-plan.md` gives it the best
accuracy of the 4-bit quants (95.2% vs BF16 95.3%), every alternative is larger, host RAM is
already swapping, and the disk has 36 GB free, too little to hold a second ~33 GB quant for an A/B.

Install hygiene: `04-install-opencode-config.sh` deploys every command and core-plugin source by
glob (matching `wakeupdas check`) and keeps one `<file>.bak` instead of a new timestamped copy per
run; 29 stale backups, the V1 `@opencode-ai/plugin` SDK, `~/opencode-v1-backup` and the V1
`~/.opencode` config were removed.

Consequence: the 256K VRAM/RAM numbers and a live compaction at 229,376 must be recorded in
`docs/setup-phases.md`; L1/L2 latency on the category trigger is unmeasured (ADR-022 risk).


## ADR-025 — Two lanes: the main session keeps slot 0, side requests get their own slot

Context: `~/llm-server.log` (~22k requests) showed the main cost of the single slot. A main session at 85–120K
tokens was evicted by a small request (title, subagent, `generate`; 400–2,500 tokens), and the next main turn
re-prefilled from zero: 187 prefills above 50K tokens, 135K average, about 1,338 minutes of prefill at ~310 tok/s.
Of the ≥20K-token cold prefills, 66 were slot switches and 35 followed server restarts. The prompt-cache fallback
cannot help, because a 256K state (~2.5 GiB) exceeds `--cache-ram 1536` and llama.cpp skips the save.

Decision:
- `LLM_PARALLEL=2` is the default. `--kv-unified` pool of `LLM_CTX + LLM_SIDE_CTX` (256K + 128K), each slot capped at
  `LLM_CTX` with `--kv-unified-per-slot`. `--no-cache-idle-slots` is mandatory: with a unified KV, idle-slot caching
  saves and clears an idle slot when another slot takes a task, which would wipe the main session.
- `adaptive-reasoning/slot-router.ts` pins each request with `id_slot`. Root sessions (primary and compaction) go to
  slot 0. Child sessions (subagents, found through `parentID`), titles and `generate` go to a sticky side slot
  (least recently used of 1..N-1). It reads `total_slots` from `/props` (30 s cache) and pins nothing when the count
  is 1 or unreadable. A caller's own `id_slot` wins. Explicit thinking variants keep their settings and only get the
  pin. `ADAPTIVE_REASONING_SLOT_ROUTING=0` turns it off.
- Slot persistence: `--slot-save-path $LLM_SLOT_DIR`. `llm-stop.sh` saves slot 0 to `main.slot` before SIGTERM (if
  idle and ≥ `LLM_SLOT_MIN_TOKENS`); `llm-up.sh` restores it in the background once `/health` is ok.
- `config/agents/researcher.md`: a global read-only research subagent (edit and shell denied), installed by 04 and
  checked for drift by `wakeupdas check`. `AGENTS.global.md` drops the "no subagents above ~60K" rule, which existed
  only because of eviction, and asks for one active main session at a time.
- Shell rules: force-push, `shutdown` and `reboot` denied; `git reset --hard`, `git clean -f`, `git restore`,
  `git branch -D`, `git stash drop`, recursive `chmod` and `chown` ask.

Supersedes ADR-013's one-slot default; the opt-in N-slot mode, `deliberate` and slot 0 = main are unchanged.

Risks: the 128K side pool is shared, so a main session above ~200K plus a subagent above ~128K can exhaust the pool;
the pool's extra KV costs ~0.7 GiB of VRAM (to measure against the ≥400 MiB idle floor). Two root sessions (two
TUIs or a script without `id_slot`) still share slot 0. Decode on two busy slots splits the GPU.

Measured (docs/benchmarks.md, 2026-12-20): lanes load with 664 MiB free at idle and ≥584 MiB under a 163K main
prompt plus a concurrent side request; routing and the slot save/restore round trip work. The same run moved the
launcher defaults to `LLM_NCMOE=22` and `LLM_UBATCH=1024`: prefill 406 → 746 tok/s and decode 20 → 30 tok/s against
24/512. Ubatch 2048 runs out of VRAM at load. The previous defaults (`LLM_NCMOE=24 LLM_UBATCH=512`) remain the fallback
when VRAM is needed elsewhere.

## ADR-026 — Context fidelity, thinking hygiene, cache-stable FAST, and one Go CLI

Context: the owner wants the setup to work like Claude Code inside, not just look like it. Four gaps remained. First,
after compaction the summary could drift from facts, and as the context grew the model lost the task it started with
("thinking poisoning"). Second, stale reasoning from earlier turns stayed in the prompt. Third, the FAST tier switched
`enable_thinking` off. Fourth, ~20 shell scripts duplicated logic that `wakeupdas` partly wrapped.

Decision:
- **Task anchor** (`deferred-compaction/anchor.ts`). A ledger `{goal, requests[], files[], checkpoints}` is kept per
  session. On compaction it is frozen into the checkpoint as a `<task-ledger>` block, so the original goal and every
  user request survive verbatim instead of being paraphrased. Every 32K tokens of growth (`CONTEXT_ANCHOR_STRIDE`), a
  `<system-reminder data-anchor>` re-states the goal near the tail, where a long-context model attends best. The
  compaction request gets `COMPACTION_RULES` as a final system message: keep facts, paths, numbers and decisions
  verbatim, and mark anything unverified. `CONTEXT_ANCHOR=0` disables it.
- **Thinking hygiene.** With `preserve_thinking=false`, reasoning before the last user message is scrubbed from
  primary, compaction and `generate` requests (not from titles). This is what the Qwen4 template does natively. Old
  chains of thought can no longer steer new turns, and they stop costing context.
  `ADAPTIVE_REASONING_PRESERVE_THINKING=1` opts out.
- **FAST = thinking on, budget 0.** `enable_thinking` is rendered into the first system block, so toggling it per tier
  changed the prefix and invalidated the whole KV cache on every FAST↔L1 switch. FAST now keeps `enable_thinking: true`
  with `thinking_budget_tokens: 0`. Thinking ends at once and the cached prefix is preserved.
- **Idle warm-up.** After `session.execution.succeeded`, the plugin sends a one-token `generate` with the same tools
  and kwargs (`ADAPTIVE_REASONING_WARM`, delay `ADAPTIVE_REASONING_WARM_DELAY_MS` = 2000). The next turn found its
  prefix cached: 0.34 s to first token, measured live.
- **/btw** stays OpenCode's native side question. It goes through `session.generate`, which the slot router already
  pins to a side lane, so it never evicts slot 0. This matches Claude Code's `/btw`: no tools, no history write.
- **Background shells.** `AGENTS.global.md` tells the agent to run long commands (builds, servers, training,
  benchmarks, downloads) with the shell tool's `background: true`, not to poll them, and to treat a timed-out
  foreground command that moved to the background the same way.
- **One Go CLI.** Every shell script is ported into `tools/wakeupdas` and deleted: `deps`, `build`, `download`,
  `deploy`, `init`, `clean`, `isolation` (the binary installed as `/usr/local/bin/opencode-isolated` runs the docker
  sandbox when invoked under that name), `up/stop/status -w/cancel/diagnose-cancel` and `bench parallel|context|agents`
  with Go verifiers. `up` spawns llama-server from `buildServerArgs`, a pure function unit-tested against fake
  `--help` text. Its argv was checked byte-identical against the running server before the old launcher was removed.
  `up --print` shows the plan without starting anything. Plugins stay TypeScript (no WASM: the plugin host is
  TypeScript, and a Go/WASM bridge would add a build step without removing any risk).
- **Fresh config on every start.** `wakeupdas up` (and `deploy --fresh`) deletes what the repo ships into
  `~/.config/opencode` (`opencode.json`, `AGENTS.md`, `commands/`, `agents/`, `plugins/`), stray `opencode.jsonc` /
  `config.json` and every `*.bak*`, then copies each file again with no backups. It keeps `node_modules`,
  `package*.json`, `service.json` and `cli.json`. It refuses a target that is not named `opencode`, so no stale
  config, removed plugin or old backup can shadow the repo. `--no-deploy` skips it.

Supersedes ADR-019's "wrap, never reimplement": the scripts no longer exist, so the CLI is the single source.

Risks: the ledger records user requests verbatim; only the goal, the last 20 requests and the last 60 files are
rendered, so older middle requests rely on the checkpoint summary.
Goal reminders cost a few hundred tokens per 32K. The warm-up uses a side request's worth of GPU time after every turn.
OpenCode 2.6 adds native `warming` and new auto-compaction behaviour; re-check both against these plugins before
upgrading from 2.4.5.

## ADR-027 — Two always-rules: 200-line code files and a README note per task

Context: the owner wants every project the agent touches to stay readable and every piece of work to leave a record.
A local model tends to grow one file without limit, and findings from research turns vanish at compaction or at the end
of a session.

Decision: `config/AGENTS.global.md` opens with two rules that apply in every project.
- Any code file the agent creates stays at or under 200 physical lines. New code for an existing large file goes into
  a new module. Generated files, lock files, data, fixtures and Markdown are exempt.
- Every change, finding or research leaves a note at `docs/notes/YYYY-MM-DD-<topic>.md` (under 40 lines: What, Why,
  Findings, Files, Verify, Open), written before the task is reported done.

The Close step of the working loop and `/verify` check both rules, and `/verify` reports each as MET or NOT MET.

Risks: these are prompt rules with no mechanical gate, so a long session can drift; `/verify` catches it after the fact.
A plugin that refuses writes over 200 lines would be a new component and waits for evidence that the rules are ignored.
Notes live in the project's `docs/`, which is committed, unlike `.agent/`.

## ADR-028 — Live hardening: turn boundaries, notice-proof reasoning, default-model compaction, mirror deploy

Context: a day of live tests (`opencode run --standalone` and a private `opencode serve` with a copy of the config,
never the owner's background service) exposed five defects that the unit tests could not see.
1. OpenCode injects user-role messages mid-turn: a background shell exiting, a `continue` after a length cut,
   "instructions changed". The plugin took "everything after the last user message" as the turn, so a continuation
   after a notice got the start budget again (4096 instead of 2048).
2. The same notices moved the Qwen template's `preserve_thinking=false` boundary, which keys on the last `role=user`.
   Every notice stripped the turn's own reasoning and re-prefilled the turn from the prompt on: 12.4K tokens in a
   short test, the whole turn in a long one.
3. Deferred compaction never fired for a session on the configured default model. `session.get()` has no `model`
   for such a session, so it stayed unmanaged. `model.list()` in 2.4 answers `{ location, data }`, so even a known
   model got no limit.
4. Compaction replaced the prefix with the summary, and the next prompt paid its whole prefill (13K tokens, ~25 s).
5. `deploy --fresh` rewrote identical files, which fired the service's file watcher and its "instructions changed"
   notice, which in turn cost the main slot's cache. `wakeupdas init` left Serena's `.serena/` untracked.

Decision:
- The prompt hook (and `session.execution.started`) owns the turn boundary: `TurnState.primaryRequests` counts
  requests since the real prompt. Only the first one gets the start budget; a notice is a continuation.
- The plugin owns past-turn reasoning. At a turn's first request it records the real prompt's index, strips
  `reasoning_content`/`reasoning` from assistant messages before it, and sends `preserve_thinking=true`. The rendering
  is byte-identical to the template's own stripping, but a notice cannot move the boundary. When the index is
  unknown (plugin reloaded mid-turn) it falls back to `preserve_thinking=false`.
- deferred-compaction learns the model from the `context` hook of every request and unwraps the `model.list()`
  envelope (bare arrays still work).
- adaptive-reasoning warms slot 0 again when `session.compaction.ended` fires.
- `deploy --fresh` mirrors: it writes only files whose bytes differ, deletes managed files the repo no longer ships,
  and prints `N files in sync (W written, U unchanged)`. `init` git-excludes `.agent/` and `.serena/`.
- `wakeupdas up` rebuilds itself first when a CLI source in `tools/wakeupdas` (tests excluded) is newer than the
  running binary. It builds to `<exe>.new`, renames it over the binary and re-executes with `WAKEUPDAS_REBUILT=1`, so
  it can never loop. Without Go, or on a failed build, it carries on with the current binary. Together with the mirror
  deploy, `up` always runs the repo's CLI and the repo's config, then starts the model.
- Testing rule: never `opencode reload` or `service restart` against the owner's service. A reload interrupted a
  pending `question` in a live session.

Measured live (V100, 2026-12-21): budgets go start 4096 then step 2048 across a background-shell notice. The cache
read climbs 12,258 → 15,838 → 15,998 across the notice; it used to fall back to ~11.8K. Compaction fires at the safe
point (28,577 tokens against a 27,125 test threshold) on slot 0. After two compactions the model restates the turn-1
requirements verbatim. Post-compaction uncached prefill drops from 13,170 to 1,351 tokens. A researcher subagent
runs on slot 1 while the main session keeps slot 0.

Risks: the warm-up goes through `session.generate`, which skips the `context` hook, so the checkpoint message that
context-anchor rewrites is not warmed (~1.3K tokens in the test; more with a larger summary). A notice still costs
one small re-prefill of its own text. The prompt index assumes the history is append-only within a turn; if
OpenCode ever rewrites mid-turn history, the index check (`role === "user"` at that index) falls back to the template.

## ADR-029 — Two root sessions get separate lanes

Context: on 2026-12-22 OpenCode auto-resumed an interrupted 167K-token session while the owner worked in another
project. ADR-025 pins every root session to slot 0, so the two evicted each other on every step: 317 s of prefill for
142 output tokens, and the other session waited 5.5 minutes for a 28 s step. `--cache-ram 1536` cannot hold a state
that size. Serena also failed to connect: upstream negotiates the 2026-07-28 MCP revision, and OpenCode's `auto`
handshake with it fails.

Decision:
- `root-lanes.ts` gives slot 0 one owner. While the owner is mid-turn, another root session runs on a side slot and
  stays there. An idle owner gives slot 0 up. A side session moves to slot 0 only at a turn start, after the owner has
  been quiet for 10 minutes. An owner silent for 45 minutes counts as gone.
- Both contexts must fit the unified pool (estimated at 3.5 bytes per token, 16K reserve); otherwise the second
  session queues on slot 0 as before.
- `/btw` follows its session's lane and never takes slot 0 from another session.
- The registry lives on `globalThis`, because OpenCode loads one plugin instance per project directory.
- The plugin now subscribes to `session.execution.interrupted` (Esc releases the lane) and to
  `session.compaction.ended`, which had a handler but no subscription.
- Serena is pinned to `"protocol": "legacy"`.

Risks: with two slots, a subagent or title still evicts the second session on slot 1. Separate OpenCode processes
(`run --standalone`) do not share the registry. `wakeupdas stop` saves only slot 0.

## ADR-030 — Slot 0 is leased to the first open project

Context: ADR-029 gave slot 0 to whichever root session sent the first request. After a restart that was a session
OpenCode had resumed by itself, in a project the owner did not have open, while their real work ran on slot 1.

Decision (owner's rule; replaces ADR-029's owner selection, the rest of ADR-029 stands):
- The lease belongs to a project directory. The first open project used after llama-server starts gets it. While it is busy it
  keeps it. When it is idle (turn over, or waiting on a `question`), the next open project to start a turn takes over;
  if none asks, nothing changes. Closing the project or restarting llama-server also ends the lease.
- Open means an `opencode` client process, not `opencode serve`, runs in the project folder (`project-presence.ts`
  scans `/proc`, cached 2 s). A closed project cannot take the lease with an auto-resumed session.
- OpenCode resumes every unfinished session at service start and has no setting against it. `resume-guard.ts` stops a
  root session whose project is closed and that got no prompt since the service started, before it reaches the model.
  `ADAPTIVE_REASONING_RESUME_CLOSED=1` turns the guard off.
- An open project whose session was auto-resumed holds the lease only until a user prompt arrives in another project.
- A session changes lane only at a turn start, because the move costs one full prefill.
- Where presence cannot be read, a lease ends after 10 quiet minutes.
- Inside the leased project sessions follow the same busy/idle rule, without ADR-029's 10-minute wait.

Risks: alternating prompts between two open projects hands slot 0 back and forth, one full prefill each time. The
lease lives in the OpenCode service, so restarting the service also starts over.
