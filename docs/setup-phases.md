# Phase checklist

Update this file as acceptance checks pass. Do not add components outside the stack table
until Phase 4 names a need.

## Phase 1 — Stable foundation

- [x] `wakeupdas up` starts; `/health` returns ok (previously verified)
- [x] VRAM steady state recorded: 15,435 MiB used / 949 MiB free on 16 GB V100 (above the 10–14 GB expectation; `LLM_NCMOE` tuning candidate)
- [x] `v100/ornith-1.5-35b-a3b-iq4-xs` resolves in OpenCode; live context checked via `/slots`
- [x] 256K profile verified: `slots[0].n_ctx=262144`, `limit.context/input/output = 262144/229376/32768`, compaction at 196,608
- [x] Tool round-trip: read four plugin files plus `AGENTS.md`, reported line counts
- [x] Git workflow: branch `agent-test`, edit `note.txt`, commit `e1bdf08`
- [x] deferred-compaction loads in server log
- [ ] `wakeupdas stop` clean shutdown, no orphan

## Phase 2 — Agent intelligence

- [x] adaptive-reasoning controller created (`index.ts`, `adaptive-reasoning.ts`, pure policy/guard modules) and loaded
- [x] FAST/NORMAL/DEEP policies verified live (log + reasoning blocks)
- [x] budget fields 8192/32768 verified in integration tests; DEEP budget 32768 verified live with reasoning stream
- [x] Gate 1 verified live: `upgrade FAST -> NORMAL … tool result detected`
- [x] Gate 2 verified live: `upgrade NORMAL -> DEEP … 6 tool rounds`
- [x] two-strike identical tool failure verified live (one `repeated failure read x2` line; changed approach)
- [x] global completion protocol written to `config/AGENTS.global.md` and deployed
- [x] Reviewer agent created by `wakeupdas init`

## Phase 3 — Real-world capabilities

- [x] Context7 MCP configured and loaded (tools visible in Code Mode)
- [x] Context7 live doc retrieval verified (`/mongodb/docs`, listDatabases)
- [x] Playwright MCP configured and loaded
- [x] Playwright live page read verified (`https://example.com`)
- [x] Docker `--network none` isolated execution verified (`isolated-ok`; workspace read-only write fails; network `wget example.com` fails with `bad address`)
- [ ] Tailscale only if remote access is required

## Phase 4 — Evaluation

- [x] greeting 2 s, no reasoning tokens (FAST with both switches)
- [x] single-file edit + commit 22 s (branch `add-timing`, `66bf956`)
- [ ] multi-file refactor completes unattended
- [ ] debugging task >= 4 rounds triggers Gate 2 and resolves
- [ ] >100K token session compacts at 75% without `/new`
- [ ] repeated failing tool call stops at 2
- [ ] VRAM/RAM steady state recorded; `LLM_NCMOE` tuned if needed
- [ ] all findings written to `docs/decisions.md`

## Phase 5 — Control and parallelism (verify on the machine; none of this ran against a live OpenCode/GPU yet)

- [ ] `wakeupdas diagnose-cancel` run once; result recorded in `docs/decisions.md` (ADR-011)
- [ ] Esc x2 (with a pause), `/stop` and `wakeupdas cancel` each tried on a long prefill; log shows `abort: slot released`
- [ ] adaptive-reasoning log shows a new prompt resetting to NORMAL/FAST after a DEEP turn
- [ ] `LLM_PARALLEL=4 wakeupdas up`: loads, `/slots` has 4 entries, free VRAM >= 400 MiB at idle
- [x] ADR-025 lanes: default launch shows `total_slots` 2, free VRAM >= 400 MiB; adaptive-reasoning log shows `route title …: slot 1` and root turns on slot 0; a subagent no longer causes a full main re-prefill in `~/llm-server.log`
- [x] ADR-025 persistence: `wakeupdas stop` writes `main.slot`; next `wakeupdas up` logs a successful restore and the first main turn reuses the cache
- [x] ADR-025 tuning: ubatch 512/1024/2048 and `LLM_NCMOE` 24 vs 22 measured; defaults recorded in `docs/benchmarks.md`
- [ ] `wakeupdas bench parallel`: aggregate tokens/s for 3 concurrent requests recorded
- [ ] `deliberate` returns a verdict on a real decision; Esc cancels all paths
- [ ] edit of an unread file is refused with "Read-before-edit"; the same edit succeeds after a read
- [ ] agent calls `question` for a dependency or API-shape choice instead of deciding

## Phase 6 — Working loop (try on one real task before keeping it)

- [ ] `/plan <small real task>` writes `.agent/PLAN.md` with runnable done-when checks and stops for a go-ahead
- [ ] the agent updates sub-task statuses and the attempts table while working
- [ ] after a deliberately failing check, it states one hypothesis, changes one thing, and stops after the retry limit
- [ ] `/verify` quotes real command output per check; a check it did not run is reported NOT MET
- [ ] a model script gets `--smoke` (CPU, 2 steps, checkpoint round-trip) and it passes
- [ ] note which steps the model skipped or ignored; that list decides what, if anything, needs mechanical enforcement

## Qwen4-35B-A3B migration (2026-12-05; config done, live verification pending — models downloading)

Config-side changes are in place per ADR-018: launcher (512K/Q4_0/Engram), build flags,
download script, `opencode.json` limits, 3 MiB guard, docs. Not yet verified on the machine:

- [x] llama.cpp ≥ b12969 builds with `-DGGML_CUDA_FORCE_MMQ=ON` and `-DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0"` — build 13005; CMakeCache.txt shows `GGML_CUDA_FORCE_MMQ:BOOL=ON` and `GGML_CUDA_FA_QUANTS:STRING=q4_0-q4_0;q8_0-q8_0`
- [x] `wakeupdas download` fetches both shards (shard 1 ≈ 20.5 GB, shard 2 ≈ 11.5 GB) — both present: 20,516,282,464 + 11,520,258,240 bytes
- [x] `wakeupdas up` starts; `/health` ok; Engram stays off VRAM (`--lazy-mode on -ot per_layer_token_embd=CPU`) — `/health` ok; live argv has `--lazy-mode on --override-tensor per_layer_token_embd=CPU`
- [x] `slots[0].n_ctx=524288`, `limit.context/input/output = 524288/458752/65536`, compaction at 393,216 — `/slots` n_ctx=524288; `config/opencode.json` limit 524288/458752/65536; boot banner "client threshold ~393216"
- [x] `v100/qwen4-35b-a3b-ud-iq4-xs` resolves in OpenCode and matches `--alias` — up summary "v100/qwen4-35b-a3b-ud-iq4-xs → http://127.0.0.1:8080/v1 ✓ wired"; live argv `--alias qwen4-35b-a3b-ud-iq4-xs`
- [x] Qwen4 template honours `enable_thinking`; check whether `thinking_budget_tokens` is honoured (otherwise budgets are cosmetic — record in `docs/decisions.md`) — template (`/props`) references `enable_thinking` ×10 and `reasoning_effort` ×15 but no `budget*` variable; the server reads `thinking_budget_tokens` as a fallback for `reasoning_budget_tokens` (server-common.cpp:1780) and enforces it in the sampling layer. Live A/B: budget=250 → answer in 1477 tokens (914 reasoning chars); no budget → all 3000 tokens spent reasoning, no answer. Budgets are real — see ADR-021
- [ ] sampling live: thinking temp 1.0; non-thinking 0.7/0.8 + presence_penalty 1.5 — thinking half observed live (`Sampling: temp=1.0 top_p=0.95 top_k=20 min_p=0.0`); non-thinking defaults still only source-verified (`tools/wakeupdas/launch.go` parseLaunchEnv, unit-tested), needs an `LLM_THINKING=0` boot
- [ ] VRAM/RAM at 512K: KV ≈ 2.81 GiB (Q4_0), `LLM_NCMOE=24` placement tuned, free VRAM ≥ 400 MiB idle — idle observed 15871/16384 (513 free) and `--n-cpu-moe 24` in argv; KV figure still to be isolated in the bench run
- [ ] a long session compacts at 475,000 without the 3 MiB guard rejecting the summary request
- [x] `wakeupdas check` fully green after `wakeupdas install` (rebuild >= b12969, config redeployed) — `wakeupdas up` reports "checks passed (9/9)"; build 13005; deployed `~/.config/opencode/opencode.json` byte-identical to `config/opencode.json`
- [x] `wakeupdas up` live E2E: connected summary shows model id + ctx 524288 + `✓ wired`,
      simple logs on screen, `wakeupdas stop` from a second terminal shuts down cleanly — E2E 2026-12-05/06

## Tiered budgets and 475K compaction (2026-12-07, ADR-023)

- [x] Tier matrix (FAST/L0/L1/L2), start/step budgets, failure gate, explicit-variant pass-through — policy 12/12, controller 15/15
- [x] `LLM_REASONING_BUDGET=2048` + wrap-up message in the launcher and the Docker CMD (fallback only)
- [x] Request guard 3 MiB; compaction 475,000/524,288; watchdog 120 min — state 20/20, plugin 4/4
- [x] `LLM_MOE_CACHE_MIB=512`; wakeupdas warns below 400 MiB free and prints the `up` discipline notice — `go test ./...` ok
- [x] AGENTS.global.md: prefix/slot/script/subagent rules
- [ ] Live fallback A/B: raw request without a budget answers in <120 s, `predicted_n <= ~2300`
- [ ] `wakeupdas bench context 131072`: free VRAM >= 400 MiB with the smaller MoE cache
- [ ] `wakeupdas bench agents`: verify 5/5 both conditions; on/off ratio <= 1.5 on t1,t2,t4,t5 (record in benchmarks.md)

## Context fidelity, thinking hygiene and the Go CLI (2026-12-20, ADR-026)

- [x] anchor: ledger frozen into the compaction checkpoint; goal and files recalled after compaction (live, private `opencode serve`)
- [x] FAST keeps `enable_thinking: true` with budget 0; FAST↔L1 switches keep the cached prefix
- [x] idle warm-up: next turn 0.34 s to first token (live)
- [x] reasoning before the last user message is scrubbed (unit tests; titles untouched)
- [x] all shell scripts ported to `wakeupdas` and deleted; `go vet` + `go test ./...` ok; `up` argv byte-identical to the running server
- [x] `wakeupdas deploy`: 18 files in sync, one `.bak` per changed file
- [ ] 32K goal reminder observed in a live long session (unit-tested only)
- [x] agent uses `background: true` for a long command in a live session (2026-12-21: started, curled, killed by PID; and sleep+write, then read on exit)
- [ ] `/btw` during a busy main turn answers from slot 1 (`route generate …: slot 1` in the log)
- [ ] `wakeupdas bench agents` rerun with the Go verifiers (t4 now accepts node's `ℹ pass` output)

## Live hardening (2026-12-21, ADR-028)

- [x] start budget once per prompt, step budget after a mid-turn notice (live: 4096 then 2048 ×5 across a background-shell exit)
- [x] cache read stays monotonic across a notice (live: 12,258 → 15,838 → 15,998)
- [x] researcher subagent on slot 1 while the main session keeps slot 0 (live)
- [x] deferred compaction fires for a default-model session at the safe point, on slot 0 (live, private `opencode serve`, small test limit)
- [x] turn-1 requirements restated verbatim after two compactions (live)
- [x] warm-up after a turn and after compaction (live; the summary message itself is not warmed, see ADR-028)
- [x] `deploy --fresh` idempotent (second run: 0 written), `init` excludes `.serena/` (unit tests)
- [ ] the same at real scale: compaction at 229,376 tokens in a daily session

## Slot 0 lease and closed projects (2026-12-22, ADR-029, ADR-030)

- [x] two running sessions on separate slots: next step reads 629 and ~1,060 new tokens, not 167K (live)
- [x] an auto-resumed session of a closed project is stopped before the model; the open one resumes on slot 0 (private `opencode serve --service`, dummy model)
- [x] serena connects with `"protocol": "legacy"` (live)
- [ ] an idle project hands slot 0 to the next open project (unit-tested only)
- [ ] closing a project releases slot 0 (unit-tested only)
