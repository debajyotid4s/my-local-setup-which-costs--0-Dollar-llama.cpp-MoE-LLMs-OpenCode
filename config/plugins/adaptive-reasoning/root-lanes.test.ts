import { test } from "node:test"
import assert from "node:assert/strict"
import { type ProcessInfo, presenceFrom, scanPresence } from "./project-presence.ts"
import { RootLanes } from "./root-lanes.ts"
import { SlotRouter } from "./slot-router.ts"

const MIN = 60_000

function setup(...openProjects: string[]) {
  const lanes = new RootLanes()
  const opened = new Set(openProjects)
  const world = { server: "1" }
  const presence = () => ({ open: (p: string) => opened.has(p), server: world.server })
  // Sessions are named "<project><number>": "a1" belongs to project "a".
  const at = (sessionID: string, now: number, tokens = 50_000) =>
    lanes.place({
      sessionID, project: sessionID[0], slots: 2, now, tokens, poolTokens: 393_216, presence: presence(), pickSide: () => 1,
    }).slot
  const touch = (project: string, now: number) => lanes.touch(project, now, presence())
  const nextTurn = (id: string) => { lanes.turnEnded(id); lanes.turnStarted(id) }
  return { lanes, opened, world, at, touch, nextTurn }
}

test("a resumed session of a closed project never takes slot 0", () => {
  const { at } = setup("a")
  assert.equal(at("b1", 0, 167_000), 1)
  assert.equal(at("a1", 1), 0)
  assert.equal(at("b1", 2, 167_000), 1)
})

test("a busy project keeps slot 0; an idle one hands it to the project that asks", () => {
  const { at, touch, lanes, nextTurn } = setup("a", "b")
  touch("a", 0)
  at("a1", 0)
  touch("b", 1)
  assert.equal(at("b1", 1), 1, "a is mid-turn")
  lanes.turnEnded("a1")
  assert.equal(at("b1", 2), 1, "b does not move mid-turn")
  nextTurn("b1")
  assert.equal(at("b1", 3), 0, "a is idle and b asks")
  assert.equal(at("a1", 4), 1, "now b is busy")
})

test("an idle project keeps slot 0 when nobody else asks", () => {
  const { at, touch, nextTurn } = setup("a", "b")
  touch("a", 0)
  at("a1", 0)
  nextTurn("a1")
  assert.equal(at("a1", 300 * MIN), 0)
})

test("a closed project cannot take slot 0 even from an idle one", () => {
  const { at, touch, lanes } = setup("a")
  touch("a", 0)
  at("a1", 0)
  lanes.turnEnded("a1")
  assert.equal(at("b1", 1), 1)
})

test("a prompt that has not sent its first request yet is not idle", () => {
  const { at, touch } = setup("a", "b")
  touch("a", 0)
  assert.equal(at("b1", 100), 1)
  assert.equal(at("a1", 200), 0)
})

test("closing the project hands slot 0 to the next open project at its next turn", () => {
  const { at, touch, opened, nextTurn } = setup("a", "b")
  touch("a", 0)
  at("a1", 0)
  at("b1", 1)
  opened.delete("a")
  assert.equal(at("b1", 2), 1, "no re-read in the middle of a turn")
  nextTurn("b1")
  touch("b", 3)
  assert.equal(at("b1", 3), 0)
  assert.equal(at("a1", 4), 1, "the closed project lost its place")
  opened.add("a")
  touch("a", 5)
  assert.equal(at("a1", 5), 1, "reopening does not take it back")
})

test("a user prompt beats a provisional lease of an open, auto-resumed project", () => {
  const { at, touch } = setup("a", "b")
  assert.equal(at("b1", 0), 0)
  touch("a", 1)
  assert.equal(at("a1", 1), 0)
  assert.equal(at("b1", 2), 1)
  touch("b", 3)
  assert.equal(at("a1", 4), 0, "a was confirmed first")
})

test("a llama-server restart starts over with the first project that touches it", () => {
  const { at, touch, world, nextTurn } = setup("a", "b")
  touch("a", 0)
  at("a1", 0)
  at("b1", 1)
  world.server = "2"
  nextTurn("b1")
  touch("b", 2)
  assert.equal(at("b1", 2), 0)
  assert.equal(at("a1", 3), 1)
})

test("inside one project: running sessions share lanes, an idle one makes way", () => {
  const { at, lanes, nextTurn } = setup("a")
  at("a1", 0)
  assert.equal(at("a2", 1), 1)
  assert.equal(at("a1", 2), 0)
  lanes.turnEnded("a1")
  assert.equal(at("a3", 3), 0)
  lanes.turnEnded("a3")
  assert.equal(at("a2", 5), 1, "not mid-turn")
  nextTurn("a2")
  assert.equal(at("a2", 6), 0)
})

test("running contexts that do not fit the pool together queue on slot 0", () => {
  const { at } = setup("a", "b")
  at("a1", 0, 229_000)
  assert.equal(at("b1", 1, 100_000), 1)
  assert.equal(at("b1", 2, 200_000), 0)
})

test("without process information a lease expires after a quiet period", () => {
  const lanes = new RootLanes()
  const at = (sessionID: string, now: number) =>
    lanes.place({
      sessionID, project: sessionID[0], slots: 2, now, tokens: 1, poolTokens: 393_216,
      presence: { open: () => undefined }, pickSide: () => 1,
    }).slot
  assert.equal(at("a1", 0), 0)
  assert.equal(at("b1", MIN), 1)
  assert.equal(at("c1", 11 * MIN), 0)
})

test("presence counts clients, not the background service", async () => {
  const p = (o: Partial<ProcessInfo>): ProcessInfo => ({ pid: "9", comm: "opencode", args: ["opencode"], cwd: "/", started: "5", ...o })
  const seen = presenceFrom([
    p({ cwd: "/w/a" }),
    p({ cwd: "/w/svc", args: ["opencode", "serve", "--service"] }),
    p({ cwd: "/w", args: ["opencode", "./c"] }),
    p({ comm: "llama-server", cwd: "/w/llama" }),
  ])
  assert.deepEqual(["/w/a", "/w/svc", "/w/c", "/w/a2", "/w/llama"].map((d) => seen.open(d)), [true, false, true, false, false])
  assert.equal(seen.server, "9:5")
  assert.notEqual(await scanPresence(), undefined)
})

test("routers share one registry and /btw stays off a leased slot 0", async () => {
  const lanes = new RootLanes()
  const make = () => new SlotRouter({
    totalSlots: async () => 2, parentOf: async () => undefined, slotBusy: async () => false, lanes,
    presence: async () => ({ open: () => true }),
  })
  const [r1, r2] = [make(), make()]
  const go = async (r: SlotRouter, sessionID: string, project: string, kind: "primary" | "compaction" | "generate") =>
    (await r.route({ origin: "http://127.0.0.1:8080", sessionID, project, kind }))?.slot
  assert.equal(await go(r1, "a", "/a", "primary"), 0)
  assert.equal(await go(r2, "b", "/b", "primary"), 1)
  assert.equal(await go(r2, "b", "/b", "compaction"), 1)
  assert.equal(await go(r2, "b", "/b", "generate"), 1)
  assert.equal(await go(r2, "c", "/b", "generate"), 1)
  assert.equal(await go(r1, "a", "/a", "generate"), 0)
})
