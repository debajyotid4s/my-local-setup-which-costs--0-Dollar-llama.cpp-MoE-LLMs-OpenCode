import test from "node:test"
import assert from "node:assert/strict"
import {
  Ledger,
  MARKER,
  PROTOCOL,
  configFromEnv,
  definition,
  guardTool,
  pathFromInput,
  pathsFromInput,
  pathsFromPatchText,
  shouldInject,
} from "./decision-gate.ts"

const CFG = configFromEnv()
const exists = (known: string[]) => (p: string) => known.includes(p)

test("an existing file cannot be edited before it was read", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/a.ts"])
  const msg = guardTool("edit", { filePath: "a.ts" }, "s", "/proj", ledger, CFG, ex)
  assert.match(msg!, /Read-before-edit: a\.ts/)
  assert.equal(guardTool("read", { filePath: "a.ts" }, "s", "/proj", ledger, CFG, ex), null)
  assert.equal(guardTool("edit", { filePath: "a.ts" }, "s", "/proj", ledger, CFG, ex), null)
})

test("write to an existing file is also gated; a new file is not", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/old.ts"])
  assert.ok(guardTool("write", { filePath: "/proj/old.ts" }, "s", "/proj", ledger, CFG, ex))
  assert.equal(guardTool("write", { filePath: "/proj/new.ts" }, "s", "/proj", ledger, CFG, ex), null)
  // having written it, the model may edit it
  assert.equal(guardTool("edit", { filePath: "/proj/new.ts" }, "s", "/proj", ledger, CFG, () => true), null)
})

test("the ledger is per session and can be cleared (compaction)", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/a.ts"])
  guardTool("read", { filePath: "a.ts" }, "s1", "/proj", ledger, CFG, ex)
  assert.ok(guardTool("edit", { filePath: "a.ts" }, "s2", "/proj", ledger, CFG, ex), "other session must still be gated")
  ledger.clear("s1")
  assert.ok(guardTool("edit", { filePath: "a.ts" }, "s1", "/proj", ledger, CFG, ex))
})

test("unknown tools, missing paths and a disabled ledger pass through", () => {
  const ledger = new Ledger()
  assert.equal(guardTool("grep", { filePath: "a.ts" }, "s", "/p", ledger, CFG, () => true), null)
  assert.equal(guardTool("edit", {}, "s", "/p", ledger, CFG, () => true), null)
  assert.equal(guardTool("edit", { filePath: "a.ts" }, "s", "/p", ledger, { ...CFG, enforce: false }, () => true), null)
  assert.equal(pathFromInput({ file_path: "x" }), "x")
  assert.equal(pathFromInput(null), undefined)
})

test("patch is an edit tool by default and its paths are extracted from patchText", () => {
  assert.ok(CFG.editTools.includes("patch"), "opencode v2.4 exposes a multi-file `patch` tool")
  const paths = pathsFromPatchText(
    [
      "*** Update File: a.ts",
      "@@",
      "-old",
      "+new",
      "*** Add File: b.ts",
      "+brand new",
      "*** Delete File: c.ts",
      "*** Update File: d.ts",
      "*** Move to: e.ts",
    ].join("\n"),
  )
  assert.deepEqual(paths, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"])
  assert.deepEqual(pathsFromInput({ patchText: "*** Update File: a.ts\n" }), ["a.ts"])
})

test("patch on an existing unread file is blocked; after a read it passes", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/a.ts"])
  const patch = { patchText: "*** Update File: a.ts\n@@\n-old\n+new\n*** Add File: new.ts\n+x\n" }
  const msg = guardTool("patch", patch, "s", "/proj", ledger, CFG, ex)
  assert.match(msg!, /Read-before-edit: a\.ts exists but has not been read/)
  assert.equal(guardTool("read", { filePath: "a.ts" }, "s", "/proj", ledger, CFG, ex), null)
  assert.equal(guardTool("patch", patch, "s", "/proj", ledger, CFG, ex), null)
})

test("a patch checks every file it touches, not just the first", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/seen.ts", "/proj/hidden.ts", "/proj/other.ts"])
  guardTool("read", { filePath: "seen.ts" }, "s", "/proj", ledger, CFG, ex)
  const msg = guardTool(
    "patch",
    { patchText: "*** Update File: seen.ts\n*** Update File: hidden.ts\n*** Delete File: other.ts\n" },
    "s",
    "/proj",
    ledger,
    CFG,
    ex,
  )
  assert.match(msg!, /Read-before-edit: hidden\.ts, other\.ts/)
  assert.doesNotMatch(msg!, /Read-before-edit: seen\.ts/)
})

test("deleting an existing unread file is gated; deleting after a read passes", () => {
  const ledger = new Ledger()
  const ex = exists(["/proj/old.ts"])
  assert.ok(guardTool("patch", { patchText: "*** Delete File: old.ts\n" }, "s", "/proj", ledger, CFG, ex))
  guardTool("read", { filePath: "old.ts" }, "s", "/proj", ledger, CFG, ex)
  assert.equal(guardTool("patch", { patchText: "*** Delete File: old.ts\n" }, "s", "/proj", ledger, CFG, ex), null)
})

test("protocol goes to primary agents only", () => {
  assert.equal(shouldInject("build", CFG.skipAgents), true)
  assert.equal(shouldInject("plan", CFG.skipAgents), true)
  assert.equal(shouldInject("explore", CFG.skipAgents), false)
  assert.equal(shouldInject("reviewer", CFG.skipAgents), false)
  assert.ok(PROTOCOL.startsWith(MARKER))
  assert.ok(PROTOCOL.length < 1600, "keep the reminder short: it is sent on every request")
})

test("wiring: injects once, blocks unread edits, clears on compaction", async () => {
  const hooks: Record<string, (e: any) => any> = {}
  let emit: ((e: any) => void) | undefined
  const ctx: any = {
    location: { directory: "/proj" },
    session: { hook: async (n: string, cb: any) => (hooks[n] = cb) },
    tool: { hook: async (n: string, cb: any) => (hooks[n] = cb) },
    event: {
      subscribe: () =>
        (async function* () {
          const queue: any[] = []
          let wake: (() => void) | undefined
          emit = (e) => {
            queue.push(e)
            wake?.()
          }
          for (;;) {
            while (queue.length) yield queue.shift()
            await new Promise<void>((r) => (wake = r))
          }
        })(),
    },
  }
  const cleanup = await definition.setup(ctx)
  try {
    const system: any[] = []
    hooks.context({ sessionID: "s", agent: "build", system })
    hooks.context({ sessionID: "s", agent: "build", system })
    assert.equal(system.length, 1, "protocol must not be appended twice")
    const skipped: any[] = []
    hooks.context({ sessionID: "s", agent: "explore", system: skipped })
    assert.equal(skipped.length, 0)

    // /etc/hostname exists on the test machine; a path that cannot exist is created freely
    assert.doesNotThrow(() => hooks["execute.before"]({ tool: "edit", input: { filePath: "/nonexistent/zzz.ts" }, sessionID: "s" }))
    assert.throws(() => hooks["execute.before"]({ tool: "edit", input: { filePath: "/etc/hostname" }, sessionID: "s" }), /Read-before-edit/)
    hooks["execute.before"]({ tool: "read", input: { filePath: "/etc/hostname" }, sessionID: "s" })
    assert.doesNotThrow(() => hooks["execute.before"]({ tool: "edit", input: { filePath: "/etc/hostname" }, sessionID: "s" }))

    emit!({ type: "session.compaction.ended", data: { sessionID: "s" } })
    await new Promise((r) => setTimeout(r, 20))
    assert.throws(() => hooks["execute.before"]({ tool: "edit", input: { filePath: "/etc/hostname" }, sessionID: "s" }), /Read-before-edit/)
  } finally {
    cleanup()
  }
})
