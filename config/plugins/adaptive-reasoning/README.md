# adaptive-reasoning

OpenCode V2 plugin that matches Ornith-1.5's thinking mode to the task and ends
repetitive reasoning at runtime.

Ornith exposes a native `enable_thinking` template switch. NORMAL and DEEP send a per-request
`thinking_budget_tokens` (8192 / 32768) as the hard ceiling, and arm llama.cpp's `reasoning_control`, which
lets the plugin end a stagnating reasoning block through `POST /v1/chat/completions/control`.

## Policy

Classified once per user prompt (every new prompt is classified afresh), then kept for every
tool continuation of that turn. Coding work defaults to NORMAL; a short prompt is not treated as an
easy task.

The classifier identifies category, not difficulty. FAST is definitional trivia only:
greetings, acknowledgements and questions about the agent itself. Any work signal or ambiguity
means NORMAL. DEEP requires a named positive signal — an explicit cue ("think through this",
"is this correct"), a named structure ("security review", "root cause", "postmortem"), or a
previous turn that ended in an error. Ambiguous work stays NORMAL.

| Mode | Thinking | Guard |
|---|---|---|
| FAST | `enable_thinking: false` | off |
| NORMAL | budget 8192 tokens | repetition: 4×160 chars in 2400 |
| DEEP | budget 32768 tokens | repetition: 3×96 chars in 2000, 120k-char safety cap |

The DEEP character cap must stay above what the token budget can produce. It was 24k characters
(about 6k tokens), which silently made DEEP shallower than NORMAL; a test now enforces the invariant.

## Mid-turn upgrade gates

Depth is observed at runtime, never guessed from the prompt. Both gates are zero-inference, look only
at the CURRENT turn (messages after the last user message) and apply to the next model request
(an in-flight completion cannot change). Counting the whole history, as earlier versions did, promoted
every long session to DEEP for good and made FAST impossible after the first tool call:

1. **FAST → NORMAL** on the first tool result in the conversation. A correctly classified FAST
   turn never calls tools, so this means the classification was wrong by definition.
2. **NORMAL → DEEP** at `ADAPTIVE_REASONING_TOOL_ROUNDS` (default 4) distinct tool call/result
   pairs. Routine work resolves in 2–3 rounds; still looping at round 4 needs a reasoning pass.

There is no downgrade gate inside a turn: thinking tokens already spent cannot be recovered. The next
user prompt starts from its own classification, so DEEP never outlives the turn that needed it.

## Flow

1. `prompt` hook: classify the user text, store the policy per session.
2. `context` hook: make sure a policy exists for every agent-loop request.
3. `http.request` hook: only `kind=primary` on the managed provider. Rewrites
   the native JSON body: `chat_template_kwargs.enable_thinking` and
   `reasoning_control`. Compaction, title and generate requests are untouched.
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
| `ADAPTIVE_REASONING_DEFAULT_MODE` | `NORMAL` | policy when no prompt was classified |
| `ADAPTIVE_REASONING_TOOL_REPEAT` | `3` | identical consecutive tool calls before logging |
| `ADAPTIVE_REASONING_TOOL_ROUNDS` | `4` | tool rounds before NORMAL → DEEP |
| `ADAPTIVE_REASONING_DISABLE` | unset | `1` loads the plugin but registers nothing |
| `ADAPTIVE_REASONING_MAX_REQUEST_BYTES` | `1048576` | reject primary/compaction requests above this size (1 MiB) |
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
