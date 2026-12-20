import { test } from "node:test"
import assert from "node:assert/strict"
import { SlotRouter } from "./slot-router.ts"

const O = "http://127.0.0.1:8080"

function router(
  slots: number | (() => number),
  parents: Record<string, string | undefined> = {},
  busy?: () => boolean,
) {
  let t = 0
  const calls = { props: 0, parent: 0 }
  const r = new SlotRouter({
    totalSlots: async () => {
      calls.props++
      return typeof slots === "function" ? slots() : slots
    },
    parentOf: async (id) => {
      calls.parent++
      if (id === "boom") throw new Error("lookup failed")
      return parents[id]
    },
    slotBusy: busy
      ? async () => {
          const b = busy()
          if (b === undefined) throw new Error("no /slots")
          return b
        }
      : undefined,
    now: () => ++t,
  })
  return { r, calls, advance: (ms: number) => (t += ms) }
}

test("one slot: nothing is pinned", async () => {
  const { r } = router(1, { child: "root" })
  assert.equal(await r.route({ origin: O, sessionID: "root", kind: "primary" }), undefined)
  assert.equal(await r.route({ origin: O, sessionID: "child", kind: "primary" }), undefined)
  assert.equal(await r.route({ origin: O, sessionID: "root", kind: "title" }), undefined)
})

test("root primary and compaction stay on slot 0", async () => {
  const { r } = router(2)
  assert.deepEqual(await r.route({ origin: O, sessionID: "root", kind: "primary" }), {
    slot: 0,
    lane: "main",
    reason: "root primary",
  })
  assert.equal((await r.route({ origin: O, sessionID: "root", kind: "compaction" }))?.slot, 0)
})

test("subagents and titles never touch slot 0", async () => {
  const { r } = router(2, { child: "root" })
  assert.equal((await r.route({ origin: O, sessionID: "child", kind: "primary" }))?.slot, 1)
  assert.equal((await r.route({ origin: O, sessionID: "child", kind: "compaction" }))?.slot, 1)
  assert.equal((await r.route({ origin: O, sessionID: "root", kind: "title" }))?.slot, 1)
  // Without a /slots probe a root generate cannot know slot 0 is idle: side lane.
  assert.equal((await r.route({ origin: O, sessionID: "root", kind: "generate" }))?.slot, 1)
})

test("root generate (/btw) reuses the idle main lane and falls back to a side slot", async () => {
  let busy: boolean | undefined = false
  const { r } = router(2, { child: "root" }, () => busy as boolean)
  assert.deepEqual(await r.route({ origin: O, sessionID: "root", kind: "generate" }), {
    slot: 0,
    lane: "main",
    reason: "root generate",
  })
  busy = true
  assert.deepEqual(await r.route({ origin: O, sessionID: "root", kind: "generate" }), {
    slot: 1,
    lane: "side",
    reason: "generate (main lane busy)",
  })
  busy = undefined // /slots unreadable: treat as busy
  assert.equal((await r.route({ origin: O, sessionID: "root", kind: "generate" }))?.slot, 1)
  busy = false
  // A subagent's generate stays on its own side slot even when slot 0 is idle.
  assert.equal((await r.route({ origin: O, sessionID: "child", kind: "generate" }))?.slot, 1)
})

test("side lanes are sticky per subagent and spread across free side slots", async () => {
  const { r } = router(3, { a: "root", b: "root" })
  const a1 = (await r.route({ origin: O, sessionID: "a", kind: "primary" }))?.slot
  const b1 = (await r.route({ origin: O, sessionID: "b", kind: "primary" }))?.slot
  assert.notEqual(a1, b1)
  assert.ok(a1! >= 1 && b1! >= 1)
  assert.equal((await r.route({ origin: O, sessionID: "a", kind: "primary" }))?.slot, a1)
  assert.equal((await r.route({ origin: O, sessionID: "b", kind: "primary" }))?.slot, b1)
})

test("parent lookups and /props are cached; a failed lookup routes as root", async () => {
  const { r, calls, advance } = router(2, { child: "root" })
  await r.route({ origin: O, sessionID: "child", kind: "primary" })
  await r.route({ origin: O, sessionID: "child", kind: "primary" })
  assert.equal(calls.parent, 1)
  assert.equal(calls.props, 1)
  advance(31_000)
  await r.route({ origin: O, sessionID: "child", kind: "primary" })
  assert.equal(calls.props, 2)
  assert.equal((await r.route({ origin: O, sessionID: "boom", kind: "primary" }))?.slot, 0)
})

test("an unreadable slot count disables pinning", async () => {
  const { r } = router(() => {
    throw new Error("down")
  })
  assert.equal(await r.route({ origin: O, sessionID: "x", kind: "title" }), undefined)
})

test("a shrunken server drops stale sticky slots", async () => {
  let n = 3
  const { r, advance } = router(() => n, { a: "root", b: "root" })
  await r.route({ origin: O, sessionID: "a", kind: "primary" })
  const b = (await r.route({ origin: O, sessionID: "b", kind: "primary" }))?.slot
  assert.equal(b, 2)
  n = 2
  advance(31_000)
  assert.equal((await r.route({ origin: O, sessionID: "b", kind: "primary" }))?.slot, 1)
})
