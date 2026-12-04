// deliberate: parallel multi-path reasoning for hard or user-owned decisions.
//
// The agent calls this tool with a SELF-CONTAINED question plus only the evidence that
// matters. The tool asks the local model for N independent answers at the same time
// (one per llama.cpp slot), each from a different angle, and then compares them
// mechanically:
//
//   consensus   most paths reach the same decision          -> proceed, state the assumption
//   split       paths reach different decisions             -> ask the user
//   needs_user  paths say the choice is the user's, or lack
//               information only the user has                -> ask the user
//   insufficient too few usable answers                     -> reason alone or ask; never guess
//
// Disagreement between independent samples is the best uncertainty signal a local model
// can give without logprobs, so it is what drives "ask instead of guess".
//
// Why a short, self-contained prompt instead of the whole conversation: N copies of a
// 100K-token prefix would need N prefills (minutes each on this GPU). A 3K-token brief
// prefills in seconds, so the paths really do run in parallel.
//
// Slot policy: slot 0 is the main agent's. Work is pinned (id_slot) to slots 1..n-1 so the
// main conversation's KV state is never evicted. With one slot the tool refuses unless
// DELIBERATE_ALLOW_SINGLE_SLOT=1, because running here would overwrite the main KV state and
// force a full re-prefill of the conversation.
//
// No OpenCode imports and no dependencies: tests load this file directly with tsx.

export interface Options {
  /** OpenAI-compatible base, e.g. http://127.0.0.1:8080/v1 */
  baseURL: string
  model: string
  maxPaths: number
  /** thinking_budget_tokens per path for depth "normal" and "deep" */
  budgetNormal: number
  budgetDeep: number
  pathTimeoutMs: number
  allowSingleSlot: boolean
  /** Maximum characters of `context` forwarded to each path. */
  contextChars: number
}

export const DEFAULTS: Options = {
  baseURL: "http://127.0.0.1:8080/v1",
  model: "ornith-1.5-35b-a3b-iq4-xs",
  maxPaths: 5,
  budgetNormal: 4096,
  budgetDeep: 10240,
  pathTimeoutMs: 300_000,
  allowSingleSlot: false,
  contextChars: 24_000,
}

export interface Input {
  question: string
  context?: string
  options?: string[]
  paths?: number
  depth?: "normal" | "deep"
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface Layout {
  ok: boolean
  reason?: string
  paths: number
  slotIds: number[]
  sequential: boolean
}

export interface PathAnswer {
  index: number
  perspective: string
  valid: boolean
  error?: string
  decision: string
  answer: string
  confidence: number
  assumptions: string[]
  missing: string[]
  needsUser: boolean
}

export type Verdict = "consensus" | "split" | "needs_user" | "insufficient"

export interface Summary {
  verdict: Verdict
  valid: number
  total: number
  groups: Array<{ label: string; count: number }>
  agreement: number
  userFlags: number
  missing: string[]
  assumptions: string[]
}

// ───────────────────────── perspectives ─────────────────────────

export const PERSPECTIVES: Array<{ name: string; instruction: string }> = [
  {
    name: "correctness",
    instruction:
      "Find the answer that is most certainly correct for the stated requirements. List every assumption you cannot verify from the context.",
  },
  {
    name: "adversarial",
    instruction:
      "Try to break the obvious answer. Hunt for failure modes, hidden requirements and facts that are missing from the context before committing to a decision.",
  },
  {
    name: "simplicity",
    instruction:
      "Prefer the smallest decision that fully satisfies the requirement. Reject anything that adds scope, dependencies or moving parts without being required.",
  },
  {
    name: "risk",
    instruction:
      "Judge by the cost of being wrong. Separate what is easy to undo from what is not, and decide accordingly.",
  },
  {
    name: "requirements",
    instruction:
      "Audit the requirements. Which facts or preferences are missing that only the user can supply? Decide only if the context truly settles it.",
  },
]

// ───────────────────────── small hand-written helpers ─────────────────────────

export function clamp(value: number, low: number, high: number): number {
  if (!(value >= low)) return low
  if (value > high) return high
  return value
}

export function normalize(text: string): string {
  let out = ""
  let space = false
  const lower = String(text ?? "").toLowerCase()
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]
    const isWord = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch > "\u007f"
    if (isWord) {
      if (space && out) out += " "
      out += ch
      space = false
    } else {
      space = true
    }
  }
  return out
}

export function wordSet(text: string): Set<string> {
  const words = new Set<string>()
  for (const word of normalize(text).split(" ")) {
    if (word.length > 1) words.add(word)
  }
  return words
}

export function jaccard(a: string, b: string): number {
  const x = wordSet(a)
  const y = wordSet(b)
  if (x.size === 0 && y.size === 0) return 1
  let shared = 0
  for (const word of x) if (y.has(word)) shared += 1
  const union = x.size + y.size - shared
  return union === 0 ? 0 : shared / union
}

/** Remove a leading reasoning block if the server did not split it into reasoning_content. */
export function stripThink(text: string): string {
  const close = text.lastIndexOf("</think>")
  return close >= 0 ? text.slice(close + "</think>".length).trim() : text.trim()
}

/**
 * First balanced {...} object in the text, parsed. Braces inside strings are ignored.
 * Models wrap JSON in prose or code fences; this scans instead of assuming a format.
 */
export function extractJson(text: string): Record<string, unknown> | null {
  const source = String(text ?? "")
  let start = source.indexOf("{")
  while (start >= 0) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === "\\") escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === "{") depth += 1
      else if (ch === "}") {
        depth -= 1
        if (depth === 0) {
          try {
            const value: unknown = JSON.parse(source.slice(start, i + 1))
            if (typeof value === "object" && value !== null && !Array.isArray(value)) {
              return value as Record<string, unknown>
            }
          } catch {
            // not valid JSON; try the next opening brace
          }
          break
        }
      }
    }
    start = source.indexOf("{", start + 1)
  }
  return null
}

function stringList(value: unknown, limit: number): string[] {
  const out: string[] = []
  if (!Array.isArray(value)) return out
  for (const item of value) {
    if (typeof item !== "string") continue
    const text = item.trim()
    if (text) out.push(text.slice(0, 240))
    if (out.length >= limit) break
  }
  return out
}

/** Abort when the parent aborts or the timeout fires, whichever is first. */
export function linked(parent: AbortSignal | undefined, ms: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${ms} ms`)), ms)
  const onAbort = () => controller.abort(parent?.reason ?? new Error("aborted"))
  if (parent) {
    if (parent.aborted) onAbort()
    else parent.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      parent?.removeEventListener("abort", onAbort)
    },
  }
}

// ───────────────────────── layout ─────────────────────────

export function chooseLayout(slotCount: number, requested: number, options: Options): Layout {
  const paths = Math.floor(clamp(requested, 2, options.maxPaths))
  if (slotCount >= 2) {
    const slotIds: number[] = []
    for (let id = 1; id < slotCount; id += 1) slotIds.push(id)
    // One worker slot means the paths run one after another.
    const sequential = slotIds.length === 1
    return { ok: true, paths: sequential ? Math.min(paths, 2) : paths, slotIds, sequential }
  }
  if (!options.allowSingleSlot) {
    return {
      ok: false,
      paths: 0,
      slotIds: [],
      sequential: true,
      reason:
        "The server has a single slot, so deliberating would overwrite the main conversation's cache and force a " +
        "full re-prefill. Start the server with LLM_PARALLEL=4 (see README, Parallel mode) or set " +
        "DELIBERATE_ALLOW_SINGLE_SLOT=1 for short sessions. Reason through the decision yourself, or ask the user.",
    }
  }
  return { ok: true, paths: Math.min(paths, 2), slotIds: [0], sequential: true }
}

export async function probeSlots(fetchFn: FetchLike, baseURL: string, signal?: AbortSignal): Promise<number> {
  const origin = baseURL.replace(/\/v1\/?$/, "").replace(/\/$/, "")
  try {
    const response = await fetchFn(`${origin}/slots`, { signal })
    const value: unknown = await response.json()
    return Array.isArray(value) ? value.length : 1
  } catch {
    return 1
  }
}

// ───────────────────────── prompts ─────────────────────────

const SOLVER_SYSTEM =
  "You are one of several independent analysts. Work ONLY from the QUESTION and CONTEXT given. " +
  "Do not invent facts, file contents, APIs or user preferences. If something needed is missing, say exactly what. " +
  "Answer with one JSON object and nothing else:\n" +
  '{"decision": "<one short sentence, or EXACTLY one of the option labels>", ' +
  '"answer": "<your recommendation and the key reasons, at most 120 words>", ' +
  '"confidence": <number from 0 to 1>, ' +
  '"assumptions": ["<each unverified thing you relied on>"], ' +
  '"missing_info": ["<each fact you needed but did not have>"], ' +
  '"needs_user_decision": <true if the right choice depends on user preference or requirements not in the context, else false>}'

export function buildSolverMessages(
  input: Input,
  perspective: { name: string; instruction: string },
  contextChars: number,
): Array<{ role: string; content: string }> {
  let user = `QUESTION:\n${input.question.trim()}\n`
  const context = (input.context ?? "").trim()
  if (context) {
    const clipped = context.length > contextChars ? `${context.slice(0, contextChars)}\n[context truncated]` : context
    user += `\nCONTEXT:\n${clipped}\n`
  }
  const options = (input.options ?? []).map((o) => o.trim()).filter((o) => o.length > 0)
  if (options.length > 0) {
    user += "\nOPTIONS (set \"decision\" to exactly one of these labels):\n"
    for (let i = 0; i < options.length; i += 1) user += `- ${options[i]}\n`
  }
  user += `\nYOUR ANGLE (${perspective.name}): ${perspective.instruction}`
  return [
    { role: "system", content: SOLVER_SYSTEM },
    { role: "user", content: user },
  ]
}

// ───────────────────────── model call ─────────────────────────

export function parseAnswer(index: number, perspective: string, content: string): PathAnswer {
  const fail = (error: string): PathAnswer => ({
    index,
    perspective,
    valid: false,
    error,
    decision: "",
    answer: "",
    confidence: 0,
    assumptions: [],
    missing: [],
    needsUser: false,
  })
  const text = stripThink(content)
  if (!text) return fail("empty answer (thinking budget may have been exhausted)")
  const json = extractJson(text)
  if (!json) return fail("answer was not JSON")
  const decision = typeof json.decision === "string" ? json.decision.trim() : ""
  if (!decision) return fail("no decision field")
  const confidenceRaw = typeof json.confidence === "number" ? json.confidence : Number(json.confidence)
  return {
    index,
    perspective,
    valid: true,
    decision: decision.slice(0, 240),
    answer: typeof json.answer === "string" ? json.answer.trim().slice(0, 900) : "",
    confidence: Number.isFinite(confidenceRaw) ? clamp(confidenceRaw, 0, 1) : 0.5,
    assumptions: stringList(json.assumptions, 6),
    missing: stringList(json.missing_info, 6),
    needsUser: json.needs_user_decision === true,
  }
}

async function runPath(
  fetchFn: FetchLike,
  options: Options,
  input: Input,
  index: number,
  slotId: number,
  budget: number,
  parent: AbortSignal | undefined,
): Promise<PathAnswer> {
  const perspective = PERSPECTIVES[index % PERSPECTIVES.length]
  const guard = linked(parent, options.pathTimeoutMs)
  try {
    const response = await fetchFn(`${options.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: guard.signal,
      body: JSON.stringify({
        model: options.model,
        messages: buildSolverMessages(input, perspective, options.contextChars),
        stream: false,
        temperature: 0.8,
        top_p: 0.95,
        top_k: 20,
        seed: 1009 + index * 7919,
        max_tokens: budget + 1500,
        chat_template_kwargs: { enable_thinking: true },
        thinking_budget_tokens: budget,
        id_slot: slotId,
        cache_prompt: true,
      }),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 160)
      const failed = parseAnswer(index, perspective.name, "")
      return { ...failed, error: `HTTP ${response.status} ${detail}`.trim() }
    }
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = data?.choices?.[0]?.message?.content
    return parseAnswer(index, perspective.name, typeof content === "string" ? content : "")
  } catch (error) {
    const reason = parent?.aborted ? "cancelled" : String((error as Error)?.message ?? error)
    return { ...parseAnswer(index, perspective.name, ""), error: reason }
  } finally {
    guard.dispose()
  }
}

/** Worker k owns slot slotIds[k] and pulls jobs from a shared counter. */
export async function runPool<T>(
  count: number,
  slotIds: number[],
  job: (index: number, slotId: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(count)
  let next = 0
  const workers: Array<Promise<void>> = []
  const width = slotIds.length < count ? slotIds.length : count
  for (let w = 0; w < width; w += 1) {
    const slotId = slotIds[w]
    workers.push(
      (async () => {
        for (;;) {
          const index = next
          next += 1
          if (index >= count) return
          results[index] = await job(index, slotId)
        }
      })(),
    )
  }
  await Promise.all(workers)
  return results
}

// ───────────────────────── aggregation ─────────────────────────

/** Group decisions: exact labels when options were given, else greedy word-overlap clusters. */
export function groupDecisions(
  answers: PathAnswer[],
  optionLabels: string[],
): Array<{ label: string; count: number }> {
  const groups: Array<{ label: string; key: string; count: number }> = []
  const labelKeys: string[] = []
  for (const label of optionLabels) labelKeys.push(normalize(label))
  for (const answer of answers) {
    if (!answer.valid) continue
    let key = normalize(answer.decision)
    let label = answer.decision
    // Map a decision onto an offered option whenever it names exactly one of them.
    if (labelKeys.length > 0) {
      let hit = -1
      let hits = 0
      for (let i = 0; i < labelKeys.length; i += 1) {
        if (labelKeys[i] && (key === labelKeys[i] || key.includes(labelKeys[i]))) {
          hit = i
          hits += 1
        }
      }
      if (hits === 1) {
        key = labelKeys[hit]
        label = optionLabels[hit]
      }
    }
    let placed = false
    for (const group of groups) {
      const same = group.key === key || (labelKeys.length === 0 && jaccard(group.label, label) >= 0.5)
      if (same) {
        group.count += 1
        placed = true
        break
      }
    }
    if (!placed) groups.push({ label, key, count: 1 })
  }
  groups.sort((a, b) => b.count - a.count)
  return groups.map((g) => ({ label: g.label, count: g.count }))
}

function dedupe(lists: string[][], limit: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const item of list) {
      const key = normalize(item)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(item)
      if (out.length >= limit) return out
    }
  }
  return out
}

export function summarize(answers: PathAnswer[], optionLabels: string[]): Summary {
  const valid = answers.filter((a) => a.valid)
  const groups = groupDecisions(answers, optionLabels)
  const top = groups.length > 0 ? groups[0].count : 0
  const agreement = valid.length > 0 ? top / valid.length : 0
  let userFlags = 0
  for (const a of valid) if (a.needsUser) userFlags += 1

  let verdict: Verdict
  if (valid.length < 2) verdict = "insufficient"
  else if (userFlags * 2 >= valid.length) verdict = "needs_user"
  else if (agreement > 0.5 && top >= 2 && (valid.length < 3 || agreement >= 0.66)) verdict = "consensus"
  else verdict = "split"

  return {
    verdict,
    valid: valid.length,
    total: answers.length,
    groups,
    agreement,
    userFlags,
    missing: dedupe(valid.map((a) => a.missing), 6),
    assumptions: dedupe(valid.map((a) => a.assumptions), 6),
  }
}

// ───────────────────────── output ─────────────────────────

const ACTIONS: Record<Verdict, string> = {
  consensus:
    "Proceed with the majority decision. State the decision and its main assumption in one line, and verify the assumptions with tools where you can.",
  split:
    "The independent paths DISAGREE. Do not pick a side yourself: call the `question` tool with the distinct decisions as options (your recommendation first) and wait for the answer.",
  needs_user:
    "The right choice depends on information or preference that only the user has. Call the `question` tool with the missing information listed above; do not assume it.",
  insufficient:
    "Too few usable answers to compare. Reason it through yourself with evidence from tools, or ask the user. Do not guess.",
}

export function formatResult(
  answers: PathAnswer[],
  summary: Summary,
  meta: { seconds: number; parallel: number; sequential: boolean },
): string {
  const lines: string[] = []
  const mode = meta.sequential ? "sequential" : `${meta.parallel} in parallel`
  lines.push(`DELIBERATION: ${summary.valid}/${summary.total} usable paths (${mode}, ${meta.seconds.toFixed(0)}s)`)
  lines.push(`verdict: ${summary.verdict.toUpperCase()}`)
  if (summary.groups.length > 0) {
    const parts: string[] = []
    for (const g of summary.groups) parts.push(`${g.count}x "${g.label.slice(0, 90)}"`)
    lines.push(`decisions: ${parts.join(" | ")}`)
  }
  if (summary.valid > 0) lines.push(`user-decision flag: ${summary.userFlags}/${summary.valid}`)
  lines.push("")
  for (const a of answers) {
    if (!a.valid) {
      lines.push(`path ${a.index + 1} [${a.perspective}]: unusable (${a.error ?? "unknown"})`)
      continue
    }
    lines.push(
      `path ${a.index + 1} [${a.perspective}] conf ${a.confidence.toFixed(2)}: ${a.decision}` +
        (a.answer ? `\n  ${a.answer.replace(/\s+/g, " ").slice(0, 420)}` : ""),
    )
  }
  if (summary.missing.length > 0) {
    lines.push("", "missing information:")
    for (const item of summary.missing) lines.push(`- ${item}`)
  }
  if (summary.assumptions.length > 0) {
    lines.push("", "assumptions to verify:")
    for (const item of summary.assumptions) lines.push(`- ${item}`)
  }
  lines.push("", `NEXT: ${ACTIONS[summary.verdict]}`)
  return lines.join("\n")
}

// ───────────────────────── orchestration ─────────────────────────

export async function deliberate(
  input: Input,
  options: Options,
  fetchFn: FetchLike,
  signal?: AbortSignal,
  progress?: (status: string) => void | Promise<void>,
): Promise<string> {
  const question = (input?.question ?? "").trim()
  if (!question) return "deliberate: `question` is required and must be a self-contained decision or problem."

  const slotCount = await probeSlots(fetchFn, options.baseURL, signal)
  const requested = typeof input.paths === "number" ? input.paths : 3
  const layout = chooseLayout(slotCount, requested, options)
  if (!layout.ok) return `deliberate unavailable: ${layout.reason}`

  const budget = input.depth === "deep" ? options.budgetDeep : options.budgetNormal
  const optionLabels = (input.options ?? []).map((o) => String(o).trim()).filter((o) => o.length > 0)
  const started = Date.now()
  await progress?.(`${layout.paths} paths on ${layout.slotIds.length} slot(s)`)

  const answers = await runPool(layout.paths, layout.slotIds, (index, slotId) =>
    runPath(fetchFn, options, input, index, slotId, budget, signal),
  )

  if (signal?.aborted) return "deliberate: cancelled."

  const summary = summarize(answers, optionLabels)
  return formatResult(answers, summary, {
    seconds: (Date.now() - started) / 1000,
    parallel: layout.slotIds.length < layout.paths ? layout.slotIds.length : layout.paths,
    sequential: layout.sequential,
  })
}

// ───────────────────────── plugin wiring ─────────────────────────

export interface ToolContextLike {
  signal?: AbortSignal
  progress?: (value: unknown) => Promise<void> | void
}

export interface RuntimeContext {
  options?: Record<string, unknown>
  tool: {
    transform(callback: (editor: { add(tool: unknown): void }) => void): Promise<unknown>
  }
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function optionsFromEnv(extra: Record<string, unknown> = {}): Options {
  const base = (process.env.DELIBERATE_BASE_URL || (extra.baseURL as string) || DEFAULTS.baseURL).trim()
  return {
    baseURL: base,
    model: process.env.DELIBERATE_MODEL || (extra.model as string) || DEFAULTS.model,
    maxPaths: envNumber("DELIBERATE_MAX_PATHS", DEFAULTS.maxPaths),
    budgetNormal: envNumber("DELIBERATE_BUDGET_NORMAL", DEFAULTS.budgetNormal),
    budgetDeep: envNumber("DELIBERATE_BUDGET_DEEP", DEFAULTS.budgetDeep),
    pathTimeoutMs: envNumber("DELIBERATE_TIMEOUT_MS", DEFAULTS.pathTimeoutMs),
    allowSingleSlot: process.env.DELIBERATE_ALLOW_SINGLE_SLOT === "1",
    contextChars: envNumber("DELIBERATE_CONTEXT_CHARS", DEFAULTS.contextChars),
  }
}

export const TOOL_DESCRIPTION =
  "Run several INDEPENDENT reasoning paths in parallel on one decision and compare them. " +
  "Use it BEFORE acting when a choice is non-trivial, irreversible, or you are not sure the answer is yours to pick " +
  "(library/architecture/API-shape/data-format choices, ambiguous requirements, a claim you cannot verify). " +
  "Write `question` so it stands alone and put only the needed evidence in `context` (file excerpts, error text, " +
  "constraints), because the paths do not see the conversation. Pass `options` when you already have candidates. " +
  "The result is a verdict: consensus (proceed), split or needs_user (ask the user with the `question` tool), " +
  "or insufficient (reason alone or ask). Takes about a minute; do not use it for routine edits."

export const TOOL_SCHEMA = {
  type: "object",
  properties: {
    question: { type: "string", description: "The decision or problem, fully self-contained." },
    context: { type: "string", description: "Only the evidence needed: excerpts, errors, constraints. Under ~6000 characters." },
    options: { type: "array", items: { type: "string" }, description: "Optional candidate decisions to choose between." },
    paths: { type: "integer", minimum: 2, maximum: 5, description: "Independent paths (default 3)." },
    depth: { type: "string", enum: ["normal", "deep"], description: "Thinking budget per path (default normal)." },
  },
  required: ["question"],
  additionalProperties: false,
}

export const definition = {
  id: "deliberate",

  async setup(ctx: RuntimeContext): Promise<() => void> {
    const options = optionsFromEnv(ctx.options ?? {})
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "deliberate",
        description: TOOL_DESCRIPTION,
        input: TOOL_SCHEMA,
        async execute(raw: unknown, context: ToolContextLike) {
          const input = (raw ?? {}) as Input
          try {
            const content = await deliberate(
              input,
              options,
              (url, init) => fetch(url, init),
              context?.signal,
              (status) => context?.progress?.({ status }),
            )
            return { content }
          } catch (error) {
            return { content: `deliberate failed: ${String((error as Error)?.message ?? error)}` }
          }
        },
      })
    })
    console.log(`[deliberate] registered (base=${options.baseURL}, maxPaths=${options.maxPaths})`)
    return () => {}
  },
}
