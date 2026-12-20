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
5. Check the two always-rules and report each as MET or NOT MET:
   - New code files ≤200 lines: run `git ls-files --others --exclude-standard` plus
     `git diff --name-only --diff-filter=A HEAD`, then `wc -l` on the code files among them.
     Any created code file over 200 lines is NOT MET.
   - README note: a `docs/notes/YYYY-MM-DD-*.md` for this work exists and lists the changed files.
6. For a non-trivial change call the `reviewer` subagent with the list of changed files.
7. Update the statuses in `.agent/PLAN.md`.
8. Report each check as MET or NOT MET with its evidence, then open issues and assumptions.
   If anything is NOT MET, say so plainly and do not claim completion. Continue with the iterate step
   of the working loop: one hypothesis, one change, rerun.
