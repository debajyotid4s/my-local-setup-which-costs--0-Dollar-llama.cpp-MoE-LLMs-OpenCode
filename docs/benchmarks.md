# Live benchmarks — Qwen4-35B-A3B on V100 16 GB

Every number below was produced on this machine by the command shown. A number is only listed
once observed; expected/design values are marked as such.

## Baseline (2026-12-06, `wakeupdas up`, stock `LLM_*` defaults)

| metric | value | how |
|---|---|---|
| model load → `/health` ok | 1 m 52 s | `wakeupdas up` summary |
| llama-server build | 1.1.1-dev build 13005, commit 0a069810e | `llama-server --version` |
| idle VRAM | 15871 / 16384 MiB used (513 MiB free) | `nvidia-smi --query-gpu=memory.used,memory.total` |
| host RAM | 5232 MiB used, 10580 MiB available | `free -m` |
| slot 0 `n_ctx` | 524288 | `curl /slots \| jq .[0].n_ctx` |
| OpenCode limits | context 524288 / input 458752 / output 65536 | `config/opencode.json` `limit` |
| compaction threshold | 393216 (75 %) | boot banner |
| sampling, thinking mode | temp 1.0, top_p 0.95, top_k 20, min_p 0.0 | boot banner |
| placement flags | `--n-cpu-moe 24`, `--lazy-mode on`, `--override-tensor per_layer_token_embd=CPU`, `--cache-ram 1536`, `--reasoning on` | `ps -eo args \| grep llama-server` |
| prompt-state warning | 6656 MiB > `LLM_CACHE_RAM=1536` → llama.cpp skips saving; long sessions re-prefill from zero | boot banner |

First request after boot pays warm-up: a 44-token prompt took `prompt_ms 25260` on the first call
vs `541 ms` on the immediate repeat (40/44 tokens served from the prompt cache).

## Thinking controls (ADR-021)

Same prompt, `max_tokens 3000`, temp 1.0, via `POST /v1/chat/completions`:

| request | completion tokens | reasoning chars | outcome |
|---|---|---|---|
| `thinking_budget_tokens: 250` | 1477 | 914 | thinking cut short, complete answer |
| no budget | 3000 (cap) | 8364 | still reasoning at the cap, no answer |

## Server-side fallback (ADR-023)

`llama-server` now runs with `--reasoning-budget 2048` and the wrap-up message. A direct
`POST /v1/chat/completions` with no budget field (the path scripts and `a.py` use) on the same
"grains of sand" prompt, `max_tokens 3000`, temp 1.0:

| request | wall | completion tokens | answer |
|---|---:|---:|---|
| no budget field, server fallback 2048 | 24.4 s | 681 | complete (468 chars) |

Before ADR-023 the same path spent all 3000 tokens on reasoning and never answered (table above).
The fallback is a ceiling, not a target: the model stopped at 681 tokens because the wrap-up
message told it to act.

## Context profiles

One request per size: needle-in-haystack prompt of exactly N tokens (incident ticket `INC-4471`
embedded at 50 % depth), thinking off (`reasoning_effort: none` + `chat_template_kwargs.enable_thinking:
false` — without the explicit `false` the template keeps thinking on this build),
`max_tokens 200`, `temperature 0`. TTFT = wall time from
request send to the first streamed content delta; rates and prompt time from the response
`timings`; VRAM/RAM sampled every second across both requests. R2 repeats the identical request
(non-stream) to measure prompt-cache reuse.

<!-- bench:context:rows -->
| size | TTFT ms | prompt ms | prefill tok/s | decode tok/s | peak VRAM MiB | peak host MiB | needle | R2 prompt ms | R2 cached tok |
|---:|---:|---:|---:|---:|---:|---:|:---:|---:|---:|
| 4109 | 10107 | 10020 | 410 | 33 | 15973 | 5888 | ✓ | 129 | 4118 |
| 32778 | 63489 | 63384 | 517 | 30 | 15973 | 5414 | ✓ | 140 | 32787 |
| 131191 | 303460 | 303331 | 433 | 17 | 15461 | 6087 | ✓ | 200 | 131200 |
| 393801 | 1105461 | 1105266 | 356 | 14 | 15973 | 6458 | ✓ | 250 | 393810 |
| 524060 | 1728332 | 1727653 | 303 | 9 | 15973 | 6815 | ✓ | 294 | 524069 |
<!-- /bench:context:rows -->

Reading the table: prefill falls 517 → 303 tok/s from 32K to the full window (TTFT at 524K ≈
28.8 min), decode falls 33 → 9 tok/s as KV grows, and peak VRAM was flat at 15973 MiB with the old
1024-MiB MoE cache (host RAM absorbs the growth: 5.4 → 6.8 GiB). The 2026-12-07 131K rerun with
`LLM_MOE_CACHE_MIB=512` peaked at 15,461 MiB, leaving 923 MiB free (the >= 400 MiB target).
R2 reuses the same slot's resident KV (in-slot prefix reuse — the mechanism an agent's next turn
uses), not the `--cache-ram 1536` file copy, which the boot banner says cannot hold a full-window
state (6656 MiB) and therefore does not survive a restart or slot switch. Needle retrieval
succeeded at every depth, including 524K.

## Reasoning-controller A/B

Same five tasks with the plugin active (`on`) and with `ADAPTIVE_REASONING_DISABLE=1` (`off`),
one run each, sequential, pristine scratch dir per run. `verify` is the task's independent
check (hidden tests / grep against the final answer), never the model's own report.

<!-- bench:agents:rows -->
| task | condition | wall s | exit | verify | tool errors | new plugin log lines |
|---|---|---:|---:|:---:|---:|---:|
| t1-bugfix | on | 783 | 0 | ✓ | 0 | 10 |
| t1-bugfix | off | 39 | 0 | ✓ | 0 | 1 |
| t2-feature | on | 87 | 0 | ✓ | 0 | 8 |
| t2-feature | off | 43 | 0 | ✓ | 0 | 1 |
| t3-longctx | on | 46 | 0 | ✓ † | 0 | 5 |
| t3-longctx | off | 47 | 0 | ✓ | 0 | 1 |
| t4-testreport | on | 22 | 0 | ✓ | 0 | 5 |
| t4-testreport | off | 17 | 0 | ✓ | 0 | 1 |
| t5-trivial | on | 17 | 0 | ✓ | 0 | 3 |
| t5-trivial | off | 7 | 0 | ✓ | 0 | 1 |
<!-- /bench:agents:rows -->

† t3/on first ran with a fixture that required the literal `2027-04-19`; the model answered
"April 19, 2027 at 03:17 UTC" — semantically correct. Fixture relaxed to accept both formats and
the run re-verified ✓. All rows come from runs with `--standalone` (the first A/B attempt ran
against the persistent background service, which ignores per-run env — its "off" rows were
invalid and are not shown).

## ADR-025 lanes and launcher tuning (2026-12-20)

Tesla V100 16 GB, i3-10100, 16 GB RAM; llama.cpp 0a069810e; Qwen4-35B-A3B UD-IQ4_XS; `--parallel 2 --kv-unified`
pool 393,216 (256K main + 128K side), per-slot cap 262,144, q4_0 KV. Prefill: 25,941-token prompt, `cache_prompt:
false`, second of two runs, thinking off. VRAM free measured at idle after load.

| `LLM_NCMOE` | `LLM_UBATCH` | Prefill tok/s | Decode tok/s | VRAM free (idle) |
|---|---|---|---|---|
| 24 | 512 (old default) | 406 | 20.2 | 1,812 MiB |
| 24 | 1024 | 592 | 20.4 | 1,496 MiB |
| 24 | 2048 | — | — | OOM at load (4,259 MiB compute buffer) |
| 22 | 512 | 451 | 29.1 | 980 MiB |
| **22** | **1024 (new default)** | **746** | **30.4** | **664 MiB** |

Stress on the new defaults: a 162,982-token prompt on slot 0 with an 11,646-token request on slot 1 started 60 s in.
Both completed; free VRAM stayed between 584 and 664 MiB (182 samples). Main prefill averaged 486 tok/s while sharing
the GPU. A follow-up on slot 0 reused 161,967 cached tokens, prefilled 1,033 in 2.7 s, and decoded at 21.1 tok/s at
~163K context. The old single slot would have re-prefilled the whole prompt (~6 minutes) after the side request.

Slot persistence round trip (17,057 tokens): save 7.2 s / 388 MB, erase, restore 0.68 s, then the same prompt
prefilled 4 tokens instead of 17,055 (~60 s cold).

Routing (live `opencode run`): adaptive-reasoning logged `route title …: slot 1 (title)` and `route primary …: slot 0
(root primary)`, and the server log shows `selected slot by id (1)` then `(0)`.

Restart persistence (scripts, not manual calls): `llm-stop.sh` saved a 163,127-token slot 0 in 4.3 s (1.51 GB),
`llm-up.sh` restored it 3.4 s after `/health`, and the next request on slot 0 prefilled 4 tokens (cold: ~335 s).
