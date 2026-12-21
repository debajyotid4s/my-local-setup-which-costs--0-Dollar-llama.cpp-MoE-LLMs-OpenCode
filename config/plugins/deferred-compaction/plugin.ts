// V2 deferred / proactive compaction controller.
//
// Automatic compaction is disabled in opencode.json. This plugin watches the
// session state and requests compaction only when the agent is finished:
// execution has ended, no tool is running, the last step stopped normally, and
// the session is idle. Below the threshold it can also compact proactively after
// an idle window, so the summary does not land on the critical path.
//
// This file has no @opencode/plugin import so the controller can be exercised
// without the server. index.ts wraps it with Plugin.define.
//
// Environment overrides (mostly for testing):
//   DEFERRED_COMPACTION_PROVIDER   provider to manage (default: v100; "*" = all,
//                                  safe only when every provider reports
//                                  uncached input + cache.read like llama.cpp)
//   DEFERRED_COMPACTION_THRESHOLD  threshold ratio (default: 0.875)
//   DEFERRED_COMPACTION_PREWARM    prewarm ratio (default: 0.65)
//   DEFERRED_COMPACTION_IDLE_MS    idle window before prewarm (default: 600000)
//   DEFERRED_COMPACTION_POLL_MS    timer resolution (default: 15000)
//   CONTEXT_ANCHOR=0               disable the goal anchor and task ledger (anchor.ts)
//   CONTEXT_ANCHOR_STRIDE          tokens between goal reminders (default: 32768; 0 = off)
//   CONTEXT_ANCHOR_DIR             ledger directory (default: ~/.local/share/opencode/context-anchor)
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  anchorMessages,
  COMPACTION_RULES,
  normalizeLedger,
  recordPrompt,
  scanFiles,
  seedGoal,
  type Ledger,
} from "./anchor.ts"
import { CompactionScheduler, type EventLike } from "./state.ts"

interface SessionRef {
  model?: { providerID: string; id: string }
}

interface ModelRef {
  providerID: string
  id: string
  modelID?: string
  limit?: { context?: number }
}

interface RequestEvent {
  readonly sessionID: string
  readonly model: { providerID: string; id: string }
  messages: unknown[]
}

interface PromptEvent {
  readonly sessionID: string
  prompt: { text?: string }
}

type Hook = {
  (name: "prompt", callback: (event: PromptEvent) => void | Promise<void>): Promise<unknown>
  (
    name: "context" | "compaction",
    callback: (event: RequestEvent) => void | Promise<void>,
    options?: { providerID?: string },
  ): Promise<unknown>
}

export interface PluginContext {
  session: {
    get(input: { sessionID: string }): Promise<SessionRef | undefined>
    compact(input: { sessionID: string }): Promise<unknown>
    /** Absent in old tests: the anchor is then off. */
    hook?: Hook
  }
  model: {
    /** OpenCode 2.4 answers `{ location, data: Model.Info[] }`; older builds a bare array. */
    list(): Promise<readonly ModelRef[] | { data?: readonly ModelRef[] }>
  }
  event: {
    subscribe(options: { signal: AbortSignal }): AsyncIterable<EventLike>
  }
}

const num = (value: string | undefined, fallback: number): number => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const strideDefault = 32_768

/** Goal anchor and task ledger (anchor.ts, ADR-026). */
async function installAnchor(hook: Hook, providerID: string): Promise<void> {
  const dir = process.env.CONTEXT_ANCHOR_DIR || join(homedir(), ".local", "share", "opencode", "context-anchor")
  const strideRaw = Number(process.env.CONTEXT_ANCHOR_STRIDE)
  const strideTokens = Number.isFinite(strideRaw) && strideRaw >= 0 ? Math.floor(strideRaw) : strideDefault
  const scope = providerID === "*" ? undefined : { providerID }
  const ledgers = new Map<string, Ledger>()
  const pathOf = (sessionID: string) => join(dir, `${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}.json`)

  const load = (sessionID: string): Ledger => {
    let ledger = ledgers.get(sessionID)
    if (ledger) return ledger
    try {
      ledger = normalizeLedger(JSON.parse(readFileSync(pathOf(sessionID), "utf8")))
    } catch {
      ledger = normalizeLedger(undefined)
    }
    ledgers.set(sessionID, ledger)
    return ledger
  }
  const save = (sessionID: string): void => {
    try {
      mkdirSync(dir, { recursive: true })
      const file = pathOf(sessionID)
      writeFileSync(`${file}.tmp`, JSON.stringify(ledgers.get(sessionID), null, 1))
      renameSync(`${file}.tmp`, file)
    } catch (error) {
      console.log(`[context-anchor] could not save ledger for ${sessionID}: ${String(error)}`)
    }
  }

  await hook("prompt", (event) => {
    if (!event?.sessionID || typeof event.prompt?.text !== "string") return
    if (recordPrompt(load(event.sessionID), event.prompt.text)) save(event.sessionID)
  })

  const anchor = (event: RequestEvent, compaction: boolean) => {
    if (!Array.isArray(event.messages)) return
    const ledger = load(event.sessionID)
    let dirty = seedGoal(ledger, event.messages)
    dirty = scanFiles(ledger, event.messages) || dirty
    const result = anchorMessages(event.messages, ledger, { strideTokens, ledgerPath: pathOf(event.sessionID) })
    if (result.frozen || dirty) save(event.sessionID)
    if (compaction) {
      // At the tail, never in the system prompt: the compaction request must keep
      // the main conversation's prefix to reuse slot 0's KV cache.
      event.messages.push({ role: "system", content: [{ type: "text", text: COMPACTION_RULES }] })
    }
  }
  await hook("context", (event) => anchor(event, false), scope)
  await hook("compaction", (event) => anchor(event, true), scope)
  console.log(`[context-anchor] active (stride=${strideTokens} tokens, ledgers in ${dir})`)
}

export const definition = {
  id: "deferred-compaction",

  async setup(ctx: PluginContext): Promise<() => void> {
    const providerID = process.env.DEFERRED_COMPACTION_PROVIDER || "v100"
    const pollMs = num(process.env.DEFERRED_COMPACTION_POLL_MS, 15_000)
    const manages = (id: string) => providerID === "*" || id === providerID

    const scheduler = new CompactionScheduler({
      providerID,
      thresholdRatio: num(process.env.DEFERRED_COMPACTION_THRESHOLD, 0.875),
      prewarmRatio: num(process.env.DEFERRED_COMPACTION_PREWARM, 0.65),
      prewarmIdleMs: num(process.env.DEFERRED_COMPACTION_IDLE_MS, 10 * 60 * 1000),
    })

    const limits = new Map<string, number>()
    const overWindowLogged = new Set<string>()
    let pumping = false
    let stopped = false

    // The model comes from the request itself (context hook) when it is known: a
    // session on the configured default model has no `model` of its own, and before
    // this it stayed unmanaged with no limit, so it was never compacted (found live).
    const limitFor = async (sessionID: string, requestModel?: { providerID: string; id: string }): Promise<void> => {
      const record = requestModel ? scheduler.ensure(sessionID) : scheduler.get(sessionID)
      if (!record || (record.limit && !requestModel)) return
      try {
        const model = requestModel ?? (await ctx.session.get({ sessionID }))?.model
        if (!model) return
        scheduler.setManaged(sessionID, manages(model.providerID))
        if (!manages(model.providerID)) return
        const key = `${model.providerID}/${model.id}`
        let limit = limits.get(key)
        if (!limit) {
          const listed = await ctx.model.list()
          const models = Array.isArray(listed) ? listed : ((listed as { data?: readonly ModelRef[] })?.data ?? [])
          const found = models.find(
            (m) => m.providerID === model.providerID && (m.id === model.id || m.modelID === model.id),
          )
          const context = found?.limit?.context
          if (context) {
            limit = context
            limits.set(key, context)
          }
        }
        if (limit) scheduler.setLimit(sessionID, limit)
      } catch (error) {
        console.log(`[deferred-compaction] could not resolve model limit: ${String(error)}`)
      }
    }

    const pump = async (): Promise<void> => {
      if (pumping || stopped) return
      pumping = true
      try {
        const sessionID = scheduler.tick()
        // Sessions whose prompt is larger than the window cannot be compacted;
        // report each once so the state is visible instead of silent.
        for (const s of scheduler.sessions.values()) {
          if (s.overWindow && !overWindowLogged.has(s.id)) {
            overWindowLogged.add(s.id)
            console.log(
              `[deferred-compaction] ${s.id} is over-window ` +
                `(${s.promptTokens} > ${s.limit || "default"} tokens); ` +
                `skipping compaction until the context drops back under the limit`,
            )
          } else if (!s.overWindow && overWindowLogged.has(s.id)) {
            overWindowLogged.delete(s.id)
          }
        }
        if (!sessionID) return
        scheduler.markRequested(sessionID)
        try {
          await ctx.session.compact({ sessionID })
          console.log(
            `[deferred-compaction] requested compaction for ${sessionID} ` +
              `(${scheduler.get(sessionID)?.promptTokens ?? "?"} tokens)`,
          )
        } catch (error) {
          scheduler.markError(sessionID)
          console.log(`[deferred-compaction] compaction request failed for ${sessionID}: ${String(error)}`)
        }
      } finally {
        pumping = false
      }
    }

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const type = event.type
          if (type === "model.updated" || type === "provider.updated") {
            limits.clear()
            continue
          }
          const data = event.data
          if (type === "session.created") {
            scheduler.handle(event)
            if (data?.sessionID) void limitFor(data.sessionID)
          } else if (data?.sessionID) {
            scheduler.ensure(data.sessionID)
            scheduler.handle(event)
            if (
              type === "session.step.ended" ||
              type === "session.idle" ||
              type === "session.execution.succeeded" ||
              type === "session.execution.failed" ||
              type === "session.execution.interrupted"
            ) {
              void limitFor(data.sessionID)
              void pump()
            }
          } else {
            scheduler.handle(event)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.log(`[deferred-compaction] event stream ended: ${String(error)}`)
        }
      }
    })()

    if (ctx.session.hook) {
      await ctx.session.hook("context", (event) => {
        if (event?.sessionID && event.model) void limitFor(event.sessionID, event.model)
      })
    }
    if (process.env.CONTEXT_ANCHOR !== "0" && ctx.session.hook) await installAnchor(ctx.session.hook, providerID)

    const timer = setInterval(() => void pump(), pollMs)
    console.log(`[deferred-compaction] active (provider=${providerID}, poll=${pollMs}ms)`)

    return () => {
      stopped = true
      clearInterval(timer)
      controller.abort()
    }
  },
}
