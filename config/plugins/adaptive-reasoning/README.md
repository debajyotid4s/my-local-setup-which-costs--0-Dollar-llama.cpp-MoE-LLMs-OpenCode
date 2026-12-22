# adaptive-reasoning

OpenCode V2 plugin that matches Qwen4's thinking mode to the task and ends
repetitive reasoning at runtime.

Qwen4 exposes a native `enable_thinking` template switch. L0/L1/L2 send a per-request
`thinking_budget_tokens` (4K/10K/32K at the turn start, 1K/4K/10K on later steps) as the hard
ceiling, and arm llama.cpp's `reasoning_control`, which lets the plugin end a stagnating reasoning
block through `POST /v1/chat/completions/control`. A turn start and a continuation step are
deliberately different: the warm step should decide, not re-deliberate.

## Policy

Classified once per user prompt (every new prompt is classified afresh), then kept for every
tool continuation of that turn. Coding work defaults to L0; a short prompt is not treated as an
easy task.

The classifier identifies category, not difficulty. FAST is definitional trivia only:
greetings, acknowledgements and questions about the agent itself. Any work signal or ambiguity
means L0. L1 requires a depth cue ("think hard", "think deeply", "think through", "reason step
by step", "review this") or a named structure ("security review", "root cause", "postmortem"),
or a previous turn that ended in an error. L2 requires an explicit max cue ("ultrathink",
"think harder", "max effort").

| Tier | Start budget | Step budget | Guard |
|---|---:|---:|---|
| FAST | off | off | off |
| L0 | 4,096 | 1,024 | repetition: 4×160 chars in 2400 |
| L1 | 10,240 | 4,096 | repetition: 3×128 in 2000, 48k-char cap |
| L2 | 32,768 | 10,240 | repetition: 3×96 in 2000, 120k-char cap |

Every character cap sits above what the tier's start budget can produce; a test enforces the
order (L0 < L1 < L2 for start and step, start > step, cap >= 3 × start).

## Turn boundary and past-turn reasoning (ADR-028)

A turn starts at a real prompt (the prompt hook, or `session.execution.started`), not at the last
`role=user` message: OpenCode injects user-role notices mid-turn (a background shell exiting, a
`continue` after a length cut). The first primary request of a turn gets the start budget; every
later one gets the step budget. At that first request the plugin records the prompt's index, strips
`reasoning_content` / `reasoning` from the assistant messages before it, and sends
`preserve_thinking=true`. The rendering equals the template's own stripping, but a notice cannot move
the boundary and throw away slot 0's cache. With the index unknown (plugin reloaded mid-turn) it falls
back to `preserve_thinking=false`.

## Mid-turn upgrade gates

Depth is observed at runtime, never guessed from the prompt. Both gates are zero-inference, look only
at the CURRENT turn (messages after the last user message) and apply to the next model request
(an in-flight completion cannot change). Round count is NOT a difficulty signal: a trivial fix
can take four rounds and a hard one two (ADR-022/ADR-023).

1. **FAST → L0** on the first tool result in the conversation. A correctly classified FAST
   turn never calls tools, so this means the classification was wrong by definition.
2. **L0 → L1 (failure gate)** on two consecutive failed tool calls, or three identical calls.
   After three consecutive successful tool results a failure-driven L1 drops back to the turn's
   base tier (usually L0).

There is no downgrade inside a turn beyond that failure-driven drop, because thinking tokens already
spent cannot be recovered. The next user prompt starts from its own classification, so L1/L2 never
outlive the turn that needed them.

## Flow

1. `prompt` hook: classify the user text, store the policy per session.
2. `context` hook: make sure a policy exists for every agent-loop request.
3. `http.request` hook: only `kind=primary` on the managed provider. Rewrites
   the native JSON body: `chat_template_kwargs.enable_thinking` and
   `reasoning_control`. Compaction, title and generate requests are untouched.
   A body that already carries `reasoning_effort`, `thinking_budget_tokens`,
   `reasoning_budget_tokens` or `enable_thinking` is a user/agent variant and is
   passed through verbatim (only the tap and abort watchdog are attached).
4. `http.response` hook: wraps the body in an in-line pass-through `TransformStream` that reads the
   completion `id` and `delta.reasoning_content` and feeds the guard. Bytes are forwarded unchanged. It is
   deliberately not `response.clone()`: a tee'd body is only cancelled upstream when both branches are, so the
   old background reader could keep the socket open after an abort, and llama.cpp frees a slot only when the
   connection closes.
5. On a trigger, posts `{"id", "action": "reasoning_end", "model"}` once per
   completion. llama.cpp applies it to the in-flight completion.
6. Tool loops are separate: `session.tool.called` events feed a consecutive-call guard (logged only).
   Two identical tool FAILURES inject one synthetic "change approach" notice.
7. Abort watchdog: when the request signal aborts, `/slots` is polled; the log records
   `abort: slot released Ns after interrupt` or `abort: slot STILL BUSY`. With a single slot and
   `ADAPTIVE_REASONING_ABORT_RESTART_CMD` set it can run a restart command; by default it only logs.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ADAPTIVE_REASONING_PROVIDER` | `v100` | provider to manage; `*` = all |
| `ADAPTIVE_REASONING_DEFAULT_MODE` | `L0` | tier when no prompt was classified (legacy `NORMAL`/`DEEP` accepted) |
| `ADAPTIVE_REASONING_TOOL_REPEAT` | `3` | identical consecutive calls that escalate to L1 and are logged |
| `ADAPTIVE_REASONING_DISABLE` | unset | `1` loads the plugin but registers nothing |
| `ADAPTIVE_REASONING_MAX_REQUEST_BYTES` | `3145728` | reject primary/compaction requests above this size (3 MiB) |
| `ADAPTIVE_REASONING_RESUME_CLOSED` | unset | `1` = let OpenCode auto-resume sessions of projects that are not open |
| `ADAPTIVE_REASONING_POOL_TOKENS` | `393216` | unified KV pool; two root sessions share it only while both fit |
| `ADAPTIVE_REASONING_ABORT_GRACE_MS` | `15000` | wait for slot release after an abort before warning; `0` = off |
| `ADAPTIVE_REASONING_ABORT_RESTART_CMD` | unset | shell command for a stuck single-slot server |
| `ADAPTIVE_REASONING_LOG` | `~/.local/share/opencode/adaptive-reasoning.log` | decision log |

## Files

- `index.ts` — V2 entrypoint (`Plugin.define`).
- `adaptive-reasoning.ts` — hooks, SSE tap, control request.
- `reasoning-policy.ts` — pure classifier and guard limits.
- `reasoning-loop-guard.ts` — pure reasoning/tool repetition detection.
- `*.test.ts` — unit and controller tests (no server needed).

## Test

```sh
cd config/plugins/adaptive-reasoning
npx -y tsx reasoning-policy.test.ts
npx -y tsx reasoning-loop-guard.test.ts
npx -y tsx adaptive-reasoning.test.ts
```

## Notes

- Requires a llama.cpp build with `reasoning_control` and the control endpoint
  (present in the pinned Docker `LLAMA_REF` and the local b12398 checkout).
- One primary request per session at a time is assumed (state is keyed by session).
- The plugin runs no model call of its own, so it cannot compete for a slot.
- The launcher keeps its defaults: no `--reasoning-budget`.
