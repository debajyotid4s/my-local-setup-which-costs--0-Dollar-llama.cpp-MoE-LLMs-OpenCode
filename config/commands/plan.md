---
description: Frame, decompose and write .agent/PLAN.md for a task (plans only, no implementation)
---
Plan only. Edit nothing except `.agent/PLAN.md`. The task is what the user typed after the
command: $ARGUMENTS

1. Restate the goal in one or two sentences. List what you do not know, and which choices are the user's.
2. Ground the plan: inspect the repo with read-only tools. Independent lookups go in one step as parallel
   calls; use the `explore` subagent for broad searches if it is available.
3. Write `.agent/PLAN.md` from the template (`goal`, `done when`, `sub-tasks`, `unknowns`, `attempts`):
   - `done when` is a list of RUNNABLE checks: a command and the observable result that means success.
   - sub-tasks are ordered by dependency, with unknowns and the riskiest part first, each small enough
     to verify on its own, each with its own check.
   - for a Python train/eval/infer script include the smoke run and the checkpoint round-trip as checks.
4. If a user-owned decision or a missing fact blocks a sub-task, ask once with the `question` tool
   (all open questions batched) before you finish.
5. Reply with the goal, the done-when checks and the sub-task list, then stop and wait for the go-ahead.
   Do not implement.
