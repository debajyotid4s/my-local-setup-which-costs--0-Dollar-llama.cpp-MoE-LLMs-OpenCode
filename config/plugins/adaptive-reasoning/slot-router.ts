// Slot routing (ADR-025): keep the main session's KV cache resident.
//
// With one llama.cpp slot every auxiliary request (session title, subagent turn,
// `generate`) evicted the main conversation, and the next main turn re-prefilled
// 85-230K tokens from zero (~25 GPU-hours over the measured log). The launcher now
// runs 2+ slots on one unified KV pool, and this router pins each request with
// `id_slot`:
//
//   root session, primary or compaction   -> slot 0 for the project that holds the lease,
//                                             else a side slot (root-lanes.ts)
//   subagent session (has a parentID)      -> a side slot 1..N-1, sticky per session
//   title requests                         -> a side slot, sticky per kind
//   generate (/btw, goal judge) on a root  -> its own lane: slot 0 when idle, else a side slot
//   generate on a subagent session         -> that subagent's side slot
//
// `generate` replays the session's own system, tools and history and appends one
// question, so on slot 0 it reuses the main KV prefix and prefills only the
// question. On a side slot the same request re-prefills the whole conversation
// (up to 229K tokens, minutes). It only takes slot 0 when nothing runs there, so a
// side question never queues behind (or in front of) a running main turn.
//
// llama.cpp's own choice (LCP similarity, then LRU) is not used: a subagent that
// shares the system/tool prefix scores high against slot 0 and would take it.
// With a single slot (or when /props cannot be read) nothing is pinned, which is
// exactly the old behaviour.

import { type Presence, UNKNOWN_PRESENCE } from "./project-presence.ts"
import { DEFAULT_POOL_TOKENS, RootLanes } from "./root-lanes.ts"

export type RequestKind = "primary" | "compaction" | "title" | "generate"

export interface SlotRouterOptions {
  /** Number of llama.cpp slots behind `origin` (GET /props -> total_slots). */
  totalSlots(origin: string): Promise<number>
  /** Parent session ID, or undefined/null for a root session. Throwing = unknown. */
  parentOf(sessionID: string): Promise<string | null | undefined>
  now?: () => number
  /** True while llama.cpp is processing on `slot` (GET /slots is_processing). Throwing = busy. */
  slotBusy?(origin: string, slot: number): Promise<boolean>
  /** How long a /props answer is trusted. A server restart can change the slot count. */
  slotsTtlMs?: number
  /** Root-session lanes; pass the process-wide registry so plugin instances agree. */
  lanes?: RootLanes
  /** Which projects have a client open. Default: unknown. */
  presence?(): Promise<Presence>
  /** Unified KV pool size, LLM_CTX + LLM_SIDE_CTX. */
  poolTokens?: number
}

export interface SlotDecision {
  slot: number
  lane: "main" | "side"
  reason: string
}

export class SlotRouter {
  private readonly opts: SlotRouterOptions
  private readonly now: () => number
  private readonly ttl: number
  readonly lanes: RootLanes
  private readonly slotCounts = new Map<string, { n: number; at: number }>()
  private readonly children = new Map<string, boolean>()
  private readonly sticky = new Map<string, number>()
  private readonly lastUse = new Map<number, number>()

  constructor(opts: SlotRouterOptions) {
    this.opts = opts
    this.now = opts.now ?? Date.now
    this.ttl = opts.slotsTtlMs ?? 30_000
    this.lanes = opts.lanes ?? new RootLanes()
  }

  /** The slot to pin, or undefined to leave the choice to llama.cpp. */
  async route(input: {
    origin: string
    sessionID: string
    kind: RequestKind
    /** Project directory of the session. */
    project?: string
    /** Estimated prompt size, for the shared-pool check. */
    tokens?: number
  }): Promise<SlotDecision | undefined> {
    const n = await this.slots(input.origin)
    if (n <= 1) return undefined

    if (input.kind === "title") {
      return { slot: this.side("kind:title", n), lane: "side", reason: "title" }
    }
    if (await this.isChild(input.sessionID)) {
      return { slot: this.side(`session:${input.sessionID}`, n), lane: "side", reason: `subagent ${input.kind}` }
    }
    if (input.kind === "generate") {
      const own = this.lanes.sideSlot(input.sessionID, n)
      if (own !== undefined) return { slot: own, lane: "side", reason: "generate (own side lane)" }
      // Slot 0 may be idle between two steps of another session: never evict it.
      if (this.lanes.reservedFrom(input.sessionID, input.project ?? "") || (await this.mainBusy(input.origin))) {
        return { slot: this.side("kind:generate", n), lane: "side", reason: "generate (main lane busy)" }
      }
      this.lastUse.set(0, this.now())
      return { slot: 0, lane: "main", reason: "root generate" }
    }
    const presence = await this.presence()
    const placed = this.lanes.place({
      sessionID: input.sessionID,
      project: input.project ?? "",
      presence,
      slots: n,
      now: this.now(),
      tokens: input.tokens ?? 0,
      poolTokens: this.opts.poolTokens ?? DEFAULT_POOL_TOKENS,
      pickSide: () => this.side(`session:${input.sessionID}`, n),
    })
    this.lastUse.set(placed.slot, this.now())
    return { slot: placed.slot, lane: placed.slot === 0 ? "main" : "side", reason: `${placed.reason} ${input.kind}` }
  }

  /** A user prompt arrived: its project may take the slot 0 lease. */
  async touch(sessionID: string, project: string): Promise<void> {
    if (await this.isChild(sessionID)) return
    this.lanes.touch(project, this.now(), await this.presence())
  }

  async presence(): Promise<Presence> {
    return (await this.opts.presence?.().catch(() => undefined)) ?? UNKNOWN_PRESENCE
  }

  /** Forget a session (deleted, or its subagent finished). */
  forget(sessionID: string): void {
    this.children.delete(sessionID)
    this.lanes.forget(sessionID)
    this.sticky.delete(`session:${sessionID}`)
  }

  private async mainBusy(origin: string): Promise<boolean> {
    if (!this.opts.slotBusy) return true
    try {
      return await this.opts.slotBusy(origin, 0)
    } catch {
      return true
    }
  }

  private async slots(origin: string): Promise<number> {
    const cached = this.slotCounts.get(origin)
    if (cached && this.now() - cached.at < this.ttl) return cached.n
    let n = 1
    try {
      const value = await this.opts.totalSlots(origin)
      if (Number.isInteger(value) && value >= 1) n = value
    } catch {
      // Unknown slot count: do not pin. Cached for the TTL so a down server is
      // not probed on every request.
    }
    this.slotCounts.set(origin, { n, at: this.now() })
    return n
  }

  async isChild(sessionID: string): Promise<boolean> {
    const known = this.children.get(sessionID)
    if (known !== undefined) return known
    let child = false
    try {
      child = Boolean(await this.opts.parentOf(sessionID))
    } catch {
      // Unknown: treat as root. A misrouted subagent costs one main-lane
      // re-prefill, the pre-ADR-025 behaviour; a misrouted root would lose its lane.
      return false
    }
    this.children.set(sessionID, child)
    return child
  }

  /** Sticky side slot for `key`; a new key takes the least recently used side slot. */
  private side(key: string, n: number): number {
    let slot = this.sticky.get(key)
    if (slot === undefined || slot < 1 || slot >= n) {
      slot = 1
      let oldest = Infinity
      for (let s = 1; s < n; s++) {
        const used = this.lastUse.get(s) ?? -1
        if (used < oldest) {
          oldest = used
          slot = s
        }
      }
      this.sticky.set(key, slot)
    }
    this.lastUse.set(slot, this.now())
    return slot
  }
}

/** GET {origin}/props and read total_slots. */
export async function fetchTotalSlots(origin: string, headers: Record<string, string> = {}): Promise<number> {
  const response = await fetch(`${origin}/props`, { headers, signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error(`/props returned ${response.status}`)
  const props = (await response.json()) as { total_slots?: unknown }
  const n = Number(props.total_slots)
  if (!Number.isInteger(n) || n < 1) throw new Error("/props has no total_slots")
  return n
}

/** GET {origin}/slots and report whether `slot` is processing. */
export async function fetchSlotBusy(origin: string, slot: number, headers: Record<string, string> = {}): Promise<boolean> {
  const response = await fetch(`${origin}/slots`, { headers, signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error(`/slots returned ${response.status}`)
  const slots = (await response.json()) as Array<{ id?: unknown; is_processing?: unknown }>
  const entry = Array.isArray(slots) ? slots.find((s) => s?.id === slot) : undefined
  if (!entry) throw new Error(`/slots has no slot ${slot}`)
  return entry.is_processing === true
}
