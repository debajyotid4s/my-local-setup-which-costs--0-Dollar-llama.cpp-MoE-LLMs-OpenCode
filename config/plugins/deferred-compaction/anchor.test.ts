import test from "node:test"
import assert from "node:assert/strict"
import {
  anchorMessages,
  emptyLedger,
  estimateTokens,
  LEDGER_TAG,
  normalizeLedger,
  recordPrompt,
  REMINDER_TAG,
  renderLedger,
  scanFiles,
  seedGoal,
} from "./anchor.ts"

const user = (text: string, id = `u-${text.length}`) => ({ id, role: "user", content: [{ type: "text", text }] })
const call = (name: string, input: unknown) => ({
  id: `a-${Math.random()}`,
  role: "assistant",
  content: [{ type: "tool-call", id: "c", name, input }],
})
const tool = (value: string) => ({
  role: "tool",
  content: [{ type: "tool-result", id: "c", name: "shell", result: { type: "text", value } }],
})
const bulk = (tokens: number) => tool("x".repeat(tokens * 4))
const text = (m: any): string =>
  typeof m.content === "string"
    ? m.content
    : m.content.map((p: any) => p.text ?? p.result?.value ?? "").join("\n")

test("prompts are recorded verbatim; the first is the goal; the effort tag is dropped", () => {
  const ledger = emptyLedger()
  assert.equal(recordPrompt(ledger, "effort:deep Port the launcher to Go, keep every LLM_* knob"), true)
  assert.equal(recordPrompt(ledger, "also keep slot persistence"), true)
  assert.equal(recordPrompt(ledger, "also keep slot persistence"), false, "repeat is not recorded twice")
  assert.equal(recordPrompt(ledger, "<conversation-checkpoint>\nsummary"), false, "harness text is not a request")
  assert.equal(ledger.goal, "Port the launcher to Go, keep every LLM_* knob")
  assert.deepEqual(ledger.requests, ["Port the launcher to Go, keep every LLM_* knob", "also keep slot persistence"])
})

test("edited files are collected from edit, write and patch calls only", () => {
  const ledger = emptyLedger()
  const changed = scanFiles(ledger, [
    call("read", { path: "README.md" }),
    call("edit", { path: "calc.py", oldString: "-", newString: "+" }),
    call("write", { filePath: "/abs/new.go" }),
    call("patch", { patchText: "*** Begin Patch\n*** Update File: a/b.ts\n@@\n*** Add File: c.md\n*** End Patch" }),
    call("edit", { path: "calc.py" }),
  ])
  assert.equal(changed, true)
  assert.deepEqual(ledger.files, ["calc.py", "/abs/new.go", "a/b.ts", "c.md"])
  assert.equal(scanFiles(ledger, [call("edit", { path: "calc.py" })]), false)
})

test("the goal is seeded from history when the prompt hook missed it (plugin loaded mid-session)", () => {
  const ledger = emptyLedger()
  assert.equal(seedGoal(ledger, [user("<conversation-checkpoint>\nold"), user("effort:quick fix add()")]), true)
  assert.equal(ledger.goal, "fix add()")
  assert.equal(seedGoal(ledger, [user("other")]), false)
})

test("the checkpoint gets a ledger frozen at first sight, so its bytes never change", () => {
  const ledger = emptyLedger()
  recordPrompt(ledger, "Build the Go CLI")
  recordPrompt(ledger, "and drop the shell scripts")
  scanFiles(ledger, [call("edit", { path: "up.go" })])
  const checkpoint = user("<conversation-checkpoint>\nThe following is a summary\n</conversation-checkpoint>", "cp-1")

  const first: any[] = [checkpoint, user("continue")]
  const r1 = anchorMessages(first, ledger, { strideTokens: 0 })
  assert.equal(r1.frozen, true)
  const rendered = text(first[0])
  assert.match(rendered, /Original goal \(verbatim\):\n> Build the Go CLI/)
  assert.match(rendered, /1\. and drop the shell scripts/)
  assert.match(rendered, /Files changed in this session \(1\): up\.go/)
  assert.equal(text(checkpoint).includes(LEDGER_TAG), false, "the original object is not mutated")

  // New requests after the checkpoint do not rewrite it: the prefix stays cache-stable.
  recordPrompt(ledger, "now add tests")
  const second: any[] = [checkpoint, user("continue"), user("now add tests")]
  const r2 = anchorMessages(second, ledger, { strideTokens: 0 })
  assert.equal(r2.frozen, false)
  assert.equal(text(second[0]), rendered)

  // A second compaction gets a new snapshot that includes the later request.
  const third: any[] = [user("<conversation-checkpoint>\nnewer\n</conversation-checkpoint>", "cp-2")]
  anchorMessages(third, ledger, { strideTokens: 0 })
  assert.match(text(third[0]), /2\. now add tests/)
})

test("anchoring the same history twice is idempotent", () => {
  const ledger = emptyLedger()
  recordPrompt(ledger, "goal")
  const messages: any[] = [user("<conversation-checkpoint>\nx", "cp"), bulk(40)]
  anchorMessages(messages, ledger, { strideTokens: 32 })
  const once = JSON.stringify(messages)
  anchorMessages(messages, ledger, { strideTokens: 32 })
  assert.equal(JSON.stringify(messages), once)
})

test("goal reminders land at stride boundaries and old ones never move as context grows", () => {
  const ledger = emptyLedger()
  recordPrompt(ledger, "Make the launcher a Go binary")
  const base = [user("Make the launcher a Go binary", "u1"), call("read", { path: "a" }), bulk(600), call("read", { path: "b" }), bulk(600)]

  const turn1: any[] = structuredClone(base)
  anchorMessages(turn1, ledger, { strideTokens: 1000 })
  const reminders1 = turn1.map((m) => text(m).includes(REMINDER_TAG))
  assert.deepEqual(reminders1, [false, false, false, false, true])
  assert.match(text(turn1[4]), /The task this session started with \(verbatim\):\n> Make the launcher a Go binary/)

  // Next request: same prefix plus more. Earlier messages must render identically.
  recordPrompt(ledger, "and keep the env knobs")
  const turn2: any[] = structuredClone([...base, user("and keep the env knobs", "u2"), bulk(1200)])
  anchorMessages(turn2, ledger, { strideTokens: 1000 })
  for (let i = 0; i < turn1.length; i++) assert.deepEqual(turn2[i], turn1[i], `message ${i} changed`)
  assert.equal(text(turn2[6]).includes(REMINDER_TAG), true)
  assert.match(text(turn2[6]), /Latest user request \(verbatim\):\n> and keep the env knobs/)
})

test("reminders are appended in place, never as new messages, and skip assistant turns", () => {
  const ledger = emptyLedger()
  recordPrompt(ledger, "goal")
  const messages: any[] = [user("goal", "u1"), { role: "assistant", content: [{ type: "text", text: "y".repeat(8000) }] }, tool("ok")]
  anchorMessages(messages, ledger, { strideTokens: 1000 })
  assert.equal(messages.length, 3)
  assert.equal(text(messages[1]).includes(REMINDER_TAG), false)
  assert.equal(text(messages[2]).includes(REMINDER_TAG), true, "next appendable message after the boundary")
  assert.equal(messages[2].content[0].result.value.startsWith("ok\n\n"), true)
})

test("injected text does not count toward later positions", () => {
  const plain = tool("abcd".repeat(10))
  const injected = tool(`${"abcd".repeat(10)}\n\n${REMINDER_TAG}\nlots of reminder text`)
  assert.equal(estimateTokens(injected), estimateTokens(plain))
})

test("long request lists are capped and the ledger survives a JSON round trip", () => {
  const ledger = emptyLedger()
  for (let i = 0; i < 30; i++) recordPrompt(ledger, `request ${i}`)
  const rendered = renderLedger(ledger, "/tmp/ledger.json")
  assert.match(rendered, /\(9 earlier requests omitted; full list in \/tmp\/ledger\.json\)/)
  assert.match(rendered, /29\. request 29/)
  const round = normalizeLedger(JSON.parse(JSON.stringify(ledger)))
  assert.deepEqual(round, ledger)
  assert.deepEqual(normalizeLedger("garbage"), emptyLedger())
})
