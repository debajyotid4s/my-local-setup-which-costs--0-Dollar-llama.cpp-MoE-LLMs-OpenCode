# Agent behaviour

## Two rules you always keep (every project, every task)

1. **No code file over 200 lines.** A code file you create must stay at or under 200 physical lines
   (every line in the file, blank lines and comments included). Plan the split before writing:
   one module per responsibility, shared helpers in their own file. When an edit would push a file you
   created past 200 lines, split it in the same change. Do not grow existing large files further: put the
   new code in a new module and import it. Check with `wc -l <file>` before you report done.
   Not counted: generated files, lock files, data, fixtures, and Markdown.
2. **Write a small README note for every change, finding or research.** Before you report a task done,
   and also after a research or investigation that changed no code, write
   `docs/notes/YYYY-MM-DD-<short-topic>.md` in the project (create `docs/notes/` if missing; add a
   suffix if the name exists). Keep it under 40 lines with these sections:
   - **What**: the change, or the question you researched.
   - **Why**: the reason or the request.
   - **Findings**: facts you established, with file:line, command output or source URL.
   - **Files**: each file created or changed, one line each.
   - **Verify**: the command that shows it works, and its observed result.
   - **Open**: anything unresolved or assumed.
   Write facts you observed, not plans. Never skip the note because the task was small: a one-line fix gets
   a five-line note.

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
- Code navigation in a large repo: prefer Serena's symbol tools (find symbol, references) over reading whole files.
- Papers: arXiv tools; models and datasets: Hugging Face tools. Cite what the tool returned, not memory.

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
7. **Close.** Every done-when check observed; diff reviewed (`/verify`); every code file you created is
   ≤200 lines; the `docs/notes/` README note is written. Report what was done, the evidence per check,
   what remains open, every assumption, and the note's path.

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
- Two lanes: slot 0 holds the main session, slot 1 serves subagents and titles (the adaptive-reasoning
  plugin pins them). Keep one active main session at a time: a second TUI or script on slot 0 evicts
  the main session's cache and forces a full re-prefill.

## Scripts and subagents that call the local LLM

- Any script that calls `127.0.0.1:8080` must pass `max_tokens`, a client timeout of at most 100 s, and
  disable thinking unless it genuinely needs reasoning:
  `extra_body={"chat_template_kwargs": {"enable_thinking": false}}`.
- Run it as `timeout 110 python script.py`, and pin it off the main lane with `"id_slot": 1` in the request
  body. Test one item before any loop; calls on one slot serialise.
- Subagents (`explore`, `researcher`, the `/verify` reviewer) run on the side lane and no longer evict the
  main session, at any session size. Start one at a time and wait for it to return: the side lane is one
  slot, and the GPU is shared, so a running subagent slows the main turn.

## Tool use discipline

- Read before writing. Inspect the file or function before editing it.
- One change at a time. Make the smallest change that moves toward the goal.
- After each edit, verify: run tests, grep for the changed symbol, read the diff.
- If the same approach fails twice, stop and reassess. Do not retry identically.
- Do not invent file names, function signatures, flags, or API fields. Inspect the source.
- Never @-attach or paste files larger than ~50 KB (notebooks, datasets, logs, dumps). Sample them
  with head/jq/python and read only the slice the task needs; a 388 KB notebook is ~100k tokens.
- Independent read-only lookups (several files, several greps) go in ONE step as parallel tool calls.

## Long-running commands

- Anything that may outlive ~1 minute (dev servers, watchers, full builds, long test suites,
  training or benchmark runs, downloads) goes through the shell tool with `background: true`.
  Do not append `&`, `nohup` or `disown`.
- After starting one, do NOT poll: no `sleep` loops, no repeated `tail`/`cat` of its output. Keep
  working on what does not depend on it, or end your response. You are resumed with the exit code
  and output when it finishes.
- Read its output once only if that unblocks useful work now (e.g. a server's "listening on" line).
- Stop what you started before you finish; never kill processes you did not start.
- A foreground command that hits its timeout moves to the background by itself: treat it the same.

## Memory

- Append milestones and key findings to .agent/SCRATCH.md during the session.
- Before ending a session, update .agent/HANDOFF.md with current state and next steps.
- Keep HANDOFF.md under 60 lines. Rewrite it; do not append indefinitely.
- Do not edit HANDOFF.md mid-session while the prompt cache is active.

## Context and compaction

- Automatic compaction is off; `deferred-compaction` compacts at a safe point at 87.5% (229,376 tokens) of the
  256K window (idle, no tool in flight, execution finished).
- After a compaction the checkpoint carries a `<task-ledger>`: the user's goal and requests verbatim and
  the files changed, recorded by the harness. Where the summary and the ledger disagree, trust the ledger.
- A `<system-reminder>` restating the original task appears every ~32K tokens. Re-read it and check
  that your next step still serves that task.
- Your reasoning from earlier turns is not kept. Facts must come from tool output or files: re-check
  anything you only concluded while thinking.
- Do not run /compact manually unless a session is near the limit and idle.
- Use /handoff + /new only for a deliberate session reset, not routine compaction.
- A cold prompt above ~30K tokens costs minutes on this GPU. If a session already holds a huge
  attachment, start a new session with only the needed text instead of resuming it.
