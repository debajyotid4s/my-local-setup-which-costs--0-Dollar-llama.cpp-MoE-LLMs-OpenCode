# deliberate

Parallel multi-path reasoning as a tool. The agent calls `deliberate` with a self-contained question
and only the evidence that matters. The plugin asks the local model for 2-5 independent answers at the
same time (one per llama.cpp slot, each from a different angle: correctness, adversarial, simplicity,
risk, requirements) and compares them mechanically.

| Verdict | Meaning | What the agent must do |
|---|---|---|
| `consensus` | most paths made the same decision | proceed, state the assumption |
| `split` | paths disagree | ask the user with `question` |
| `needs_user` | half or more paths say the choice is the user's or lacks user-only facts | ask the user |
| `insufficient` | fewer than 2 usable answers | reason alone with evidence, or ask |

Disagreement between independent samples is the uncertainty signal a local model can give without
logprobs; it is what turns "ask instead of guess" from a request into a mechanism.

## Requirements

Needs parallel slots: start the server with `LLM_PARALLEL=4 ./llm-up.sh` (see the README, Parallel mode).
Slot 0 stays with the main agent. The paths are pinned with `id_slot` to slots 1..N-1, so the main
conversation's KV state is never evicted. With one slot the tool refuses (running there would overwrite the main
cache and force a full re-prefill); `DELIBERATE_ALLOW_SINGLE_SLOT=1` overrides that for short sessions.

The paths see a short brief, not the conversation, so N prefills cost seconds, not minutes.
Aborting the turn aborts every path (`context.signal`).

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `DELIBERATE_BASE_URL` | `http://127.0.0.1:8080/v1` | llama-server |
| `DELIBERATE_MODEL` | `ornith-1.5-35b-a3b-iq4-xs` | model alias |
| `DELIBERATE_MAX_PATHS` | `5` | ceiling for `paths` |
| `DELIBERATE_BUDGET_NORMAL` / `_DEEP` | `4096` / `10240` | `thinking_budget_tokens` per path |
| `DELIBERATE_TIMEOUT_MS` | `300000` | per-path timeout |
| `DELIBERATE_ALLOW_SINGLE_SLOT` | unset | `1` allows running on a one-slot server |
| `DELIBERATE_CONTEXT_CHARS` | `24000` | `context` characters forwarded |

All slots share one KV pool (`--kv-unified`): keep the main session plus `paths x (brief + budget)` below
`LLM_CTX`. At the default compaction point (196,608 tokens) three paths with the default budget still fit.

## Test

```sh
npx -y tsx deliberate.test.ts
```
