# Phase checklist

Update this file as acceptance checks pass. Do not add components outside the stack table
until Phase 4 names a need.

## Phase 1 — Stable foundation

- [x] `llm-up.sh` starts; `/health` returns ok (previously verified)
- [x] VRAM steady state recorded: 15,435 MiB used / 949 MiB free on 16 GB V100 (above the 10–14 GB expectation; `LLM_NCMOE` tuning candidate)
- [x] `v100/ornith-1.5-35b-a3b-iq4-xs` resolves in OpenCode; live context checked via `/slots`
- [x] 256K profile verified: `slots[0].n_ctx=262144`, `limit.context/input/output = 262144/229376/32768`, compaction at 196,608
- [x] Tool round-trip: read four plugin files plus `AGENTS.md`, reported line counts
- [x] Git workflow: branch `agent-test`, edit `note.txt`, commit `e1bdf08`
- [x] deferred-compaction loads in server log
- [ ] `llm-stop.sh` clean shutdown, no orphan

## Phase 2 — Agent intelligence

- [x] adaptive-reasoning controller created (`index.ts`, `adaptive-reasoning.ts`, pure policy/guard modules) and loaded
- [x] FAST/NORMAL/DEEP policies verified live (log + reasoning blocks)
- [x] budget fields 8192/32768 verified in integration tests; DEEP budget 32768 verified live with reasoning stream
- [x] Gate 1 verified live: `upgrade FAST -> NORMAL … tool result detected`
- [x] Gate 2 verified live: `upgrade NORMAL -> DEEP … 6 tool rounds`
- [x] two-strike identical tool failure verified live (one `repeated failure read x2` line; changed approach)
- [x] global completion protocol written to `config/AGENTS.global.md` and deployed
- [x] Reviewer agent created by `05-init-project.sh`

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

- [ ] `scripts/diagnose-cancel.sh` run once; result recorded in `docs/decisions.md` (ADR-011)
- [ ] Esc x2 (with a pause), `/stop` and `scripts/llm-cancel.sh` each tried on a long prefill; log shows `abort: slot released`
- [ ] adaptive-reasoning log shows a new prompt resetting to NORMAL/FAST after a DEEP turn
- [ ] `LLM_PARALLEL=4 ./llm-up.sh`: loads, `/slots` has 4 entries, free VRAM >= 400 MiB at idle
- [ ] `scripts/bench-parallel.sh`: aggregate tokens/s for 3 concurrent requests recorded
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
