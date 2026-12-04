---
description: Check the work against the done-when criteria with real command output
---
Verify the current work. Do not fix anything in this step; report.

1. Read `.agent/PLAN.md`. If there is none, state the done-when checks you infer from the request.
2. For EACH done-when check: run its command now, quote the key lines of the real output, and mark it
   MET or NOT MET. A check you did not run this turn is NOT MET.
3. Run the project's test and lint commands from AGENTS.md. For a Python train/eval/infer script this
   includes the smoke run and the checkpoint save, reload and infer round-trip.
4. Inspect `git diff` for unrelated changes, debug prints, stray files and unfinished TODOs.
5. For a non-trivial change call the `reviewer` subagent with the list of changed files.
6. Update the statuses in `.agent/PLAN.md`.
7. Report each check as MET or NOT MET with its evidence, then open issues and assumptions.
   If anything is NOT MET, say so plainly and do not claim completion. Continue with the iterate step
   of the working loop: one hypothesis, one change, rerun.
