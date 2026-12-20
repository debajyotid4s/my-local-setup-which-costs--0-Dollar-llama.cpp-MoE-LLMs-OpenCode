# This setup vs Claude Code — how each works inside

Checked 2026-12-20 against Claude Code's public command reference and OpenCode's changelog. "Same mechanism" means the
same internal idea, not the same quality: the gap is the model (a 3B-active local MoE against a frontier model), and
no plumbing closes it. The aim here is to make sure the plumbing is never the bottleneck.

| Area | Claude Code | This setup | Status |
|---|---|---|---|
| Agent loop | Model ↔ tools loop; the model decides when it is done | OpenCode 2.4.5 loop, same shape; `AGENTS.global.md` completion protocol | Same mechanism |
| Thinking control | Adaptive/extended thinking; budget per request; effort levels | `adaptive-reasoning`: FAST/L0/L1/L2 per prompt, one-way upgrade gates on tool evidence, `/quick` `/think` `/deep`, loop guard cuts repeated reasoning | Same idea, explicit tiers |
| Old reasoning in context | Earlier thinking blocks are dropped from later turns | Scrubbed before the last user message (`preserve_thinking=false`, ADR-026) | Same |
| Prompt caching | Server-side prompt cache; stable prefix ordering | llama.cpp slot KV + `--cache-ram`; FAST keeps the template prefix (ADR-026); idle warm-up; slot 0 saved/restored across restarts | Same idea; local cache is one session deep |
| Compaction | Auto-compacts near the window (`/autocompact` sets the point); summary replaces history | `deferred-compaction` at 87.5% (229,376 of 256K), only at safe points (never mid-tool-call) | Same trigger; safer timing |
| Remembering the original task | Summary + persistent todo list; system reminders re-inject state | Frozen `<task-ledger>` in every checkpoint (goal + requests verbatim) and a goal reminder every 32K tokens | Same mechanism |
| Project memory | `CLAUDE.md` (user/project), auto memory | `AGENTS.md` (global/project), `.agent/HANDOFF.md` auto-loaded, `SCRATCH.md` journal, `/handoff` | Same idea, files only |
| Side question `/btw` | No tools, answers from the current context, not written to history | OpenCode's native `/btw` → `session.generate`, pinned to side lane 1 so slot 0 keeps its cache | Same |
| Subagents | Separate context; result returned to the parent | OpenCode child sessions, routed to side lanes; `researcher` and `reviewer` read-only agents | Same; one side lane at a time |
| Background commands | `run_in_background`, notified on exit, no polling | Shell tool `background: true`; rules say no polling; timed-out commands move to background | Same |
| Planning | Plan mode, todo list | `/plan` writes `.agent/PLAN.md` with done-when checks; `/verify` runs them | Same idea, file-based |
| Permissions | Allow/ask/deny rules per tool and command | `opencode.json` permission rules: destructive git/rm ask or deny | Same |
| Sandbox | OS sandbox for shell | Optional `opencode-isolated` (docker, `--network none`, read-only mount) | Coarser |
| MCP | Built in | Built in (arXiv, Serena, GitHub read-only, HF planned) | Same |
| Parallel work | Many subagents in parallel | 2 lanes on one V100 (`LLM_PARALLEL`); more lanes cost VRAM | Hardware-bound |
| Context window | Up to 1M | 256K main + 128K side pool | Hardware-bound |
| Speed | Cloud | ~30 tok/s decode, ~750 tok/s prefill (benchmarks.md) | Hardware-bound |

## What is deliberately different

- **Compaction waits for a safe point.** A local summary pass costs minutes, so it never interrupts a tool chain.
- **Tiers are explicit.** A small model over-thinks easy prompts and under-thinks hard ones; a classifier with gates
  that only upgrade is more predictable than letting the model choose.
- **The server is part of the system.** `wakeupdas` owns the launcher, slot persistence and cancellation. Claude Code
  has no equivalent because its server is not your problem.

## Known gaps

- Model quality: tool-call accuracy and long-horizon planning are the ceiling. Measure with `wakeupdas bench agents`.
- One active main session at a time (two TUIs share slot 0).
- OpenCode 2.6 (2026-12-17) reworks auto-compaction and adds config-level `warming`; this stack is pinned to 2.4.x
  until both are checked against `deferred-compaction` and the warm-up.
