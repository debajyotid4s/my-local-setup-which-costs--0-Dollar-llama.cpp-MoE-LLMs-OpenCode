# decision-gate

Two mechanical guards against a local model deciding what it should not, or editing what it never read.

1. **Ask protocol.** A short static block (`PROTOCOL` in `decision-gate.ts`, under 1,600 characters) is appended
   to the system prompt of primary agents on every request. It names which choices are the user's, points to the
   built-in `question` tool, and to `deliberate`. `explore`, `general`, `reviewer` and utility agents are skipped
   (`DECISION_GATE_SKIP_AGENTS`). The static text keeps the prompt-cache prefix stable.
2. **Evidence ledger.** `edit`, `write` or `patch` on an existing file fails with "Read-before-edit" unless the file
   was read in this session. For `patch` the file list is parsed out of the patch text (`*** Update File:` etc.), so
   a multi-file patch is gated per file: every existing file in it must have been read. New files are allowed. The
   ledger is cleared on `session.compaction.ended`, because the model no longer holds the content.
   `DECISION_GATE_LEDGER=0` turns the ledger off; `DECISION_GATE_READ_TOOLS` and
   `DECISION_GATE_EDIT_TOOLS` rename the tools (comma separated).

Dependency installs, history rewrites, config/lock files and paths outside the project are handled by static
`permissions` rules in `config/opencode.json`, not by this plugin: a rule is more robust than a hook.

Known limits: the ledger does not notice a file changed on disk after it was read; edits made through the `shell`
tool (sed, tee) are outside the ledger and left to the static permission rules.

## Test

```sh
npx -y tsx decision-gate.test.ts
```
