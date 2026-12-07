// Integration test for the controller wiring. It uses a fake plugin context and
// a stubbed fetch, so it does not need a running llama-server.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { definition, type RuntimeContext } from "./adaptive-reasoning.ts"

process.env.ADAPTIVE_REASONING_LOG = "/tmp/opencode/adaptive-reasoning-test.log"
writeFileSync(process.env.ADAPTIVE_REASONING_LOG, "")

type Handler = (event: any) => void | Promise<void>

function harness() {
  const handlers: Record<string, Handler> = {}
  const queue: any[] = []
  let wake: (() => void) | undefined
  const ctx = {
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

test("FAST disables thinking and leaves reasoning control off", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s1", prompt: { text: "hi" } })
    const event = { sessionID: "s1", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](event)
    const body = (await event.request.json()) as any
    assert.equal(body.reasoning_effort, "none")
    assert.equal(body.chat_template_kwargs.enable_thinking, false)
    assert.equal(body.reasoning_control, undefined)
    assert.equal(body.thinking_budget_tokens, undefined)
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
    assert.equal(stepBody.thinking_budget_tokens, 1024, "continuation gets the 1K step budget")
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

test("repeated reasoning ends the completion through the control endpoint", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; body: any }> = []

  globalThis.fetch = (async (input: any, init?: any) => {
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
    assert.equal(body.thinking_budget_tokens, 1024, "a mid-turn tool result gets the step budget")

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
    assert.equal(body.thinking_budget_tokens, 1024, "a long turn stays L0")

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
    assert.equal(body.thinking_budget_tokens, 1024, "12 old tool results must not raise the new turn's budget")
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
    assert.equal(body.reasoning_effort, "none")
    assert.equal(body.chat_template_kwargs.enable_thinking, false)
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

test("a 13-request turn logs 4096 then 1024 x 12", async () => {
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
    assert.deepEqual(budgets, [4096, ...Array(12).fill(1024)])
    const log = readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8")
    assert.match(log, /request s-13: tier=L0 start budget=4096/)
    assert.equal((log.match(/request s-13: tier=L0 step budget=1024/g) ?? []).length, 12)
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
    assert.equal(await body(), 1024, "back to L0 after three successes")
  } finally {
    cleanup()
  }
})
