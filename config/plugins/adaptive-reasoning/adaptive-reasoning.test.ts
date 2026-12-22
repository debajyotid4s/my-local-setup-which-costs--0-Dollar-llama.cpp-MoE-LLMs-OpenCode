// Integration test for the controller wiring. It uses a fake plugin context and
// a stubbed fetch, so it does not need a running llama-server.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { definition, WARM_PROMPT, type RuntimeContext } from "./adaptive-reasoning.ts"

process.env.ADAPTIVE_REASONING_LOG = "/tmp/opencode/adaptive-reasoning-test.log"
writeFileSync(process.env.ADAPTIVE_REASONING_LOG, "")

// Hermetic by default: a llama-server running on :8080 must not leak into the
// tests through slot routing. Tests that need /props or /slots stub fetch themselves.
const liveFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith("/props") || url.endsWith("/slots")) return new Response("", { status: 404 })
  return liveFetch(input, init)
}) as typeof fetch

type Handler = (event: any) => void | Promise<void>

function harness() {
  // The root-lane registry is process-wide; start each test with a fresh one.
  delete (globalThis as any)[Symbol.for("qwen-v100.root-lanes.v2")]
  delete (globalThis as any)[Symbol.for("qwen-v100.prompted-sessions")]
  const handlers: Record<string, Handler> = {}
  const queue: any[] = []
  let wake: (() => void) | undefined
  const ctx = {
    presence: async () => ({ open: () => undefined }),
    session: {
      hook: async (name: string, callback: Handler) => {
        handlers[name] = callback
        return { dispose() {} }
      },
      synthetic: async () => ({}),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) =>
        (async function* () {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift()
            else
              await new Promise<void>((resolve) => {
                wake = resolve
                signal.addEventListener("abort", resolve, { once: true })
              })
          }
        })(),
    },
  } as unknown as RuntimeContext
  return { ctx, handlers, emit: (event: any) => { queue.push(event); wake?.(); wake = undefined } }
}

const MODEL = { providerID: "v100", id: "qwen4-35b-a3b-ud-iq4-xs" }

function request(body: Record<string, unknown> = { messages: [] }): Request {
  return new Request("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function sse(...chunks: string[]): Response {
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function reasoning(text: string, id = "chatcmpl-1"): string {
  return data({ id, choices: [{ delta: { reasoning_content: text } }] })
}

async function waitFor(check: () => boolean, timeout = 1000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for the hook")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test("FAST keeps the template's thinking flag and uses a zero budget (prefix cache stays valid)", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s1", prompt: { text: "hi" } })
    const event = { sessionID: "s1", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.reasoning_effort, undefined)
    assert.equal(body.chat_template_kwargs.enable_thinking, true, "false would rewrite the system header")
    assert.equal(body.reasoning_control, true)
    assert.equal(body.thinking_budget_tokens, 0)
  } finally {
    cleanup()
  }
})

test("a coding prompt keeps thinking and arms control across continuations", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s2", prompt: { text: "fix the failing test" } })
    const start = { sessionID: "s2", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](start)
    const startBody = (await start.request.json()) as any
    assert.equal(startBody.chat_template_kwargs.enable_thinking, true)
    assert.equal(startBody.reasoning_control, true)
    assert.equal(startBody.thinking_budget_tokens, 4096, "turn start gets the 4K budget")

    const step = {
      sessionID: "s2",
      model: MODEL,
      kind: "primary",
      request: request({
        messages: [
          { role: "user", content: "fix the failing test" },
          { role: "tool", content: "ok", tool_call_id: "t1" },
        ],
      }),
    }
    await handlers["http.request"](step)
    const stepBody = (await step.request.json()) as any
    assert.equal(stepBody.chat_template_kwargs.enable_thinking, true)
    assert.equal(stepBody.thinking_budget_tokens, 2048, "continuation gets the 2K step budget")
  } finally {
    cleanup()
  }
})

test("auxiliary requests are left untouched", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    const original = request()
    const event = { sessionID: "s3", model: MODEL, kind: "title", request: original }
    await handlers["http.request"](event)
    assert.equal(event.request, original)
    const body = (await event.request.json()) as any
    assert.equal(body.chat_template_kwargs, undefined)
  } finally {
    cleanup()
  }
})

test("/btw side question gets a short budget and the idle main slot", async () => {
  const { ctx, handlers } = harness()
  ;(ctx.session as any).get = async () => ({ parentID: undefined })
  const cleanup = await definition.setup(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.endsWith("/props")) return new Response(JSON.stringify({ total_slots: 2 }), { status: 200 })
    if (url.endsWith("/slots"))
      return new Response(JSON.stringify([{ id: 0, is_processing: false }, { id: 1, is_processing: false }]), {
        status: 200,
      })
    return new Response("", { status: 404 })
  }) as typeof fetch
  try {
    const history = [
      { role: "system", content: "sys" },
      { role: "user", content: "fix the parser" },
      { role: "assistant", content: "done" },
    ]
    const btw = {
      sessionID: "s-btw",
      model: MODEL,
      kind: "generate",
      request: request({
        messages: [
          ...history,
          { role: "user", content: "The user is asking a quick side question about the conversation so far.\nwhich file?" },
        ],
      }),
    }
    await handlers["http.request"](btw)
    const body = (await btw.request.json()) as any
    assert.equal(body.id_slot, 0, "an idle main lane serves the side question from its prefix cache")
    assert.equal(body.thinking_budget_tokens, 1024)
    assert.equal(body.chat_template_kwargs.enable_thinking, true)
    assert.deepEqual(body.messages.slice(0, 3), history, "the replayed prefix is not changed")

    // Another generate (not /btw) gets only the pin.
    const other = {
      sessionID: "s-btw",
      model: MODEL,
      kind: "generate",
      request: request({ messages: [...history, { role: "user", content: "judge the goal" }] }),
    }
    await handlers["http.request"](other)
    const otherBody = (await other.request.json()) as any
    assert.equal(otherBody.id_slot, 0)
    assert.equal(otherBody.thinking_budget_tokens, undefined)
  } finally {
    globalThis.fetch = originalFetch
    cleanup()
  }
})

test("repeated reasoning ends the completion through the control endpoint", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; body: any }> = []

  globalThis.fetch = (async (input: any, init?: any) => {
    // A server without /props: slot routing stays off and is not recorded here.
    if (String(input).endsWith("/props")) return new Response("", { status: 404 })
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) })
    return new Response(JSON.stringify({ success: true }), { status: 200 })
  }) as typeof fetch

  try {
    await handlers.prompt({ sessionID: "s4", prompt: { text: "fix the failing test" } })
    const event = { sessionID: "s4", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)

    const block = Array.from({ length: 160 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
    const response = sse(
      data({ id: "chatcmpl-1", choices: [{ delta: { role: "assistant" } }] }),
      reasoning(block),
      reasoning(block),
      reasoning(block),
      reasoning(block),
    )

    const responseEvent = {
      sessionID: "s4",
      model: MODEL,
      kind: "primary",
      request: event.request,
      response,
    }
    handlers["http.response"](responseEvent)

    // The tap is in-line: it only sees bytes while the consumer reads the stream.
    const forwarded = await responseEvent.response.text()
    assert.match(forwarded, /chatcmpl-1/, "the stream must reach the consumer unchanged")

    await waitFor(() => calls.length > 0)

    assert.equal(calls[0].url, "http://127.0.0.1:8080/v1/chat/completions/control")
    assert.deepEqual(calls[0].body, {
      id: "chatcmpl-1",
      action: "reasoning_end",
      model: MODEL.id,
    })
  } finally {
    globalThis.fetch = originalFetch
    cleanup()
  }
})

test("Gate 1 promotes a violated FAST contract to L0", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s5", prompt: { text: "hi" } })
    const event = {
      sessionID: "s5",
      model: MODEL,
      kind: "primary",
      request: request({
        messages: [
          { role: "user", content: "hi" },
          { role: "tool", content: "ok", tool_call_id: "t1" },
        ],
      }),
    }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.chat_template_kwargs.enable_thinking, true)
    assert.equal(body.reasoning_control, true)
    assert.equal(body.thinking_budget_tokens, 2048, "a mid-turn tool result gets the step budget")

    const next = { sessionID: "s5", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](next)
    const nextBody = (await next.request.json()) as any
    assert.equal(nextBody.chat_template_kwargs.enable_thinking, true)
    assert.match(
      readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8"),
      /upgrade FAST -> L0 for s5: tool result detected/,
    )
  } finally {
    cleanup()
  }
})

test("four tool rounds do not escalate (round count is not a difficulty signal)", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s6", prompt: { text: "fix the bug" } })
    const messages = Array.from({ length: 4 }, (_, i) => ({
      role: "tool",
      content: "ok",
      tool_call_id: `t${i}`,
    }))
    const event = {
      sessionID: "s6",
      model: MODEL,
      kind: "primary",
      request: request({ messages }),
    }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.chat_template_kwargs.enable_thinking, true)
    assert.equal(body.reasoning_control, true)
    assert.equal(body.thinking_budget_tokens, 2048, "a long turn stays L0")

    await handlers.prompt({ sessionID: "s6", prompt: { text: "fix the next bug" } })
    const next = { sessionID: "s6", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](next)
    const nextBody = (await next.request.json()) as any
    assert.equal(nextBody.chat_template_kwargs.enable_thinking, true)
    assert.equal(nextBody.thinking_budget_tokens, 4096, "a new turn starts at L0")
  } finally {
    cleanup()
  }
})

test("oversized primary request is rejected before the model", async () => {
  process.env.ADAPTIVE_REASONING_MAX_REQUEST_BYTES = "1024"
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-big", prompt: { text: "hello" } })
    const event = {
      sessionID: "s-big",
      model: MODEL,
      kind: "primary",
      request: request({ messages: [{ role: "user", content: "x".repeat(2048) }] }),
    }
    await assert.rejects(
      () => handlers["http.request"](event),
      /guard for this model/,
    )
  } finally {
    cleanup()
    delete process.env.ADAPTIVE_REASONING_MAX_REQUEST_BYTES
  }
})

test("budget selection counts only the current turn, not the whole history", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-turn", prompt: { text: "fix the bug" } })
    const old = Array.from({ length: 12 }, (_, i) => ({ role: "tool", content: "ok", tool_call_id: `old${i}` }))
    const event = {
      sessionID: "s-turn",
      model: MODEL,
      kind: "primary",
      request: request({
        messages: [
          ...old,
          { role: "user", content: "now fix the bug" },
          { role: "tool", content: "ok", tool_call_id: "new1" },
        ],
      }),
    }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.thinking_budget_tokens, 2048, "12 old tool results must not raise the new turn's budget")
  } finally {
    cleanup()
  }
})

test("FAST survives old tool results in the history", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-fast", prompt: { text: "thanks" } })
    const event = {
      sessionID: "s-fast",
      model: MODEL,
      kind: "primary",
      request: request({
        messages: [
          { role: "tool", content: "ok", tool_call_id: "old1" },
          { role: "user", content: "thanks" },
        ],
      }),
    }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.thinking_budget_tokens, 0, "still FAST: a tool result from an earlier turn does not upgrade it")
    assert.equal(body.chat_template_kwargs.enable_thinking, true)
  } finally {
    cleanup()
  }
})

test("a new prompt resets the tier; L2 does not outlive its turn", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-reset", prompt: { text: "ultrathink fix the bug" } })
    const tools = Array.from({ length: 4 }, (_, i) => ({ role: "tool", content: "ok", tool_call_id: `t${i}` }))
    const deep = {
      sessionID: "s-reset",
      model: MODEL,
      kind: "primary",
      request: request({ messages: [{ role: "user", content: "fix the bug" }, ...tools] }),
    }
    await handlers["http.request"](deep)
    assert.equal(((await deep.request.json()) as any).thinking_budget_tokens, 10240, "L2 continuation")

    await handlers.prompt({ sessionID: "s-reset", prompt: { text: "update the README" } })
    const next = {
      sessionID: "s-reset",
      model: MODEL,
      kind: "primary",
      request: request({ messages: [...tools, { role: "user", content: "update the README" }] }),
    }
    await handlers["http.request"](next)
    assert.equal(((await next.request.json()) as any).thinking_budget_tokens, 4096, "new turn returns to L0")
  } finally {
    cleanup()
  }
})

test("cancelling the consumer cancels the source (no tee holding the socket open)", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-cancel", prompt: { text: "fix the bug" } })
    const event = { sessionID: "s-cancel", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)

    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(data({ id: "c1", choices: [{ delta: { role: "assistant" } }] })))
      },
      cancel() {
        cancelled = true
      },
    })
    const responseEvent = {
      sessionID: "s-cancel",
      model: MODEL,
      kind: "primary",
      request: event.request,
      response: new Response(source, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }
    handlers["http.response"](responseEvent)
    const reader = responseEvent.response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await waitFor(() => cancelled)
    assert.equal(cancelled, true)
  } finally {
    cleanup()
  }
})

test("abort watchdog reports slot release and a stuck slot", async () => {
  process.env.ADAPTIVE_REASONING_ABORT_GRACE_MS = "1200"
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  const originalFetch = globalThis.fetch
  let phase: "idle" | "busy" = "idle"
  globalThis.fetch = (async (input: any) => {
    if (String(input).endsWith("/slots")) {
      return new Response(JSON.stringify([{ id: 0, is_processing: phase === "busy" }]), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  try {
    for (const [session, expected, mode] of [
      ["s-abort-ok", /abort: slot released .* for s-abort-ok/, "idle"],
      ["s-abort-stuck", /abort: slot STILL BUSY .* for s-abort-stuck/, "busy"],
    ] as const) {
      phase = mode
      await handlers.prompt({ sessionID: session, prompt: { text: "fix the bug" } })
      const controller = new AbortController()
      const base = request()
      const withSignal = new Request(base.url, {
        method: "POST",
        headers: base.headers,
        body: await base.text(),
        signal: controller.signal,
      })
      await handlers["http.request"]({ sessionID: session, model: MODEL, kind: "primary", request: withSignal })
      controller.abort()
      await waitFor(() => expected.test(readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8")), 4000)
    }
  } finally {
    globalThis.fetch = originalFetch
    cleanup()
    delete process.env.ADAPTIVE_REASONING_ABORT_GRACE_MS
  }
})

test("an explicit reasoning variant passes through unchanged", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-explicit", prompt: { text: "fix the bug" } })
    const original = request({ messages: [], thinking_budget_tokens: 777 })
    const event = { sessionID: "s-explicit", model: MODEL, kind: "primary", request: original }
    await handlers["http.request"](event)
    assert.equal(event.request, original, "the request body must not be rewritten")
    const body = (await event.request.json()) as any
    assert.equal(body.thinking_budget_tokens, 777)
    assert.equal(body.reasoning_control, undefined)
    assert.match(
      readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8"),
      /pass-through s-explicit: explicit thinking_budget_tokens/,
    )
  } finally {
    cleanup()
  }
})

test("a 13-request turn logs 4096 then 2048 x 12", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-13", prompt: { text: "fix the bug" } })
    const budgets: number[] = []
    const tools: any[] = []
    for (let i = 0; i < 13; i += 1) {
      const event = {
        sessionID: "s-13",
        model: MODEL,
        kind: "primary",
        request: request({ messages: [{ role: "user", content: "fix the bug" }, ...tools] }),
      }
      await handlers["http.request"](event)
      budgets.push(((await event.request.json()) as any).thinking_budget_tokens)
      tools.push({ role: "tool", content: "ok", tool_call_id: `t${i}` })
    }
    assert.deepEqual(budgets, [4096, ...Array(12).fill(2048)])
    const log = readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8")
    assert.match(log, /request s-13: tier=L0 start budget=4096/)
    assert.equal((log.match(/request s-13: tier=L0 step budget=2048/g) ?? []).length, 12)
  } finally {
    cleanup()
  }
})

test("two failed tools escalate to L1; three successes drop back to L0", async () => {
  const { ctx, handlers, emit } = harness()
  const cleanup = await definition.setup(ctx)
  const body = async (): Promise<number> => {
    const event = {
      sessionID: "s-fail",
      model: MODEL,
      kind: "primary",
      request: request({
        messages: [
          { role: "user", content: "fix the bug" },
          { role: "tool", content: "x", tool_call_id: "t1" },
        ],
      }),
    }
    await handlers["http.request"](event)
    return ((await event.request.json()) as any).thinking_budget_tokens
  }
  try {
    await handlers.prompt({ sessionID: "s-fail", prompt: { text: "fix the bug" } })
    emit({ type: "session.execution.started", data: { sessionID: "s-fail" } })
    emit({ type: "session.tool.failed", data: { sessionID: "s-fail", id: "1" } })
    emit({ type: "session.tool.failed", data: { sessionID: "s-fail", id: "2" } })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(await body(), 4096, "L1 step budget after two failures")

    for (let i = 0; i < 3; i += 1) emit({ type: "session.tool.success", data: { sessionID: "s-fail", id: `s${i}` } })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(await body(), 2048, "back to L0 after three successes")
  } finally {
    cleanup()
  }
})

test("slot routing pins root turns to slot 0 and subagents/titles to a side slot", async () => {
  const { ctx, handlers } = harness()
  ;(ctx.session as any).get = async ({ sessionID }: { sessionID: string }) =>
    sessionID === "child" ? { parentID: "root" } : { parentID: undefined }
  const originalFetch = globalThis.fetch
  let propsCalls = 0
  globalThis.fetch = (async (input: any) => {
    if (String(input).endsWith("/props")) {
      propsCalls++
      return new Response(JSON.stringify({ total_slots: 2 }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  const cleanup = await definition.setup(ctx)
  try {
    const send = async (sessionID: string, kind: string, body: Record<string, unknown> = { messages: [] }) => {
      const event = { sessionID, model: MODEL, kind, request: request(body) }
      await handlers["http.request"](event)
      return JSON.parse(await event.request.text())
    }
    await handlers.prompt({ sessionID: "root", prompt: { text: "fix the failing test" } })
    const root = await send("root", "primary")
    assert.equal(root.id_slot, 0)
    assert.equal(root.thinking_budget_tokens, 4096, "the reasoning policy still applies")
    assert.equal((await send("root", "compaction")).id_slot, 0)
    assert.equal((await send("child", "primary")).id_slot, 1)
    const title = await send("root", "title", { messages: [], max_tokens: 32 })
    assert.equal(title.id_slot, 1)
    assert.equal(title.thinking_budget_tokens, undefined, "titles get no reasoning policy")
    // Explicit variants keep their thinking settings verbatim but are still pinned.
    const explicit = await send("root", "primary", { messages: [], reasoning_effort: "high" })
    assert.equal(explicit.id_slot, 0)
    assert.equal(explicit.reasoning_effort, "high")
    assert.equal(explicit.thinking_budget_tokens, undefined)
    // A caller-chosen slot is never overridden.
    assert.equal((await send("child", "primary", { messages: [], id_slot: 0 })).id_slot, 0)
    assert.equal(propsCalls, 1, "/props is cached")
  } finally {
    globalThis.fetch = originalFetch
    cleanup()
  }
})

test("ADAPTIVE_REASONING_SLOT_ROUTING=0 leaves bodies unpinned", async () => {
  process.env.ADAPTIVE_REASONING_SLOT_ROUTING = "0"
  const { ctx, handlers } = harness()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ total_slots: 2 }), { status: 200 })) as typeof fetch
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "r", prompt: { text: "fix it" } })
    const event = { sessionID: "r", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)
    assert.equal(JSON.parse(await event.request.text()).id_slot, undefined)
  } finally {
    delete process.env.ADAPTIVE_REASONING_SLOT_ROUTING
    globalThis.fetch = originalFetch
    cleanup()
  }
})

test("past-turn reasoning is dropped from every request that replays the session (ADR-026)", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-pt", prompt: { text: "fix the failing test" } })
    for (const kind of ["primary", "compaction", "generate"]) {
      const event = { sessionID: "s-pt", model: MODEL, kind, request: request() }
      await handlers["http.request"](event)
      const body = (await event.request.json()) as any
      assert.equal(body.chat_template_kwargs?.preserve_thinking, false, `${kind} scrubs past thinking`)
    }
    // A caller that sets preserve_thinking itself keeps its choice.
    const own = {
      sessionID: "s-pt",
      model: MODEL,
      kind: "primary",
      request: request({ chat_template_kwargs: { preserve_thinking: true } }),
    }
    await handlers["http.request"](own)
    assert.equal(((await own.request.json()) as any).chat_template_kwargs.preserve_thinking, true)
  } finally {
    cleanup()
  }
})

test("ADAPTIVE_REASONING_PRESERVE_THINKING=1 keeps past reasoning", async () => {
  process.env.ADAPTIVE_REASONING_PRESERVE_THINKING = "1"
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-keep", prompt: { text: "fix the failing test" } })
    const event = { sessionID: "s-keep", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)
    assert.equal(((await event.request.json()) as any).chat_template_kwargs.preserve_thinking, undefined)
  } finally {
    delete process.env.ADAPTIVE_REASONING_PRESERVE_THINKING
    cleanup()
  }
})

test("idle warm-up: a 1-token generate on the main slot after a root turn ends", async () => {
  process.env.ADAPTIVE_REASONING_WARM_DELAY_MS = "0"
  const { ctx, handlers, emit } = harness()
  const prompts: string[] = []
  ;(ctx.session as any).get = async () => ({ parentID: undefined })
  ;(ctx.session as any).generate = async (input: { sessionID: string; prompt: string }) => {
    prompts.push(input.prompt)
    // OpenCode replays the session and appends the prompt as a user message.
    const event = {
      sessionID: input.sessionID,
      model: MODEL,
      kind: "generate",
      request: request({
        messages: [{ role: "user", content: "fix it" }, { role: "user", content: input.prompt }],
        tools: [{ type: "function", function: { name: "read" } }],
      }),
    }
    await handlers["http.request"](event)
    warmBodies.push(await event.request.json())
  }
  const warmBodies: any[] = []
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-warm", prompt: { text: "fix the failing test" } })
    await handlers["http.request"]({ sessionID: "s-warm", model: MODEL, kind: "primary", request: request() })
    emit({ type: "session.execution.succeeded", data: { sessionID: "s-warm" } })
    await waitFor(() => warmBodies.length === 1)
    assert.equal(prompts[0], WARM_PROMPT)
    const body = warmBodies[0]
    assert.equal(body.max_tokens, 1)
    assert.equal(body.chat_template_kwargs.enable_thinking, true)
    assert.equal(body.chat_template_kwargs.preserve_thinking, false)
    assert.equal(body.tools.length, 1, "tools stay: they are part of the rendered prefix")

    // A session that never sent a managed primary request is not warmed.
    emit({ type: "session.execution.succeeded", data: { sessionID: "s-other" } })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(warmBodies.length, 1)

    // Compaction replaces the prefix with the summary: warm it when compaction ends.
    await handlers["http.request"]({ sessionID: "s-warm", model: MODEL, kind: "compaction", request: request() })
    emit({ type: "session.compaction.ended", data: { sessionID: "s-warm" } })
    await waitFor(() => warmBodies.length === 2)
    assert.equal(warmBodies[1].max_tokens, 1)
  } finally {
    delete process.env.ADAPTIVE_REASONING_WARM_DELAY_MS
    cleanup()
  }
})

test("an injected user-role notice mid-turn does not restart the turn budget", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-notice", prompt: { text: "start the dev server and check it" } })
    const send = async (messages: unknown[]) => {
      const event = { sessionID: "s-notice", model: MODEL, kind: "primary", request: request({ messages }) }
      await handlers["http.request"](event)
      return ((await event.request.json()) as any).thinking_budget_tokens
    }
    const prompt = { role: "user", content: "start the dev server and check it" }
    assert.equal(await send([prompt]), 4096, "turn start")
    const afterTool = [prompt, { role: "assistant", tool_calls: [{ id: "t1" }] }, { role: "tool", content: "ok", tool_call_id: "t1" }]
    assert.equal(await send(afterTool), 2048, "continuation")
    // OpenCode posts e.g. "background shell exited (143)" as a user-role message.
    const notice = { role: "user", content: "<system-reminder>Background shell sh_1 exited with code 143</system-reminder>" }
    assert.equal(await send([...afterTool, notice]), 2048, "a notice is not a new prompt")
    // The next real prompt starts a new turn.
    await handlers.prompt({ sessionID: "s-notice", prompt: { text: "now add a test" } })
    assert.equal(await send([...afterTool, notice, { role: "user", content: "now add a test" }]), 4096, "new prompt")
  } finally {
    cleanup()
  }
})

test("FAST upgrades to L0 on its second request even when a notice hides the tool result", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-fast", prompt: { text: "effort:fast what is 2+2" } })
    const send = async (messages: unknown[]) => {
      const event = { sessionID: "s-fast", model: MODEL, kind: "primary", request: request({ messages }) }
      await handlers["http.request"](event)
      return ((await event.request.json()) as any).thinking_budget_tokens
    }
    const prompt = { role: "user", content: "what is 2+2" }
    assert.equal(await send([prompt]), 0, "FAST turn start")
    const tool = [prompt, { role: "assistant", tool_calls: [{ id: "t1" }] }, { role: "tool", content: "4", tool_call_id: "t1" }]
    assert.equal(await send([...tool, { role: "user", content: "<system-reminder>notice</system-reminder>" }]), 2048)
  } finally {
    cleanup()
  }
})

test("a mid-turn user notice does not strip the turn's own reasoning (slot 0 prefix stays valid)", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    const past = [
      { role: "user", content: "earlier task" },
      { role: "assistant", content: "done", reasoning_content: "old thoughts" },
    ]
    await handlers.prompt({ sessionID: "s-pi", prompt: { text: "run the server in the background" } })
    const send = async (messages: unknown[]) => {
      const event = { sessionID: "s-pi", model: MODEL, kind: "primary", request: request({ messages }) }
      await handlers["http.request"](event)
      return (await event.request.json()) as any
    }
    const prompt = { role: "user", content: "run the server in the background" }
    const first = await send([...structuredClone(past), prompt])
    assert.equal(first.chat_template_kwargs.preserve_thinking, true)
    assert.equal(first.messages[1].reasoning_content, undefined, "past-turn reasoning stripped")

    const step = { role: "assistant", reasoning_content: "this turn's plan", tool_calls: [{ id: "t1" }] }
    const tool = { role: "tool", content: "started", tool_call_id: "t1" }
    const notice = { role: "user", content: "<system-reminder>Background shell exited (143)</system-reminder>" }
    const later = await send([...structuredClone(past), prompt, step, tool, notice])
    assert.equal(later.chat_template_kwargs.preserve_thinking, true)
    assert.equal(later.messages[1].reasoning_content, undefined, "past turn still stripped")
    assert.equal(later.messages[3].reasoning_content, "this turn's plan", "current turn kept across the notice")
  } finally {
    cleanup()
  }
})

test("the user's open project gets slot 0; an auto-resumed closed one does not", async () => {
  const mine = harness()
  const old = harness()
  const presence = async () => ({ open: (p: string) => p === "/mine" })
  Object.assign(mine.ctx, { presence, location: { directory: "/mine" } })
  Object.assign(old.ctx, { presence, location: { directory: "/old" } })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ total_slots: 2 }), { status: 200 })) as typeof fetch
  const cleanups = [await definition.setup(mine.ctx), await definition.setup(old.ctx)]
  const slot = async (h: typeof mine, sessionID: string) => {
    const event = { sessionID, model: MODEL, kind: "primary", request: request() }
    await h.handlers["http.request"](event)
    return ((await event.request.json()) as any).id_slot
  }
  try {
    assert.equal(await slot(old, "resumed"), 1, "resumed first, but nobody has it open")
    await mine.handlers.prompt({ sessionID: "work", prompt: { text: "fix the failing test" } })
    assert.equal(await slot(mine, "work"), 0)
    assert.equal(await slot(old, "resumed"), 1)
    mine.emit({ type: "session.execution.interrupted", data: { sessionID: "work" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(await slot(mine, "next"), 0, "an interrupted session makes way inside its project")
  } finally {
    globalThis.fetch = originalFetch
    for (const cleanup of cleanups) cleanup()
  }
})

test("a session of a closed project that resumed by itself is stopped, until it is prompted", async () => {
  const { ctx, handlers } = harness()
  const stopped: string[] = []
  Object.assign(ctx, { presence: async () => ({ open: (p: string) => p === "/mine" }), location: { directory: "/old" } })
  Object.assign(ctx.session, {
    interrupt: async ({ sessionID }: { sessionID: string }) => { stopped.push(sessionID) },
    get: async ({ sessionID }: { sessionID: string }) => ({ parentID: sessionID === "child" ? "p" : undefined }),
  })
  const cleanup = await definition.setup(ctx)
  const send = (sessionID: string) =>
    handlers["http.request"]({ sessionID, model: MODEL, kind: "primary", request: request() })
  try {
    await assert.rejects(async () => send("resumed"), /not open/)
    assert.deepEqual(stopped, ["resumed"])
    await send("child")
    await handlers.prompt({ sessionID: "resumed", prompt: { text: "continue the work" } })
    await send("resumed")
    assert.deepEqual(stopped, ["resumed"])
  } finally {
    cleanup()
  }
})

test("an open project resumes by itself as usual", async () => {
  const { ctx, handlers } = harness()
  let stopped = 0
  Object.assign(ctx, { presence: async () => ({ open: () => true }), location: { directory: "/mine" } })
  Object.assign(ctx.session, { interrupt: async () => { stopped++ } })
  const cleanup = await definition.setup(ctx)
  try {
    await handlers["http.request"]({ sessionID: "w", model: MODEL, kind: "primary", request: request() })
    assert.equal(stopped, 0)
  } finally {
    cleanup()
  }
})
