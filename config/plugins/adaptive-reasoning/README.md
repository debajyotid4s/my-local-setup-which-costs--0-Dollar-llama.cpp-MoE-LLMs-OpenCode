# adaptive-reasoning

OpenCode V2 plugin that matches Ornith-1.5's thinking mode to the task and ends
repetitive reasoning at runtime.

It does not invent effort levels and does not set a small fixed reasoning
budget. Ornith exposes a native `enable_thinking` template switch, and a token
budget is a hard cutoff, not an effort setting. When thinking is on, the
request arms llama.cpp's `reasoning_control`, which allows the plugin to end a
stagnating reasoning block through `POST /v1/chat/completions/control`.

## Policy

Classified once per user prompt, then kept for every tool continuation in that
session. Coding work defaults to NORMAL; a short prompt is not treated as an
easy task.

The classifier identifies category, not difficulty. FAST is definitional trivia only:
greetings, acknowledgements and questions about the agent itself. Any work signal or ambiguity
means NORMAL. DEEP requires a named positive signal — an explicit cue ("think through this",
"is this correct"), a named structure ("security review", "root cause", "postmortem"), or a
previous turn that ended in an error. Ambiguous work stays NORMAL.

| Mode | Thinking | Guard |
|---|---|---|
| FAST | `enable_thinking: false` | off |
| NORMAL | default model reasoning | repetition: 4×160 chars in 2400 |
| DEEP | default model reasoning | repetition: 3×96 chars in 2000, 24k-char safety cap |

## Mid-turn upgrade gates

Depth is observed at runtime, never guessed from the prompt. Both gates are zero-inference and
apply to the next model request in the turn (an in-flight completion cannot change):

1. **FAST → NORMAL** on the first tool result in the conversation. A correctly classified FAST
   turn never calls tools, so this means the classification was wrong by definition.
2. **NORMAL → DEEP** at `ADAPTIVE_REASONING_TOOL_ROUNDS` (default 4) distinct tool call/result
   pairs. Routine work resolves in 2–3 rounds; still looping at round 4 needs a reasoning pass.

There is no downgrade gate: thinking tokens already spent cannot be recovered. Over-assigning DEEP
is fixed by narrowing a classifier signal, not by downgrading mid-turn.

## Flow

1. `prompt` hook: classify the user text, store the policy per session.
2. `context` hook: make sure a policy exists for every agent-loop request.
3. `http.request` hook: only `kind=primary` on the managed provider. Rewrites
   the native JSON body: `chat_template_kwargs.enable_thinking` and
   `reasoning_control`. Compaction, title and generate requests are untouched.
4. `http.response` hook: clones the SSE stream, reads the completion `id` and
   `delta.reasoning_content`, feeds the guard. The original stream is never
   modified.
5. On a trigger, posts `{"id", "action": "reasoning_end", "model"}` once per
   completion. llama.cpp applies it to the in-flight completion.
6. Tool loops are separate: `session.tool.called` events feed a consecutive-call
   guard and are logged. They never inject messages or touch the token stream.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ADAPTIVE_REASONING_PROVIDER` | `v100` | provider to manage; `*` = all |
| `ADAPTIVE_REASONING_DEFAULT_MODE` | `NORMAL` | policy when no prompt was classified |
| `ADAPTIVE_REASONING_TOOL_REPEAT` | `3` | identical consecutive tool calls before logging |
| `ADAPTIVE_REASONING_TOOL_ROUNDS` | `4` | tool rounds before NORMAL → DEEP |
| `ADAPTIVE_REASONING_DISABLE` | unset | `1` loads the plugin but registers nothing |
| `ADAPTIVE_REASONING_MAX_REQUEST_BYTES` | `4194304` | reject primary requests above this size (4 MiB) |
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
- One request per session is assumed, matching `--parallel 1`.
- The plugin runs no model call of its own, so it cannot compete for the slot.
- The launcher keeps its defaults: no `--reasoning-budget`.
