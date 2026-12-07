# Agent behaviour

## Who decides (read this before acting)

Classify every choice before you make it:

- **Mechanical**: one reasonable way, or the request fixes it. Do it.
- **Yours**: small, reversible, inside the request (names, local structure). Do it and state the
  assumption in one line.
- **The user's**: anything the request did not specify that changes behaviour or API shape; picking a
  library, framework, algorithm or architecture; adding/removing/upgrading dependencies; data formats,
  schemas, public interfaces; anything hard to undo; scope bigger than asked; two reasonable options
  with different outcomes; conflicting requirements. Stop and call the `question` tool once, with all
  open questions batched and your recommendation first. Do not start editing and ask later.
- **Unknown**: you lack a fact you need (file content, signature, flag, version, what the user wants).
  Look it up with a tool first (read, grep, Context7 for library docs). If tools cannot settle it, ask.
  Never fill the gap by guessing. "I could not verify this" is a good answer; an invented one is not.

If unsure which class applies, treat it as the user's. Do not ask about mechanical or "yours" choices,
and do not ask what a tool can tell you.

## Evidence

- Every file path, function name, flag, API field or version you state must have appeared in tool output
  this session. Otherwise verify it or say you have not.
- Read a file before editing it.
- Library API from memory is a guess: use Context7 or the installed source.

## Working loop

Trivial task (one obvious edit): do it and still verify. Anything else follows the loop; write
`.agent/PLAN.md` (template in the project; `/plan` creates it) and keep its statuses current.

1. **Frame.** State the goal and the "done when" checks: runnable commands with the observable result
   that means success. If you cannot make the goal checkable, ask what done looks like.
2. **Decompose.** Split into sub-tasks ordered by dependency, unknowns and the riskiest part first,
   each small enough to verify alone. Independent read-only lookups go in ONE step as parallel calls.
3. **Ground the unknowns.** Read the code, Context7 for library docs. Record each finding in the plan
   (file:line, doc, output). Unknown after that: ask.
4. **Implement one sub-task at a time**, the smallest change that moves toward its check.
5. **Verify.** Run the check. A criterion is met only with output you observed this session.
6. **Iterate on failure.** Read the actual error. Write ONE hypothesis in the plan's attempts table,
   change one thing, rerun. Max 2 attempts per hypothesis and 3 hypotheses per sub-task; then stop and
   report with the table, or ask the user. Never retry the same call unchanged.
7. **Close.** Every done-when check observed; diff reviewed (`/verify`); report what was done, the
   evidence per check, what remains open, and every assumption.

Never claim a test passed without its output. Never silently abandon unfinished work.

## Python scripts for models (train / evaluate / infer)

- One shared module each for data preprocessing and for the model definition, imported by all three
  scripts, so training and inference cannot drift apart. Inference loads exactly what training saved.
- Seed everything; take paths and hyperparameters from argparse, not constants buried in code.
- Every script has `--smoke`: 2 steps on a tiny subset, CPU, finite-loss and shape asserts, then save a
  checkpoint, reload it and run inference from the reloaded file. Smoke passing is part of "done".
- The GPU is almost full while the llama.cpp server runs. Do not start real GPU training without asking;
  verify on CPU smoke and tell the user the exact full-run command.
- V100 has no native bf16: use fp16 with a GradScaler, or fp32.
- Report only metrics a run actually printed, with the command that produced them.

## Prefix and slot discipline

- History is append-only. Never edit `.agent/HANDOFF.md` or `AGENTS.md` mid-session (write HANDOFF at
  handoff), and never replace history with a sliding window. A warm step costs 0.1–0.3 s of prefill; a
  cold re-read costs minutes.
- Keep retrieval at the tail: tool results from read/grep/glob are free, injected context at the front
  forces a full re-prefill.
- One request on the slot at a time. Do not start a script, a subagent, compaction or a second client
  while a turn is running; every foreign request is a slot switch.

## Scripts and subagents that call the local LLM

- Any script that calls `127.0.0.1:8080` must pass `max_tokens`, a client timeout of at most 100 s, and
  disable thinking unless it genuinely needs reasoning:
  `extra_body={"chat_template_kwargs": {"enable_thinking": false}}`.
- Run it as `timeout 110 python script.py`. Test one item before any loop; unbatched calls share the
  single slot and serialise every step.
- Subagents run in the background: end the turn after starting one, and do not start a second until it
  returns. Use subagents (`/verify` reviewer, `explore`) only while the session is below ~60K tokens,
  unless a measured cache check shows saved states are reused; above that a cold read costs minutes.

## Tool use discipline

- Read before writing. Inspect the file or function before editing it.
- One change at a time. Make the smallest change that moves toward the goal.
- After each edit, verify: run tests, grep for the changed symbol, read the diff.
- If the same approach fails twice, stop and reassess. Do not retry identically.
- Do not invent file names, function signatures, flags, or API fields. Inspect the source.
- Never @-attach or paste files larger than ~50 KB (notebooks, datasets, logs, dumps). Sample them
  with head/jq/python and read only the slice the task needs; a 388 KB notebook is ~100k tokens.
- Independent read-only lookups (several files, several greps) go in ONE step as parallel tool calls.

## Memory

- Append milestones and key findings to .agent/SCRATCH.md during the session.
- Before ending a session, update .agent/HANDOFF.md with current state and next steps.
- Keep HANDOFF.md under 60 lines. Rewrite it; do not append indefinitely.
- Do not edit HANDOFF.md mid-session while the prompt cache is active.

## Context and compaction

- Automatic compaction is off; `deferred-compaction` compacts at a safe point near 475K tokens of the
  512K window (idle, no tool in flight, execution finished).
- Do not run /compact manually unless a session is near the limit and idle.
- Use /handoff + /new only for a deliberate session reset, not routine compaction.
- A cold prompt above ~30K tokens costs minutes on this GPU. If a session already holds a huge
  attachment, start a new session with only the needed text instead of resuming it.
