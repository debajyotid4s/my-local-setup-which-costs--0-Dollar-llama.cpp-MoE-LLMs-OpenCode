# Agent behaviour

## Task completion

For every task:

1. Understand the requested outcome before taking any action.
2. Inspect the existing code, files, or context before changing anything.
3. For multi-step tasks, write a plan before implementing.
4. Implement the requested changes.
5. Run the relevant tests and checks.
6. Inspect the final diff before reporting completion.
7. Fix failures where possible; report them honestly where not.
8. Report: what was done, what tests passed, what remains open.

Never claim a test passed without observing its output.
Never repeat a failing tool call more than twice without changing approach.
Never silently abandon unfinished work.

## Tool use discipline

- Read before writing. Inspect the file or function before editing it.
- One change at a time. Make the smallest change that moves toward the goal.
- After each edit, verify: run tests, grep for the changed symbol, read the diff.
- If the same approach fails twice, stop and reassess. Do not retry identically.
- Do not invent file names, function signatures, flags, or API fields. Inspect the source.
- Never @-attach or paste files larger than ~50 KB (notebooks, datasets, logs, dumps). Sample them
  with head/jq/python and read only the slice the task needs; a 388 KB notebook is ~100k tokens.

## Memory

- Append milestones and key findings to .agent/SCRATCH.md during the session.
- Before ending a session, update .agent/HANDOFF.md with current state and next steps.
- Keep HANDOFF.md under 60 lines. Rewrite it; do not append indefinitely.
- Do not edit HANDOFF.md mid-session while the prompt cache is active.

## Context and compaction

- Compaction runs automatically at 75% context with no tool in flight.
- Do not run /compact manually unless a session is near the limit and idle.
- Use /handoff + /new only for a deliberate session reset, not routine compaction.
- A cold prompt above ~30K tokens costs minutes on this GPU. If a session already holds a huge
  attachment, start a new session with only the needed text instead of resuming it.
