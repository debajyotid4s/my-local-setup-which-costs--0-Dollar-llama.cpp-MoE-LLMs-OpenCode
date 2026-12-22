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
// are logged. Two identical failures inject one "change approach" notice.
//
// Cancellation: the SSE tap is a pass-through TransformStream, not response.clone().
// A tee()d body is only cancelled upstream when BOTH branches are cancelled, so the old
// background reader could keep the socket to llama.cpp open after the user aborted, and
// llama.cpp only frees a slot when the connection closes. After an abort the controller
// also watches /slots and logs how long the slot took to release (see watchSlotRelease).
//
// No @opencode/plugin import here so the controller can be exercised without
// the server. index.ts wraps it with Plugin.define.
//
// Environment:
//   ADAPTIVE_REASONING_PROVIDER       provider to manage (default: v100; "*" = all)
//   ADAPTIVE_REASONING_DEFAULT_MODE   FAST | L0 | L1 | L2 (legacy NORMAL -> L0,
//                                     DEEP -> L2; default: L0)
//   ADAPTIVE_REASONING_TOOL_REPEAT    identical consecutive calls that escalate to L1
//                                     and are reported (default: 3)
//   ADAPTIVE_REASONING_DISABLE=1      load the plugin but register nothing
//   ADAPTIVE_REASONING_PRESERVE_THINKING=1  keep reasoning from past turns in the prompt
//                                     (default: off, ADR-026: chat_template_kwargs.
//                                     preserve_thinking=false, so only the current
//                                     turn's reasoning is replayed; a stale hypothesis
//                                     from an earlier turn cannot pose as a fact)
//   ADAPTIVE_REASONING_WARM=0         turn off the idle warm-up. After a root turn ends,
//                                     a 1-token generate re-primes slot 0 with the prefix
//                                     the next prompt will have (past reasoning dropped),
//                                     so that prefill happens while the user reads.
//   ADAPTIVE_REASONING_WARM_DELAY_MS  wait after a turn before warming (default: 2000)
//   ADAPTIVE_REASONING_MAX_REQUEST_BYTES  reject primary or compaction requests above
//                                     this size (default: 3145728, 3 MiB)
//   ADAPTIVE_REASONING_LOG            decision log path (default:
//                                     ~/.local/share/opencode/adaptive-reasoning.log)
//   ADAPTIVE_REASONING_ABORT_GRACE_MS  how long to wait for llama.cpp to release the slot
//                                     after an abort before warning (default: 15000; 0 = off)
//   ADAPTIVE_REASONING_BTW_BUDGET      thinking budget for /btw side questions (default 1024)
//   ADAPTIVE_REASONING_SLOT_ROUTING=0  do not pin requests to llama.cpp slots (default: on;
//                                     a no-op when the server has one slot, see slot-router.ts)
//   ADAPTIVE_REASONING_RESUME_CLOSED=1  let OpenCode auto-resume sessions of projects that are
//                                     not open (default: they are stopped, see resume-guard.ts)
//   ADAPTIVE_REASONING_POOL_TOKENS    unified KV pool, LLM_CTX + LLM_SIDE_CTX (default: 393216).
//                                     Two root sessions share the pool only while both fit.
//   ADAPTIVE_REASONING_ABORT_RESTART_CMD  optional shell command run when the slot is still
//                                     busy after the grace period AND the server has a
//                                     single slot (for example: wakeupdas stop && wakeupdas up).
//                                     Unset by default: the controller only logs.
import { appendFileSync, mkdirSync, realpathSync } from "node:fs"
import { scanPresence } from "./project-presence.ts"
import { isUnattendedResume, promptedSessions } from "./resume-guard.ts"
import { DEFAULT_POOL_TOKENS, sharedRootLanes } from "./root-lanes.ts"
import { fetchSlotBusy, fetchTotalSlots, SlotRouter, type SlotDecision } from "./slot-router.ts"
import { dirname } from "node:path"
import { exec } from "node:child_process"
import {
  ReasoningLoopGuard,
  ToolLoopGuard,
  type LoopTrigger,
  type ToolTrigger,
} from "./reasoning-loop-guard.ts"
import {
  POLICIES,
  budgetFor,
  classifyTask,
  hasToolResultInTurn,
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
  /** Test seam: which projects are open (default: scan /proc). */
  presence?: () => Promise<import("./project-presence.ts").Presence>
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
    /** Stop a session, like Esc. Optional so tests can omit it. */
    interrupt?(input: { sessionID: string }): Promise<unknown>
    /** One-off request over the session's history; not stored. Optional for tests. */
    generate?(input: { sessionID: string; prompt: string }): Promise<unknown>
    /** Session lookup; parentID marks a subagent session. Optional so tests can omit it. */
    get?(input: { sessionID: string }): Promise<{ parentID?: string | null } | undefined>
  }
  event: {
    subscribe(options: { signal: AbortSignal; types?: string[] }): AsyncIterable<EventLike>
  }
}

function lastUserIndex(messages: readonly unknown[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (isRecord(message) && message.role === "user") return i
  }
  return undefined
}

interface TurnState {
  failures: number
  successes: number
  failureEscalated: boolean
  /**
   * Primary requests sent since the last real user prompt; undefined when unknown (plugin
   * reloaded mid-turn), and then the message list decides. Counted here, not derived from
   * the messages, because OpenCode injects user-role notices mid-turn (a background shell
   * exiting, changed instructions): "everything after the last user message" then restarted
   * the turn and handed a continuation the start budget.
   */
  primaryRequests?: number
  /**
   * Index of the turn's real prompt in the request's message list, taken at the turn's
   * first request. Reasoning before it is past-turn reasoning; reasoning after it stays,
   * even across a user-role notice (see scrubPastThinking).
   */
  promptIndex?: number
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
  /** Base URL of the llama.cpp server (origin), used for /slots checks. */
  origin: string
  /** llama.cpp slot the request was pinned to (ADR-025); undefined = server's choice. */
  slot?: number
  startedAt: number
  finished: boolean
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
  if (mode === "FAST" || mode === "L0" || mode === "L1" || mode === "L2") return mode
  // Legacy names keep old service env working.
  if (mode === "DEEP") return "L2"
  return "L0"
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
    const maxRequestBytes = positiveInt(process.env.ADAPTIVE_REASONING_MAX_REQUEST_BYTES, 3 * 1024 * 1024)
    const graceRaw = Number(process.env.ADAPTIVE_REASONING_ABORT_GRACE_MS)
    const abortGraceMs = Number.isFinite(graceRaw) && graceRaw >= 0 ? Math.floor(graceRaw) : 15_000
    const restartCmd = process.env.ADAPTIVE_REASONING_ABORT_RESTART_CMD || ""
    const btwBudget = positiveInt(process.env.ADAPTIVE_REASONING_BTW_BUDGET, 1024)
    const preserveThinking = process.env.ADAPTIVE_REASONING_PRESERVE_THINKING === "1"
    // Thinking-poisoning guard (ADR-026). Applied to every request kind so primary,
    // compaction and /btw render the same prefix and share slot 0's KV cache.
    //
    // With preserve_thinking=false the Qwen template drops reasoning before the LAST
    // role=user message, and OpenCode injects user-role notices mid-turn (a background
    // shell exiting, a continue after a length cut). Each notice then rewrote every
    // earlier step of the turn and threw away slot 0's cache back to the prompt: a
    // 12.4K re-prefill in a short live test, the whole turn in a long one. When the
    // turn's real prompt index is known the plugin strips past-turn reasoning itself
    // and sends preserve_thinking=true, so a notice cannot move the boundary.
    const scrubPastThinking = (body: Record<string, unknown>, promptIndex?: number): boolean => {
      if (preserveThinking) return false
      const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
      if (typeof template.preserve_thinking === "boolean") return false
      const messages = Array.isArray(body.messages) ? body.messages : []
      const anchor = promptIndex === undefined ? undefined : messages[promptIndex]
      if (isRecord(anchor) && anchor.role === "user") {
        for (const message of messages.slice(0, promptIndex)) {
          if (!isRecord(message) || message.role !== "assistant") continue
          delete message.reasoning_content
          delete message.reasoning
        }
        body.chat_template_kwargs = { ...template, preserve_thinking: true }
        return true
      }
      body.chat_template_kwargs = { ...template, preserve_thinking: false }
      return true
    }
    const warmDelayRaw = Number(process.env.ADAPTIVE_REASONING_WARM_DELAY_MS)
    const warmDelayMs = Number.isFinite(warmDelayRaw) && warmDelayRaw >= 0 ? Math.floor(warmDelayRaw) : 2000
    const warming = !preserveThinking && process.env.ADAPTIVE_REASONING_WARM !== "0"
    /** Root sessions with a managed primary request in the turn that just ran. */
    const warmCandidates = new Set<string>()
    const warmTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const cancelWarm = (sessionID: string) => {
      const timer = warmTimers.get(sessionID)
      if (timer) clearTimeout(timer)
      warmTimers.delete(sessionID)
    }
    const manages = (id: string) => providerID === "*" || id === providerID
    const scope = providerID === "*" ? undefined : { providerID }

    if (process.env.ADAPTIVE_REASONING_DISABLE === "1") {
      log("disabled by ADAPTIVE_REASONING_DISABLE=1")
      return () => {}
    }

    const policies = new Map<string, ReasoningPolicy>()
    const baseTiers = new Map<string, ReasoningPolicy>()
    const turnStates = new Map<string, TurnState>()
    const requests = new Map<string, RequestState>()
    const toolNames = new Map<string, string>()
    const toolInputs = new Map<string, unknown>()
    const toolGuards = new Map<string, ToolLoopGuard>()
    const failureGuards = new Map<string, ToolLoopGuard>()
    const failedTurns = new Set<string>()
    const controller = new AbortController()

    const scheduleWarm = (sessionID: string) => {
      if (!warming || !warmCandidates.delete(sessionID) || !ctx.session.generate) return
      cancelWarm(sessionID)
      const timer = setTimeout(() => {
        warmTimers.delete(sessionID)
        if (controller.signal.aborted) return
        const started = Date.now()
        void ctx.session.generate!({ sessionID, prompt: WARM_PROMPT }).then(
          () => log(`warm-up ${sessionID} done in ${Date.now() - started} ms`),
          (error) => log(`warm-up ${sessionID} skipped: ${String(error).slice(0, 160)}`),
        )
      }, warmDelayMs)
      ;(timer as { unref?: () => void }).unref?.()
      warmTimers.set(sessionID, timer)
    }
    const slotRouting = process.env.ADAPTIVE_REASONING_SLOT_ROUTING !== "0"
    let routeAuth: Record<string, string> = {}
    const poolRaw = Number(process.env.ADAPTIVE_REASONING_POOL_TOKENS)
    const project = realPath(ctx.location?.directory ?? "")
    const router = new SlotRouter({
      lanes: sharedRootLanes(),
      presence: ctx.presence ?? scanPresence,
      poolTokens: Number.isFinite(poolRaw) && poolRaw > 0 ? poolRaw : DEFAULT_POOL_TOKENS,
      totalSlots: (origin) => fetchTotalSlots(origin, routeAuth),
      slotBusy: (origin, slot) => fetchSlotBusy(origin, slot, routeAuth),
      parentOf: async (sessionID) => (ctx.session.get ? (await ctx.session.get({ sessionID }))?.parentID : undefined),
    })
    const prompted = promptedSessions()
    const guardResume = process.env.ADAPTIVE_REASONING_RESUME_CLOSED !== "1"
    const loggedRoutes = new Map<string, string>()
    const routeFor = async (event: HttpRequestEvent): Promise<SlotDecision | undefined> => {
      if (!slotRouting) return undefined
      routeAuth = authHeaders(event.request.headers)
      // ~3.5 bytes per token: slightly high on purpose, the pool must not overflow.
      const bytes = await event.request.clone().text().then((t) => t.length, () => 0)
      const decision = await router
        .route({ origin: new URL(event.request.url).origin, sessionID: event.sessionID, kind: event.kind, project, tokens: Math.ceil(bytes / 3.5) })
        .catch(() => undefined)
      const key = `${event.sessionID}:${event.kind}`
      const label = decision ? `slot ${decision.slot} (${decision.reason})` : "unpinned"
      if (loggedRoutes.get(key) !== label) {
        loggedRoutes.set(key, label)
        log(`route ${event.kind} ${event.sessionID}: ${label}`)
      }
      return decision
    }
    // Rebuild the request with id_slot added and nothing else changed.
    const pinOnly = (event: HttpRequestEvent, body: Record<string, unknown>, route: SlotDecision): void => {
      if (body.id_slot === undefined && route.slot >= 0) body.id_slot = route.slot
      const headers = new Headers(event.request.headers)
      headers.delete("content-length")
      headers.delete("transfer-encoding")
      event.request = new Request(event.request.url, {
        method: event.request.method,
        headers,
        body: JSON.stringify(body),
        signal: event.request.signal,
      })
    }

    const turnStateFor = (sessionID: string): TurnState => {
      let state = turnStates.get(sessionID)
      if (!state) {
        state = { failures: 0, successes: 0, failureEscalated: false }
        turnStates.set(sessionID, state)
      }
      return state
    }

    /** Runtime failure gate: raise the current turn to L1, never above a user L2. */
    const escalate = (sessionID: string, why: string): void => {
      const current = policies.get(sessionID) ?? policyForMode(defaultMode)
      const next = higherPolicy(current, POLICIES.L1)
      if (next.mode !== current.mode) {
        policies.set(sessionID, next)
        log(`upgrade ${current.mode} -> ${next.mode} for ${sessionID}: ${why}`)
      }
      turnStateFor(sessionID).failureEscalated = true
    }

    /** Three consecutive successful tool results drop a failure-driven L1 back. */
    const maybeDrop = (sessionID: string): void => {
      const state = turnStateFor(sessionID)
      if (!state.failureEscalated || state.successes < 3) return
      const base = baseTiers.get(sessionID) ?? policyForMode(defaultMode)
      const current = policies.get(sessionID) ?? base
      if (current.mode !== base.mode) {
        policies.set(sessionID, base)
        log(`drop ${current.mode} -> ${base.mode} for ${sessionID}: 3 consecutive tool successes`)
      }
      state.failureEscalated = false
      state.successes = 0
    }

    await ctx.session.hook("prompt", async (event) => {
      if (!event?.sessionID) return
      prompted.add(event.sessionID)
      // Every user prompt is classified afresh. The gates only ratchet upward INSIDE
      // a turn; carrying DEEP across prompts made one hard task poison the session.
      const policy = classifyTask(event.prompt?.text ?? "", {
        previousTurnFailed: failedTurns.has(event.sessionID),
      })
      failedTurns.delete(event.sessionID)
      policies.set(event.sessionID, policy)
      baseTiers.set(event.sessionID, policy)
      turnStates.set(event.sessionID, { failures: 0, successes: 0, failureEscalated: false, primaryRequests: 0 })
      const setting = policy.reasoningEffortNone
        ? "effort=none"
        : `start=${policy.startBudgetTokens} step=${policy.stepBudgetTokens}`
      log(`policy ${policy.mode} for ${event.sessionID}: ${policy.reason} (${setting})`)
      if (slotRouting) await router.touch(event.sessionID, project).catch(() => {})
    })

    await ctx.session.hook(
      "context",
      (event) => {
        if (!manages(event.model.providerID)) return
        if (!policies.has(event.sessionID)) {
          const fallback = policyForMode(defaultMode)
          policies.set(event.sessionID, fallback)
          baseTiers.set(event.sessionID, fallback)
        }
      },
      scope,
    )

    await ctx.session.hook(
      "http.request",
      async (event) => {
        if (!manages(event.model.providerID)) return
        if (!new URL(event.request.url).pathname.endsWith("/chat/completions")) return

        // The size guard covers primary AND compaction: a compaction request
        // carries the whole history and can be just as oversized as a primary
        // one. The reasoning policy below applies to primary only.
        const isPrimary = event.kind === "primary"
        if (isPrimary && guardResume && ctx.session.interrupt && !prompted.has(event.sessionID)) {
          const [child, presence] = await Promise.all([router.isChild(event.sessionID), router.presence()])
          if (isUnattendedResume({ prompted: false, child, project, presence })) {
            log(`stopped ${event.sessionID}: resumed by itself, but ${project} is not open`)
            // Not awaited: the interrupt waits for this very step to end.
            void ctx.session.interrupt({ sessionID: event.sessionID }).catch(() => {})
            throw new Error("Paused: this project is not open. Send a prompt to continue.")
          }
        }
        const route = await routeFor(event)
        if (!isPrimary && event.kind !== "compaction") {
          // Title / generate: only the slot pin. They never get a reasoning policy,
          // except the side question (/btw), which gets a short thinking budget so
          // it answers in seconds. The budget fields are not part of the prompt, so
          // the slot-0 prefix cache still matches.
          try {
            const body = JSON.parse(await event.request.clone().text()) as Record<string, unknown>
            if (event.kind === "generate" && isWarmup(body)) {
              // Prefill only: the prefix is what matters, the one output token is discarded.
              if (route && route.slot !== 0) throw new Error("warm-up skipped: main lane busy")
              scrubPastThinking(body)
              // Same template kwargs and tools as a primary request: anything that
              // changes the rendered prefix would warm the wrong cache.
              const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
              body.chat_template_kwargs = { ...template, enable_thinking: true }
              delete body.reasoning_effort
              body.reasoning_control = true
              body.thinking_budget_tokens = 0
              body.max_tokens = 1
              body.max_completion_tokens = 1
              pinOnly(event, body, route ?? { slot: -1, lane: "side", reason: "unpinned" })
              log(`warm-up ${event.sessionID}: slot ${route?.slot ?? "any"}`)
              return
            }
            const btw = event.kind === "generate" && isSideQuestion(body) && !explicitReasoning(body)
            if (btw) {
              const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
              body.chat_template_kwargs = { ...template, enable_thinking: true }
              body.reasoning_control = true
              body.thinking_budget_tokens = btwBudget
              log(`side question ${event.sessionID}: budget=${btwBudget}`)
            }
            // Titles see a short excerpt, not the session prefix: leave them as built.
            const scrubbed = event.kind === "generate" && scrubPastThinking(body)
            if (!route && !btw && !scrubbed) return
            pinOnly(event, body, route ?? { slot: -1, lane: "side", reason: "unpinned" })
          } catch (error) {
            if (String(error).includes("warm-up skipped")) throw error
            log(`could not pin ${event.kind} request for ${event.sessionID}`)
          }
          return
        }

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
        // ~4 bytes/token is the usual rough ratio for this model's tokenizer.
        if (raw.length > maxRequestBytes) {
          const estTokens = Math.round(raw.length / 4)
          const mib = (raw.length / 1048576).toFixed(1)
          const limit = (maxRequestBytes / 1048576).toFixed(1)
          log(
            `rejected oversized ${event.kind} request for ${event.sessionID}: ` +
              `${raw.length} bytes ≈ ${estTokens} tokens (limit ${maxRequestBytes} bytes)`,
          )
          throw new Error(
            `Request is ${mib} MiB (≈ ${estTokens} tokens), above the ${limit} MiB guard for this model. ` +
              `Do not @-attach datasets, notebooks, or large logs; sample them with head/jq/python ` +
              `and resend only the needed slice.`,
          )
        }

        // Compaction: guard and slot pin only. Do not apply the reasoning policy
        // to a summarisation request.
        if (!isPrimary) {
          try {
            const body = JSON.parse(raw) as Record<string, unknown>
            const scrubbed = scrubPastThinking(body)
            // The summary is a new prefix: warm it once compaction ends, so the next
            // prompt does not pay its prefill (13K tokens, ~25 s, in the live test).
            if (warming && (!route || route.slot === 0)) warmCandidates.add(event.sessionID)
            if (route || scrubbed) pinOnly(event, body, route ?? { slot: -1, lane: "side", reason: "unpinned" })
          } catch {
            log(`could not pin compaction request for ${event.sessionID}`)
          }
          return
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
        // The first request after a user prompt gets the start budget; every later request
        // of the turn is a continuation and gets the smaller step budget.
        const turn = turnStateFor(event.sessionID)
        const firstRequest = (turn.primaryRequests ?? 0) === 0 && !hasToolResultInTurn(messages)
        turn.primaryRequests = (turn.primaryRequests ?? (firstRequest ? 0 : 1)) + 1
        if (firstRequest) turn.promptIndex = lastUserIndex(messages)

        // A user/agent variant that names its own thinking settings wins. The
        // plugin only supplies defaults; it never overrides an explicit choice.
        const explicit = explicitReasoning(body)
        if (explicit) {
          log(`pass-through ${event.sessionID}: explicit ${explicit}`)
        } else {
          // Gate 1 only: a correctly classified FAST turn never produces a tool
          // result, so one appearing means the classification was wrong. Depth is
          // NOT escalated by round count (ADR-023); the runtime failure gate does it.
          if (policy.mode === "FAST" && (!firstRequest || hasToolResultInTurn(messages))) {
            policy = policyForMode("L0")
            policies.set(event.sessionID, policy)
            log(`upgrade FAST -> L0 for ${event.sessionID}: tool result detected`)
          }

          const budget = budgetFor(policy, firstRequest)
          if (policy.reasoningEffortNone) {
            // FAST = thinking ON with a zero budget, never enable_thinking=false.
            // The Qwen4 template renders "Reasoning effort is set to off" into the
            // FIRST system block when thinking is disabled, so toggling it between
            // turns changes token ~10 and throws away slot 0's whole prefix cache
            // (twice: into FAST and back). A zero budget ends thinking at once for
            // ~20 tokens and keeps the prefix byte-identical (ADR-026).
            const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
            body.chat_template_kwargs = { ...template, enable_thinking: true }
            delete body.reasoning_effort
            body.reasoning_control = true
            body.thinking_budget_tokens = 0
          } else {
            const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
            body.chat_template_kwargs = { ...template, enable_thinking: true }
            delete body.reasoning_effort
            body.reasoning_control = true
            // Per-request budget. The launcher's --reasoning-budget is only a
            // fallback for requests that bypass this plugin (ADR-003).
            body.thinking_budget_tokens = budget ?? policy.stepBudgetTokens ?? 1024
          }
          log(
            `request ${event.sessionID}: tier=${policy.mode} ` +
              `${firstRequest ? "start" : "step"} budget=${budget ?? "off"}`,
          )
        }

        if (route && body.id_slot === undefined) body.id_slot = route.slot
        scrubPastThinking(body, turn.promptIndex)
        if (warming && (!route || route.slot === 0)) warmCandidates.add(event.sessionID)

        const headers = new Headers(event.request.headers)
        headers.delete("content-length")
        headers.delete("transfer-encoding")
        const url = event.request.url
        const originalSignal = event.request.signal
        // An explicit variant keeps its thinking settings verbatim; only the slot
        // pin, the response tap and the abort watchdog are added.
        if (!explicit || route) {
          event.request = new Request(url, {
            method: event.request.method,
            headers,
            body: JSON.stringify(body),
            signal: originalSignal,
          })
        }

        const state: RequestState = {
          sessionID: event.sessionID,
          modelID: event.model.id,
          mode: policy.mode,
          guard: new ReasoningLoopGuard(policy.guard),
          control: controlURL(url),
          auth: authHeaders(headers),
          ended: false,
          reasoning: false,
          origin: new URL(url).origin,
          slot: typeof body.id_slot === "number" ? body.id_slot : undefined,
          startedAt: Date.now(),
          finished: false,
        }
        requests.set(event.sessionID, state)

        if (abortGraceMs > 0 && originalSignal) {
          const onAbort = () => {
            if (state.finished) return
            void watchSlotRelease(state, abortGraceMs, restartCmd)
          }
          if (originalSignal.aborted) onAbort()
          else originalSignal.addEventListener("abort", onAbort, { once: true })
        }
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

        event.response = observe(event.response, state, endReasoning)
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
            "session.execution.interrupted",
            "session.compaction.ended",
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

          if (event.type === "session.execution.started") router.lanes.turnStarted(sessionID)
          else if (event.type.startsWith("session.execution.")) router.lanes.turnEnded(sessionID)
          else if (event.type === "session.deleted") router.forget(sessionID)

          switch (event.type) {
            case "session.deleted":
              cancelWarm(sessionID)
              warmCandidates.delete(sessionID)
              policies.delete(sessionID)
              baseTiers.delete(sessionID)
              turnStates.delete(sessionID)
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
              scheduleWarm(sessionID)
              break
            case "session.compaction.ended":
              scheduleWarm(sessionID)
              break
            case "session.execution.started":
              cancelWarm(sessionID)
              guardFor(toolGuards, sessionID, toolRepeat).reset()
              guardFor(failureGuards, sessionID, 2).reset()
              // A new execution is a new turn: a user prompt, or a <background-result>
              // waking an idle session. Notices injected while a turn runs (a background
              // shell exiting) do not start an execution and stay continuations.
              turnStates.set(sessionID, { failures: 0, successes: 0, failureEscalated: false, primaryRequests: 0 })
              break
            case "session.tool.input.started":
              if (typeof data.id === "string" && typeof data.name === "string") {
                toolNames.set(data.id, data.name)
              }
              break
            case "session.tool.called": {
              const name = (typeof data.id === "string" && toolNames.get(data.id)) || "unknown"
              // Waiting for the user's answer is idle time: slot 0 may be handed over.
              if (name === "question") router.lanes.turnEnded(sessionID)
              const trigger = guardFor(toolGuards, sessionID, toolRepeat).record(name, data.input)
              if (trigger) {
                logTool(trigger, sessionID)
                escalate(sessionID, `${trigger.tool} called ${trigger.count} times with the same input`)
              }
              if (typeof data.id === "string") toolInputs.set(data.id, data.input)
              break
            }
            case "session.tool.success": {
              const state = turnStateFor(sessionID)
              state.failures = 0
              state.successes += 1
              maybeDrop(sessionID)
              if (typeof data.id === "string") {
                toolNames.delete(data.id)
                toolInputs.delete(data.id)
              }
              break
            }
            case "session.tool.failed": {
              const id = typeof data.id === "string" ? data.id : ""
              const name = toolNames.get(id) || "unknown"
              const trigger = guardFor(failureGuards, sessionID, 2).record(name, toolInputs.get(id))
              const state = turnStateFor(sessionID)
              state.failures += 1
              state.successes = 0
              if (state.failures >= 2) {
                escalate(sessionID, `${state.failures} consecutive tool failures`)
              }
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

    return () => {
      controller.abort()
      for (const timer of warmTimers.values()) clearTimeout(timer)
      warmTimers.clear()
    }
  },
}

/** /proc shows resolved folders, so a project opened through a symlink must be resolved too. */
function realPath(path: string): string {
  try {
    return path ? realpathSync(path) : path
  } catch {
    return path
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * A request that already names its thinking settings is a user/agent variant:
 * leave it untouched. Returns the field name for the log, or null.
 */
/** OpenCode's /btw prompt (session.aside) starts with this fixed sentence. */
const SIDE_QUESTION = "The user is asking a quick side question"

function isSideQuestion(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const last = messages[messages.length - 1]
  if (!isRecord(last) || last.role !== "user") return false
  const content = last.content
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : "")).join("")
        : ""
  return text.trimStart().startsWith(SIDE_QUESTION)
}

/** Marker prompt for the idle warm-up; the http.request hook recognises it. */
export const WARM_PROMPT = "[cache warm-up: reply with one token]"

function isWarmup(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const last = messages.at(-1) as { role?: unknown; content?: unknown } | undefined
  if (!last || last.role !== "user") return false
  const content = last.content
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : "")).join("")
        : ""
  return text.trim() === WARM_PROMPT
}

function explicitReasoning(body: Record<string, unknown>): string | null {
  if (typeof body.thinking_budget_tokens === "number") return "thinking_budget_tokens"
  if (typeof body.reasoning_budget_tokens === "number") return "reasoning_budget_tokens"
  if (typeof body.reasoning_effort === "string") return "reasoning_effort"
  const template = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
  if (typeof template.enable_thinking === "boolean") return "enable_thinking"
  return null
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

/**
 * Observe the SSE stream in-line. Bytes are forwarded unchanged and the same chunk is
 * parsed on the side. Unlike response.clone(), a cancel from the consumer travels back
 * through the pipe to the socket, so llama.cpp sees the disconnect and frees its slot.
 * Parsing problems are swallowed: observing must never break the stream.
 */
function observe(
  response: Response,
  state: RequestState,
  onTrigger: (state: RequestState, trigger: LoopTrigger) => void,
): Response {
  const source = response.body
  if (!source) return response

  const decoder = new TextDecoder()
  let buffer = ""

  const drain = (final: boolean): void => {
    let newline = buffer.indexOf("\n")
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "")
      buffer = buffer.slice(newline + 1)
      if (line) ingest(line, state, onTrigger)
      newline = buffer.indexOf("\n")
    }
    if (final && buffer) {
      ingest(buffer.replace(/\r$/, ""), state, onTrigger)
      buffer = ""
    }
  }

  const watcher = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      try {
        buffer += decoder.decode(chunk, { stream: true })
        drain(false)
      } catch {
        // never break the stream
      }
    },
    flush() {
      state.finished = true
      try {
        buffer += decoder.decode()
        drain(true)
      } catch {
        // never break the stream
      }
    },
    cancel() {
      // The consumer aborted; the abort watchdog (not this callback) reports slot release.
    },
  })

  return new Response(source.pipeThrough(watcher), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * After an abort, check that llama.cpp really released the slot. llama.cpp frees a slot
 * when the HTTP connection closes; if the log below shows "still busy", the build (or a
 * proxy) is not honouring disconnects and only a restart will stop the prefill.
 * Only logs by default. With a single slot and a configured restart command it can recover.
 */
async function watchSlotRelease(state: RequestState, graceMs: number, restartCmd: string): Promise<void> {
  const began = Date.now()
  const slotsURL = `${state.origin}/slots`
  let lastCount = -1
  for (;;) {
    let busy = -1
    try {
      const response = await fetch(slotsURL, { signal: AbortSignal.timeout(2000) })
      const slots: unknown = await response.json()
      if (Array.isArray(slots)) {
        lastCount = slots.length
        busy = 0
        for (const slot of slots) {
          // A pinned request only waits for its own slot: another lane may be busy.
          if (state.slot !== undefined && isRecord(slot) && slot.id !== state.slot) continue
          if (isRecord(slot) && slot.is_processing === true) busy += 1
        }
      }
    } catch {
      busy = -1
    }
    if (busy === 0) {
      log(`abort: slot released ${((Date.now() - began) / 1000).toFixed(1)}s after interrupt for ${state.sessionID}`)
      return
    }
    if (Date.now() - began >= graceMs) {
      log(
        `abort: slot STILL BUSY ${(graceMs / 1000).toFixed(0)}s after interrupt for ${state.sessionID} ` +
          `(slots=${lastCount}); llama.cpp is not releasing on disconnect`,
      )
      if (restartCmd && lastCount === 1) {
        log(`abort: running ADAPTIVE_REASONING_ABORT_RESTART_CMD`)
        exec(restartCmd, { timeout: 180_000 }, (error) => {
          if (error) log(`abort: restart command failed: ${String(error)}`)
          else log(`abort: restart command finished`)
        })
      }
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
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
