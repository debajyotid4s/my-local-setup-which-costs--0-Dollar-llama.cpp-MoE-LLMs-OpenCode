import test from "node:test"
import assert from "node:assert/strict"
import { definition } from "./plugin.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function harness(models: Record<string, string> = {}) {
  const queue: any[] = []
  const compactions: string[] = []
  let stopped = false

  const ctx: any = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        model: {
          providerID: models[sessionID] ?? "v100",
          id: models[sessionID] === "deepseek" ? "x" : "m",
        },
      }),
      compact: async ({ sessionID }: { sessionID: string }) => {
        compactions.push(sessionID)
        return { sessionID }
      },
    },
    model: {
      list: async () => [
        { providerID: "v100", id: "m", limit: { context: 1000 } },
        { providerID: "deepseek", id: "x", limit: { context: 1000 } },
      ],
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          while (!stopped) {
            if (queue.length) yield queue.shift()
            else await sleep(5)
          }
        },
      }),
    },
  }

  return {
    ctx,
    compactions,
    send: (type: string, data: any) => queue.push({ type, data }),
    wait: async (ms = 300) => await sleep(ms),
    stop: () => {
      stopped = true
    },
  }
}

async function start(h: ReturnType<typeof harness>, provider?: string) {
  process.env.DEFERRED_COMPACTION_POLL_MS = "50"
  // Deterministic threshold for the small limits used in these wiring tests.
  process.env.DEFERRED_COMPACTION_THRESHOLD = "0.8"
  if (provider) process.env.DEFERRED_COMPACTION_PROVIDER = provider
  else delete process.env.DEFERRED_COMPACTION_PROVIDER
  return await definition.setup(h.ctx)
}

test("compacts at a safe point after execution ends", async (t) => {
  const h = harness()
  const cleanup = await start(h)
  t.after(async () => { h.stop(); await cleanup?.() })
  h.send("session.created", { sessionID: "ses_a", model: { providerID: "v100", id: "m" } })
  await h.wait(50)
  h.send("session.execution.started", { sessionID: "ses_a" })
  h.send("session.step.ended", { sessionID: "ses_a", tokens: { input: 17, output: 2, cache: { read: 881 } }, finish: "stop" })
  h.send("session.execution.succeeded", { sessionID: "ses_a" })
  await h.wait()
  assert.deepEqual(h.compactions, ["ses_a"])
})

test("does not compact while a tool is in flight", async (t) => {
  const h = harness()
  const cleanup = await start(h)
  t.after(async () => { h.stop(); await cleanup?.() })
  h.send("session.created", { sessionID: "ses_b", model: { providerID: "v100", id: "m" } })
  await h.wait(50)
  h.send("session.execution.started", { sessionID: "ses_b" })
  h.send("session.tool.called", { sessionID: "ses_b", id: "call_1" })
  h.send("session.step.ended", { sessionID: "ses_b", tokens: { input: 900, output: 0 }, finish: "stop" })
  h.send("session.execution.succeeded", { sessionID: "ses_b" })
  await h.wait()
  assert.deepEqual(h.compactions, [])

  h.send("session.tool.success", { sessionID: "ses_b", id: "call_1" })
  await h.wait()
  assert.deepEqual(h.compactions, ["ses_b"])
})

test("ignores sessions from another provider by default", async (t) => {
  const h = harness({ ses_cloud: "deepseek" })
  const cleanup = await start(h)
  t.after(async () => { h.stop(); await cleanup?.() })
  h.send("session.created", { sessionID: "ses_cloud", model: { providerID: "deepseek", id: "x" } })
  await h.wait(50)
  h.send("session.execution.started", { sessionID: "ses_cloud" })
  h.send("session.step.ended", { sessionID: "ses_cloud", tokens: { input: 999, output: 0 }, finish: "stop" })
  h.send("session.execution.succeeded", { sessionID: "ses_cloud" })
  await h.wait()
  assert.deepEqual(h.compactions, [])
})

test("manages every provider when set to *", async (t) => {
  const h = harness({ ses_cloud: "deepseek" })
  const cleanup = await start(h, "*")
  t.after(async () => { h.stop(); await cleanup?.() })
  h.send("session.created", { sessionID: "ses_cloud", model: { providerID: "deepseek", id: "x" } })
  await h.wait(50)
  h.send("session.execution.started", { sessionID: "ses_cloud" })
  h.send("session.step.ended", { sessionID: "ses_cloud", tokens: { input: 999, output: 0 }, finish: "stop" })
  h.send("session.execution.succeeded", { sessionID: "ses_cloud" })
  await h.wait()
  assert.deepEqual(h.compactions, ["ses_cloud"])
})

test("context anchor: ledger persisted, checkpoint anchored, compaction rules at the tail", async (t) => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "anchor-"))
  process.env.CONTEXT_ANCHOR_DIR = dir
  // The anchor's registration (scoped) is the one under test; the model probe is unscoped.
  const hooks = new Map<string, { cb: (e: any) => any; options?: any }>()
  const h = harness()
  h.ctx.session.hook = async (name: string, cb: any, options?: any) => {
    if (options || !hooks.has(name)) hooks.set(name, { cb, options })
  }
  const cleanup = await start(h)
  t.after(async () => {
    h.stop()
    await cleanup?.()
    delete process.env.CONTEXT_ANCHOR_DIR
    rmSync(dir, { recursive: true, force: true })
  })
  assert.deepEqual([...hooks.keys()].sort(), ["compaction", "context", "prompt"])
  assert.deepEqual(hooks.get("context")!.options, { providerID: "v100" })

  hooks.get("prompt")!.cb({ sessionID: "ses_a", prompt: { text: "effort:deep build the Go CLI" } })
  const saved = JSON.parse(readFileSync(join(dir, "ses_a.json"), "utf8"))
  assert.equal(saved.goal, "build the Go CLI")

  const event = {
    sessionID: "ses_a",
    model: { providerID: "v100", id: "m" },
    messages: [{ id: "cp", role: "user", content: [{ type: "text", text: "<conversation-checkpoint>\nsum" }] }],
  }
  hooks.get("context")!.cb(event)
  assert.match(event.messages[0].content.at(-1)!.text, /<task-ledger>[\s\S]*> build the Go CLI/)
  assert.equal(event.messages.length, 1)

  const compaction = { ...event, messages: [{ role: "user", content: "build the Go CLI" }] as any[] }
  hooks.get("compaction")!.cb(compaction)
  assert.equal(compaction.messages.at(-1).role, "system")
  assert.match(compaction.messages.at(-1).content[0].text, /only when a tool result/)
})

test("a session on the default model (no session.model) is managed from the request hook", async (t) => {
  const h = harness()
  h.ctx.session.get = async () => ({})
  // The live 2.4 shape: an envelope, not a bare array.
  const list = h.ctx.model.list
  h.ctx.model.list = async () => ({ location: { directory: "/p" }, data: await list() })
  const hooks: Array<{ name: string; cb: (e: any) => any; options?: any }> = []
  h.ctx.session.hook = async (name: string, cb: any, options?: any) => void hooks.push({ name, cb, options })
  process.env.CONTEXT_ANCHOR = "0"
  const cleanup = await start(h)
  t.after(async () => { h.stop(); await cleanup?.(); delete process.env.CONTEXT_ANCHOR })
  h.send("session.execution.started", { sessionID: "ses_d" })
  await h.wait(50)
  for (const hook of hooks.filter((x) => x.name === "context" && !x.options)) {
    hook.cb({ sessionID: "ses_d", model: { providerID: "v100", id: "m" }, messages: [] })
  }
  await h.wait(50)
  h.send("session.step.ended", { sessionID: "ses_d", tokens: { input: 17, output: 2, cache: { read: 881 } }, finish: "stop" })
  h.send("session.execution.succeeded", { sessionID: "ses_d" })
  await h.wait()
  assert.deepEqual(h.compactions, ["ses_d"])
})
