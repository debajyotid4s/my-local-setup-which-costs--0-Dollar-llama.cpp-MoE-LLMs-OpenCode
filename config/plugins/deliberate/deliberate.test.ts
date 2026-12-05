// Unit tests with a fake llama-server (no network, no GPU).
import test from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULTS,
  chooseLayout,
  definition,
  deliberate,
  extractJson,
  groupDecisions,
  jaccard,
  normalize,
  parseAnswer,
  runPool,
  summarize,
  type FetchLike,
  type Options,
  type PathAnswer,
} from "./deliberate.ts"

const OPTS: Options = { ...DEFAULTS, pathTimeoutMs: 2000 }

function answer(over: Partial<PathAnswer>): PathAnswer {
  return {
    index: 0,
    perspective: "p",
    valid: true,
    decision: "use sqlite",
    answer: "",
    confidence: 0.8,
    assumptions: [],
    missing: [],
    needsUser: false,
    ...over,
  }
}

function completion(payload: unknown): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }), { status: 200 })
}

/** Fake server: `slots` slots; `reply(index, body)` produces each path's JSON. */
function server(slots: number, reply: (body: any, call: number) => unknown) {
  const calls: any[] = []
  let inflight = 0
  let peak = 0
  const fetchFn: FetchLike = async (url, init) => {
    if (String(url).endsWith("/slots")) {
      return new Response(JSON.stringify(Array.from({ length: slots }, (_, id) => ({ id }))), { status: 200 })
    }
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    const mine = calls.length - 1 // capture before awaiting: paths overlap
    inflight += 1
    peak = Math.max(peak, inflight)
    try {
      await new Promise((r) => setTimeout(r, 20))
      return completion(reply(body, mine))
    } finally {
      inflight -= 1
    }
  }
  return { fetchFn, calls, peak: () => peak }
}

test("extractJson finds an object inside prose and code fences, ignoring braces in strings", () => {
  assert.deepEqual(extractJson('Sure!\n```json\n{"a": 1}\n```'), { a: 1 })
  assert.deepEqual(extractJson('x {"a": "}{", "b": {"c": 2}} y'), { a: "}{", b: { c: 2 } })
  assert.deepEqual(extractJson('{bad json} then {"ok": true}'), { ok: true })
  assert.equal(extractJson("no json here"), null)
  assert.equal(extractJson("[1,2,3]"), null)
})

test("normalize and jaccard are order- and punctuation-insensitive", () => {
  assert.equal(normalize("  Use  SQLite!! "), "use sqlite")
  assert.equal(jaccard("use sqlite for storage", "Use SQLite, for storage."), 1)
  assert.ok(jaccard("use sqlite", "use postgres cluster") < 0.5)
})

test("parseAnswer rejects empty, non-JSON and decision-less answers", () => {
  assert.equal(parseAnswer(0, "p", "").valid, false)
  assert.equal(parseAnswer(0, "p", "just words").valid, false)
  assert.equal(parseAnswer(0, "p", '{"answer": "x"}').valid, false)
  const ok = parseAnswer(0, "p", '<think>hmm</think>{"decision":"A","confidence":2,"needs_user_decision":true}')
  assert.equal(ok.valid, true)
  assert.equal(ok.confidence, 1)
  assert.equal(ok.needsUser, true)
})

test("layout reserves slot 0 for the main agent and refuses a single slot by default", () => {
  const four = chooseLayout(4, 3, OPTS)
  assert.deepEqual(four.slotIds, [1, 2, 3])
  assert.equal(four.paths, 3)
  assert.equal(four.sequential, false)

  const two = chooseLayout(2, 5, OPTS)
  assert.deepEqual(two.slotIds, [1])
  assert.equal(two.paths, 2, "one worker slot: cap the paths, they run sequentially")
  assert.equal(two.sequential, true)

  const one = chooseLayout(1, 3, OPTS)
  assert.equal(one.ok, false)
  assert.match(one.reason!, /LLM_PARALLEL=4/)
  assert.equal(chooseLayout(1, 3, { ...OPTS, allowSingleSlot: true }).ok, true)
})

test("runPool never exceeds the worker count and fills every result", async () => {
  let inflight = 0
  let peak = 0
  const results = await runPool(7, [1, 2, 3], async (index, slot) => {
    inflight += 1
    peak = Math.max(peak, inflight)
    await new Promise((r) => setTimeout(r, 5))
    inflight -= 1
    return `${index}@${slot}`
  })
  assert.equal(peak, 3)
  assert.equal(results.length, 7)
  assert.ok(results.every((r) => typeof r === "string"))
})

test("summarize: consensus, split, needs_user, insufficient", () => {
  const a = (d: string, extra: Partial<PathAnswer> = {}) => answer({ decision: d, ...extra })
  assert.equal(summarize([a("use sqlite"), a("Use SQLite"), a("use postgres")], ["use sqlite", "use postgres"]).verdict, "consensus")
  assert.equal(summarize([a("use sqlite"), a("use postgres"), a("use mysql")], []).verdict, "split")
  assert.equal(
    summarize([a("use sqlite", { needsUser: true }), a("use sqlite", { needsUser: true }), a("use sqlite")], []).verdict,
    "needs_user",
  )
  assert.equal(summarize([a("x"), answer({ valid: false })], []).verdict, "insufficient")
  // two usable paths that disagree must not be called consensus
  assert.equal(summarize([a("use sqlite"), a("use postgres")], []).verdict, "split")
  // three of five is not a strong enough majority to proceed without asking
  assert.equal(summarize([a("A"), a("A"), a("A"), a("B"), a("C")], ["A", "B", "C"]).verdict, "split")
})

test("free-form decisions cluster by word overlap", () => {
  const groups = groupDecisions(
    [answer({ decision: "add a retry with backoff" }), answer({ decision: "Add retry with backoff" }), answer({ decision: "rewrite the client" })],
    [],
  )
  assert.equal(groups[0].count, 2)
  assert.equal(groups.length, 2)
})

test("end to end: pins paths to worker slots, never slot 0, and reports consensus", async () => {
  const fake = server(4, () => ({ decision: "use sqlite", answer: "single file", confidence: 0.9, assumptions: ["no concurrency"], missing_info: [], needs_user_decision: false }))
  const text = await deliberate({ question: "which store?", options: ["use sqlite", "use postgres"] }, OPTS, fake.fetchFn)
  assert.match(text, /verdict: CONSENSUS/)
  assert.match(text, /3\/3 usable paths \(3 in parallel/)
  assert.equal(fake.calls.length, 3)
  const slots = fake.calls.map((c) => c.id_slot).sort()
  assert.deepEqual(slots, [1, 2, 3])
  assert.ok(fake.calls.every((c) => c.chat_template_kwargs.enable_thinking === true))
  assert.ok(fake.calls.every((c) => c.thinking_budget_tokens === OPTS.budgetNormal))
  assert.ok(fake.calls.every((c) => c.max_tokens === OPTS.budgetNormal + 1500))
  assert.equal(new Set(fake.calls.map((c) => c.seed)).size, 3, "paths must use different seeds")
  assert.ok(fake.peak() >= 2, "paths must actually overlap")
  // independence: a path never sees another path's answer
  assert.ok(fake.calls.every((c) => !JSON.stringify(c.messages).includes("single file")))
  // the three perspectives differ
  assert.equal(new Set(fake.calls.map((c) => c.messages[1].content)).size, 3)
})

test("end to end: disagreement asks the user", async () => {
  const picks = ["use sqlite", "use postgres", "use mysql"]
  const fake = server(4, (_b, call) => ({ decision: picks[call % 3], confidence: 0.6, needs_user_decision: false }))
  const text = await deliberate({ question: "which store?" }, OPTS, fake.fetchFn)
  assert.match(text, /verdict: SPLIT/)
  assert.match(text, /NEXT: .*`question` tool/)
})

test("end to end: a single slot is refused without any model call", async () => {
  const fake = server(1, () => ({}))
  const text = await deliberate({ question: "which store?" }, OPTS, fake.fetchFn)
  assert.match(text, /deliberate unavailable/)
  assert.equal(fake.calls.length, 0)
})

test("unusable answers lower the count instead of failing the call", async () => {
  const fake = server(4, (_b, call) => (call === 0 ? { nope: true } : { decision: "A", confidence: 0.7 }))
  const text = await deliberate({ question: "q", options: ["A", "B"] }, OPTS, fake.fetchFn)
  assert.match(text, /2\/3 usable paths/)
  assert.match(text, /unusable \(no decision field\)/)
})

test("aborting stops every path and returns a cancelled notice", async () => {
  const controller = new AbortController()
  let started = 0
  const fetchFn: FetchLike = async (url, init) => {
    if (String(url).endsWith("/slots")) return new Response(JSON.stringify([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]))
    started += 1
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  }
  const pending = deliberate({ question: "q" }, OPTS, fetchFn, controller.signal)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(started, 3)
  controller.abort()
  assert.equal(await pending, "deliberate: cancelled.")
})

test("a path timeout is reported, not thrown", async () => {
  const fetchFn: FetchLike = async (url, init) => {
    if (String(url).endsWith("/slots")) return new Response(JSON.stringify([{}, {}, {}, {}]))
    return new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
  }
  const text = await deliberate({ question: "q" }, { ...OPTS, pathTimeoutMs: 50 }, fetchFn)
  assert.match(text, /verdict: INSUFFICIENT/)
})

test("the plugin registers a tool with a JSON schema and a cancellable executor", async () => {
  let added: any
  await definition.setup({
    tool: { transform: async (cb) => cb({ add: (tool) => (added = tool) }) },
  } as any)
  assert.equal(added.name, "deliberate")
  assert.deepEqual(added.input.required, ["question"])
  const result = await added.execute({}, {})
  assert.match(result.content, /`question` is required/)
})
