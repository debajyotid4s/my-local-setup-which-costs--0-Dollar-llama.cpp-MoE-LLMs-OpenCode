// Integration test for the controller wiring. It uses a fake plugin context and
// a stubbed fetch, so it does not need a running llama-server.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { definition, type RuntimeContext } from "./adaptive-reasoning.ts"

process.env.ADAPTIVE_REASONING_LOG = "/tmp/opencode/adaptive-reasoning-test.log"

type Handler = (event: any) => void | Promise<void>

function harness() {
  const handlers: Record<string, Handler> = {}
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
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener("abort", () => resolve(), { once: true })
          })
        })(),
    },
  } as unknown as RuntimeContext
  return { ctx, handlers }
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
    for (const pass of [1, 2]) {
      const event = { sessionID: "s2", model: MODEL, kind: "primary", request: request() }
      await handlers["http.request"](event)
      const body = (await event.request.json()) as any
      assert.equal(body.chat_template_kwargs.enable_thinking, true, `pass ${pass}`)
      assert.equal(body.reasoning_control, true, `pass ${pass}`)
      assert.equal(body.thinking_budget_tokens, 8192, `pass ${pass}`)
    }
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

test("Gate 1 promotes a violated FAST contract to NORMAL", async () => {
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
    assert.equal(body.thinking_budget_tokens, 8192)

    const next = { sessionID: "s5", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](next)
    const nextBody = (await next.request.json()) as any
    assert.equal(nextBody.chat_template_kwargs.enable_thinking, true)
    assert.match(
      readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8"),
      /upgrade FAST -> NORMAL for s5: tool result detected/,
    )
  } finally {
    cleanup()
  }
})

test("Gate 2 promotes after tool rounds and never downgrades", async () => {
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
    assert.equal(body.thinking_budget_tokens, 32768)

    const next = { sessionID: "s6", model: MODEL, kind: "primary", request: request() }
    await handlers["http.request"](next)
    const nextBody = (await next.request.json()) as any
    assert.equal(nextBody.chat_template_kwargs.enable_thinking, true)
    assert.match(
      readFileSync(process.env.ADAPTIVE_REASONING_LOG!, "utf8"),
      /upgrade NORMAL -> DEEP for s6: 4 tool rounds/,
    )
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

test("Gate 2 counts only the current turn, not the whole history", async () => {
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
    assert.equal(body.thinking_budget_tokens, 8192, "12 old tool results must not promote a new turn to DEEP")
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

test("a new prompt resets the policy; DEEP does not outlive its turn", async () => {
  const { ctx, handlers } = harness()
  const cleanup = await definition.setup(ctx)
  try {
    await handlers.prompt({ sessionID: "s-reset", prompt: { text: "fix the bug" } })
    const tools = Array.from({ length: 4 }, (_, i) => ({ role: "tool", content: "ok", tool_call_id: `t${i}` }))
    const deep = {
      sessionID: "s-reset",
      model: MODEL,
      kind: "primary",
      request: request({ messages: [{ role: "user", content: "fix the bug" }, ...tools] }),
    }
    await handlers["http.request"](deep)
    assert.equal(((await deep.request.json()) as any).thinking_budget_tokens, 32768)

    await handlers.prompt({ sessionID: "s-reset", prompt: { text: "update the README" } })
    const next = {
      sessionID: "s-reset",
      model: MODEL,
      kind: "primary",
      request: request({ messages: [...tools, { role: "user", content: "update the README" }] }),
    }
    await handlers["http.request"](next)
    assert.equal(((await next.request.json()) as any).thinking_budget_tokens, 8192)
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
