// Adaptive reasoning controller for the local llama.cpp provider.
//
// Policy: OPENCODE_SESSION_PROMPT -> reasoning-policy.classifyTask()
// Transport: context/http.request hooks rewrite the native request body:
//   chat_template_kwargs.enable_thinking = policy.thinking
//   reasoning_control = policy.reasoningControl
// Stream: http.response taps the SSE copy and feeds reasoning deltas to the
// loop guard. A trigger posts /v1/chat/completions/control {action:
// "reasoning_end"}, which llama.cpp applies to the in-flight completion.
//
// Tool loops are separate: session.tool.called events feed ToolLoopGuard and
// are logged. They never touch the token stream.
//
// No @opencode/plugin import here so the controller can be exercised without
// the server. index.ts wraps it with Plugin.define.
//
// Environment:
//   ADAPTIVE_REASONING_PROVIDER       provider to manage (default: v100; "*" = all)
//   ADAPTIVE_REASONING_DEFAULT_MODE   FAST | NORMAL | DEEP (default: NORMAL)
//   ADAPTIVE_REASONING_TOOL_REPEAT    identical consecutive calls to report (default: 3)
//   ADAPTIVE_REASONING_TOOL_ROUNDS    NORMAL -> DEEP tool rounds (default: 4)
//   ADAPTIVE_REASONING_DISABLE=1      load the plugin but register nothing
//   ADAPTIVE_REASONING_MAX_REQUEST_BYTES  reject primary requests above this size
//                                     (default: 4194304, 4 MiB)
//   ADAPTIVE_REASONING_LOG            decision log path (default:
//                                     ~/.local/share/opencode/adaptive-reasoning.log)
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import {
  ReasoningLoopGuard,
  ToolLoopGuard,
  type LoopTrigger,
  type ToolTrigger,
} from "./reasoning-loop-guard.ts"
import {
  classifyTask,
  countToolRounds,
  hasToolResult,
  higherPolicy,
  policyForMode,
  type ReasoningMode,
  type ReasoningPolicy,
} from "./reasoning-policy.ts"

export interface EventLike {
  type: string
  data?: Record<string, unknown>
  location?: { directory?: string }
}

export interface Registration {
  dispose(): Promise<void> | void
}

export interface PromptEvent {
  readonly sessionID: string
  prompt: { text: string }
}

export interface ContextEvent {
  readonly sessionID: string
  readonly model: { providerID: string; id: string }
  readonly system: unknown[]
  readonly messages: unknown[]
  options: Record<string, unknown>
}

export interface HttpRequestEvent {
  readonly sessionID: string
  readonly model: { providerID: string; id: string }
  readonly kind: "primary" | "compaction" | "title" | "generate"
  request: Request
}

export interface HttpResponseEvent {
  readonly sessionID: string
  readonly model: { providerID: string; id: string }
  readonly kind: "primary" | "compaction" | "title" | "generate"
  readonly request: Request
  response: Response
}

export interface RuntimeContext {
  location?: { directory?: string }
  session: {
    hook(name: "prompt", callback: (event: PromptEvent) => void | Promise<void>): Promise<Registration>
    hook(
      name: "context",
      callback: (event: ContextEvent) => void | Promise<void>,
      options?: { providerID?: string },
    ): Promise<Registration>
    hook(
      name: "http.request",
      callback: (event: HttpRequestEvent) => void | Promise<void>,
      options?: { providerID?: string },
    ): Promise<Registration>
    hook(
      name: "http.response",
      callback: (event: HttpResponseEvent) => void | Promise<void>,
      options?: { providerID?: string },
    ): Promise<Registration>
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>
  }
  event: {
    subscribe(options: { signal: AbortSignal; types?: string[] }): AsyncIterable<EventLike>
  }
}

interface RequestState {
  sessionID: string
  modelID: string
  mode: ReasoningMode
  guard: ReasoningLoopGuard
  control: string
  auth: Record<string, string>
  completionID?: string
  pending?: LoopTrigger
  ended: boolean
  reasoning: boolean
}

const log = (message: string): void => {
  console.log(`[adaptive-reasoning] ${message}`)
  const file =
    process.env.ADAPTIVE_REASONING_LOG ||
    `${process.env.HOME ?? process.cwd()}/.local/share/opencode/adaptive-reasoning.log`
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    appendFileSync(file, line)
  } catch {
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, line)
    } catch {
      // Logging must never break a model request.
    }
  }
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function parseMode(value: string | undefined): ReasoningMode {
  const mode = (value ?? "").toUpperCase()
  return mode === "FAST" || mode === "DEEP" || mode === "NORMAL" ? mode : "NORMAL"
}

function authHeaders(headers: Headers): Record<string, string> {
  const auth: Record<string, string> = {}
  const bearer = headers.get("authorization")
  if (bearer) auth.authorization = bearer
  const key = headers.get("x-api-key")
  if (key) auth["x-api-key"] = key
  return auth
}

function controlURL(requestURL: string): string {
  const url = new URL(requestURL)
  url.pathname = /\/chat\/completions\/?$/.test(url.pathname)
    ? url.pathname.replace(/\/chat\/completions\/?$/, "/chat/completions/control")
    : `${url.pathname.replace(/\/$/, "")}/control`
  return url.toString()
}

export const definition = {
  id: "adaptive-reasoning",

  async setup(ctx: RuntimeContext): Promise<() => void> {
    const providerID = process.env.ADAPTIVE_REASONING_PROVIDER || "v100"
    const defaultMode = parseMode(process.env.ADAPTIVE_REASONING_DEFAULT_MODE)
    const toolRepeat = positiveInt(process.env.ADAPTIVE_REASONING_TOOL_REPEAT, 3)
    const toolRounds = positiveInt(process.env.ADAPTIVE_REASONING_TOOL_ROUNDS, 4)
    const maxRequestBytes = positiveInt(process.env.ADAPTIVE_REASONING_MAX_REQUEST_BYTES, 4 * 1024 * 1024)
    const manages = (id: string) => providerID === "*" || id === providerID
    const scope = providerID === "*" ? undefined : { providerID }

    if (process.env.ADAPTIVE_REASONING_DISABLE === "1") {
      log("disabled by ADAPTIVE_REASONING_DISABLE=1")
      return () => {}
    }

    const policies = new Map<string, ReasoningPolicy>()
    const requests = new Map<string, RequestState>()
    const toolNames = new Map<string, string>()
    const toolInputs = new Map<string, unknown>()
    const toolGuards = new Map<string, ToolLoopGuard>()
    const failureGuards = new Map<string, ToolLoopGuard>()
    const failedTurns = new Set<string>()
    const controller = new AbortController()

    await ctx.session.hook("prompt", (event) => {
      if (!event?.sessionID) return
      const incoming = classifyTask(event.prompt?.text ?? "", {
        previousTurnFailed: failedTurns.has(event.sessionID),
      })
      const previous = policies.get(event.sessionID)
      const policy = previous ? higherPolicy(previous, incoming) : incoming
      failedTurns.delete(event.sessionID)
      policies.set(event.sessionID, policy)
      const setting = policy.reasoningEffortNone ? "effort=none" : `budget=${policy.budgetTokens}`
      log(`policy ${policy.mode} for ${event.sessionID}: ${policy.reason} (${setting})`)
    })

    await ctx.session.hook(
      "context",
      (event) => {
        if (!manages(event.model.providerID)) return
        if (!policies.has(event.sessionID)) {
          policies.set(event.sessionID, policyForMode(defaultMode))
        }
      },
      scope,
    )

    await ctx.session.hook(
      "http.request",
      async (event) => {
        if (event.kind !== "primary" || !manages(event.model.providerID)) return
        if (!new URL(event.request.url).pathname.endsWith("/chat/completions")) return

        let raw: string
        try {
          raw = await event.request.clone().text()
        } catch {
          log(`could not read request body for ${event.sessionID}`)
          return
        }

        // OpenCode's token estimate can miss @-file attachments, which arrive as
        // raw text (a 9 MB JSONL file becomes ~2.5M tokens). Reject before the
        // request reaches llama.cpp instead of letting it exceed the context.
        if (raw.length > maxRequestBytes) {
          const mib = (raw.length / 1048576).toFixed(1)
          const limit = (maxRequestBytes / 1048576).toFixed(1)
          log(`rejected oversized request for ${event.sessionID}: ${raw.length} bytes (limit ${maxRequestBytes})`)
          throw new Error(
            `Request is ${mib} MiB, above the ${limit} MiB guard for this 256K model. ` +
              `Do not @-attach datasets, notebooks, or large logs; sample them with head/jq/python ` +
              `and resend only the needed slice.`,
          )
        }

        let body: Record<string, unknown>
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          log(`could not parse request body for ${event.sessionID}`)
          return
        }

        let policy = policies.get(event.sessionID) ?? policyForMode(defaultMode)
        const messages = Array.isArray(body.messages) ? body.messages : []

        // Gate 1: a correctly classified FAST turn never produces a tool
        // result. If one appears, the classification was wrong by definition.
        if (policy.mode === "FAST" && hasToolResult(messages)) {
          policy = policyForMode("NORMAL")
          policies.set(event.sessionID, policy)
          log(`upgrade FAST -> NORMAL for ${event.sessionID}: tool result detected`)
        }

        // Gate 2: routine work resolves in 2-3 rounds. Still looping at T
        // means the task is deeper than NORMAL assumed.
        if (policy.mode === "NORMAL") {
          const rounds = countToolRounds(messages)
          if (rounds >= toolRounds) {
            policy = policyForMode("DEEP")
            policies.set(event.sessionID, policy)
            log(`upgrade NORMAL -> DEEP for ${event.sessionID}: ${rounds} tool rounds`)
          }
        }

        if (policy.reasoningEffortNone) {
          // OpenAI-compatible reasoning_effort: none disables thinking in
          // llama.cpp and overrides the template's default enable_thinking.
          body.reasoning_effort = "none"
          // On this build the template still thinks unless enable_thinking is
          // explicitly false, even with reasoning_effort: none.
          const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
          body.chat_template_kwargs = { ...template, enable_thinking: false }
          delete body.reasoning_control
          delete body.thinking_budget_tokens
        } else {
          const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
          body.chat_template_kwargs = { ...template, enable_thinking: true }
          delete body.reasoning_effort
          body.reasoning_control = true
          // Per-request safety budget. CLI --reasoning-budget is not set.
          body.thinking_budget_tokens = policy.budgetTokens ?? 8192
        }

        const headers = new Headers(event.request.headers)
        headers.delete("content-length")
        headers.delete("transfer-encoding")
        const url = event.request.url
        event.request = new Request(url, {
          method: event.request.method,
          headers,
          body: JSON.stringify(body),
          signal: event.request.signal,
        })

        requests.set(event.sessionID, {
          sessionID: event.sessionID,
          modelID: event.model.id,
          mode: policy.mode,
          guard: new ReasoningLoopGuard(policy.guard),
          control: controlURL(url),
          auth: authHeaders(headers),
          ended: false,
          reasoning: false,
        })
      },
      scope,
    )

    await ctx.session.hook(
      "http.response",
      (event) => {
        if (event.kind !== "primary" || !manages(event.model.providerID)) return
        const state = requests.get(event.sessionID)
        if (!state) return

        const type = event.response.headers.get("content-type") ?? ""
        if (!event.response.body || !type.includes("text/event-stream")) {
          requests.delete(event.sessionID)
          return
        }

        tap(event.response, state, endReasoning)
      },
      scope,
    )

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
          types: [
            "session.deleted",
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.step.failed",
            "session.tool.input.started",
            "session.tool.called",
            "session.tool.success",
            "session.tool.failed",
          ],
        })) {
          const eventDir = event.location?.directory
          const pluginDir = ctx.location?.directory
          if (eventDir && pluginDir && eventDir !== pluginDir) continue
          const data = event.data ?? {}
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
          if (!sessionID) continue

          switch (event.type) {
            case "session.deleted":
              policies.delete(sessionID)
              requests.delete(sessionID)
              toolGuards.delete(sessionID)
              failureGuards.delete(sessionID)
              failedTurns.delete(sessionID)
              break
            case "session.execution.failed":
            case "session.step.failed":
              failedTurns.add(sessionID)
              break
            case "session.execution.succeeded":
              failedTurns.delete(sessionID)
              break
            case "session.execution.started":
              guardFor(toolGuards, sessionID, toolRepeat).reset()
              guardFor(failureGuards, sessionID, 2).reset()
              break
            case "session.tool.input.started":
              if (typeof data.id === "string" && typeof data.name === "string") {
                toolNames.set(data.id, data.name)
              }
              break
            case "session.tool.called": {
              const name = (typeof data.id === "string" && toolNames.get(data.id)) || "unknown"
              const trigger = guardFor(toolGuards, sessionID, toolRepeat).record(name, data.input)
              if (trigger) logTool(trigger, sessionID)
              if (typeof data.id === "string") toolInputs.set(data.id, data.input)
              break
            }
            case "session.tool.success":
              if (typeof data.id === "string") {
                toolNames.delete(data.id)
                toolInputs.delete(data.id)
              }
              break
            case "session.tool.failed": {
              const id = typeof data.id === "string" ? data.id : ""
              const name = toolNames.get(id) || "unknown"
              const trigger = guardFor(failureGuards, sessionID, 2).record(name, toolInputs.get(id))
              if (trigger) {
                log(`repeated failure ${name} x${trigger.count} in ${sessionID}; stopping retries`)
                void ctx.session.synthetic({
                  sessionID,
                  text: `The ${name} tool failed twice with the same input. Do not repeat it; change approach and report the blocker.`,
                })
              }
              toolNames.delete(id)
              toolInputs.delete(id)
              break
            }
            default:
              break
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) log(`event stream ended: ${String(error)}`)
      }
    })()

    log(`active (provider=${providerID}, default=${defaultMode}) at ${ctx.location?.directory ?? "?"}`)

    return () => controller.abort()
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function guardFor(
  guards: Map<string, ToolLoopGuard>,
  sessionID: string,
  repeat: number,
): ToolLoopGuard {
  let guard = guards.get(sessionID)
  if (!guard) {
    guard = new ToolLoopGuard(repeat)
    guards.set(sessionID, guard)
  }
  return guard
}

function logTool(trigger: ToolTrigger, sessionID: string): void {
  log(`repeated tool call ${trigger.tool} x${trigger.count} in ${sessionID}: ${trigger.detail}`)
}

/** Read a copy of the SSE stream; the original response reaches OpenCode untouched. */
function tap(
  response: Response,
  state: RequestState,
  onTrigger: (state: RequestState, trigger: LoopTrigger) => void,
): void {
  const copy = response.clone()
  const body = copy.body
  if (!body) return

  void (async () => {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "")
          buffer = buffer.slice(newline + 1)
          if (line) ingest(line, state, onTrigger)
          newline = buffer.indexOf("\n")
        }
      }
    } catch {
      // The session was interrupted or the server closed the stream.
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // already released
      }
    }
  })()
}

function ingest(
  line: string,
  state: RequestState,
  onTrigger: (state: RequestState, trigger: LoopTrigger) => void,
): void {
  if (!line.startsWith("data:")) return
  const payload = line.slice(5).trim()
  if (!payload || payload === "[DONE]") return

  let chunk: unknown
  try {
    chunk = JSON.parse(payload)
  } catch {
    return
  }
  if (!isRecord(chunk)) return

  if (!state.completionID && typeof chunk.id === "string") {
    state.completionID = chunk.id
    if (state.pending) {
      const pending = state.pending
      state.pending = undefined
      onTrigger(state, pending)
    }
  }

  const choices = Array.isArray(chunk.choices) ? chunk.choices : []
  const first = choices[0]
  if (!isRecord(first) || !isRecord(first.delta)) return
  const delta = first.delta
  const text = delta.reasoning_content ?? delta.reasoning
  if (typeof text !== "string" || !text) return

  if (!state.reasoning) {
    state.reasoning = true
    log(`reasoning stream detected for ${state.sessionID} (${state.mode})`)
  }

  const trigger = state.guard.push(text)
  if (!trigger) return
  if (!state.completionID) state.pending = trigger
  else onTrigger(state, trigger)
}

async function endReasoning(state: RequestState, trigger: LoopTrigger): Promise<void> {
  if (state.ended) return
  state.ended = true

  if (!state.completionID) {
    log(`no completion id for ${state.sessionID}; cannot end reasoning`)
    return
  }

  const detail = trigger.type === "reasoning_length" ? `${trigger.chars} chars` : trigger.detail
  try {
    const response = await fetch(state.control, {
      method: "POST",
      headers: { "content-type": "application/json", ...state.auth },
      body: JSON.stringify({
        id: state.completionID,
        action: "reasoning_end",
        model: state.modelID,
      }),
      signal: AbortSignal.timeout(2000),
    })
    const result: unknown = await response.json().catch(() => undefined)
    if (!response.ok || (isRecord(result) && result.success === false)) {
      log(`reasoning_end rejected for ${state.sessionID}: ${JSON.stringify(result)}`)
      return
    }
    log(`ended reasoning for ${state.sessionID} (${detail})`)
  } catch (error) {
    log(`reasoning_end failed for ${state.sessionID}: ${String(error)}`)
  }
}
