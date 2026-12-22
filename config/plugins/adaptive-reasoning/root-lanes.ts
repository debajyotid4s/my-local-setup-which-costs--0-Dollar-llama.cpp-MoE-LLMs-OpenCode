// Root-session lanes (ADR-029, ADR-030): who gets slot 0.
//
// Slot 0 is leased to one PROJECT: the first open project the user works in after
// llama-server starts. While it is busy, everything else runs on a side slot. Once
// it is idle (turn over, or waiting for the user's answer) the next open project to
// start a turn takes over; if nobody asks, nothing moves. Closing the project or
// restarting the server also ends the lease. Sessions of closed projects that
// OpenCode resumes by itself always stay on a side slot.
//
// Inside the leased project one session owns slot 0, by the same busy/idle rule.
//
// OpenCode loads one plugin instance per project directory, all in one process, so
// the registry lives on globalThis (sharedRootLanes).

import type { Presence } from "./project-presence.ts"

/** An active owner session that has sent nothing for this long is treated as gone. */
const STALE_MS = 45 * 60_000
/** Quiet time after which a project whose client cannot be detected counts as closed. */
const QUIET_MS = 10 * 60_000
/** Covers the gap between a user prompt and that session's first request. */
const GRACE_MS = 60_000
/** Pool cells kept free for output and for growth between two requests. */
const RESERVE_TOKENS = 16_384
/** LLM_CTX + LLM_SIDE_CTX, the launcher's default unified pool. */
export const DEFAULT_POOL_TOKENS = 393_216

interface Entry {
  slot?: number
  active: boolean
  lastUse: number
  tokens: number
  /** Requests since the turn started; a session only changes lane at 0. */
  requests: number
}

interface Lease {
  project: string
  /** A user prompt confirmed it. An auto-resumed session only holds it provisionally. */
  touched: boolean
  /** A client was seen in the project, so its absence means "closed". */
  seenOpen: boolean
  lastUse: number
  server?: string
}

export interface Placement {
  slot: number
  reason: string
}

export class RootLanes {
  private lease: Lease | undefined
  private owner: string | undefined
  private readonly entries = new Map<string, Entry>()

  /** The user sent a prompt in `project`: it takes slot 0 unless another project was first. */
  touch(project: string, now: number, presence: Presence): void {
    this.refresh(now, presence)
    if (this.lease && this.lease.project !== project && this.lease.touched) return
    if (this.lease?.project !== project) this.grant(project, now, presence)
    this.lease!.touched = true
  }

  /** Lane for a primary or compaction request of a root session. */
  place(input: {
    sessionID: string
    project: string
    slots: number
    now: number
    tokens: number
    poolTokens: number
    presence: Presence
    pickSide: () => number
  }): Placement {
    const { sessionID, project, slots, now, presence } = input
    const entry = this.entry(sessionID, now)
    const turnStart = entry.requests === 0
    entry.active = true
    entry.lastUse = now
    entry.tokens = input.tokens
    entry.requests += 1

    this.refresh(now, presence)
    const onSide = entry.slot !== undefined && entry.slot > 0 && entry.slot < slots
    // Moving costs one full prefill, so a side session only moves at a turn start.
    const mayMove = turnStart || !onSide
    const available = !this.lease || (this.lease.project !== project && mayMove && this.idle(now))
    if (available && presence.open(project) !== false) this.grant(project, now, presence)
    const leased = this.lease?.project === project
    if (leased) this.lease!.lastUse = now
    if (leased && this.owner === sessionID) return this.claim(sessionID, entry)

    const owner = this.owner === undefined ? undefined : this.entries.get(this.owner)
    const ownerBusy = owner !== undefined && owner.active && now - owner.lastUse < STALE_MS
    const reason = leased ? "second root" : "other project"

    if (leased && !ownerBusy && mayMove) return this.claim(sessionID, entry)
    // Two running contexts must fit the unified pool; otherwise queue on slot 0.
    if (ownerBusy && owner.tokens + input.tokens + RESERVE_TOKENS > input.poolTokens) {
      entry.slot = undefined
      return { slot: 0, reason: `${reason}, pool too small to share` }
    }
    if (!onSide) entry.slot = input.pickSide()
    return { slot: entry.slot!, reason }
  }

  /** Side slot this root session currently runs on, if any. */
  sideSlot(sessionID: string, slots: number): number | undefined {
    const slot = this.entries.get(sessionID)?.slot
    return slot !== undefined && slot > 0 && slot < slots ? slot : undefined
  }

  /** True when slot 0 is reserved for another project or holds another session's cache. */
  reservedFrom(sessionID: string, project: string): boolean {
    if (this.lease && this.lease.project !== project) return true
    return this.owner !== undefined && this.owner !== sessionID
  }

  turnStarted(sessionID: string): void {
    const entry = this.entries.get(sessionID)
    if (!entry) return
    entry.requests = 0
    entry.active = true
  }

  /** The turn is over, or it waits for the user. The next request marks it active again. */
  turnEnded(sessionID: string): void {
    const entry = this.entries.get(sessionID)
    if (entry) entry.active = false
  }

  forget(sessionID: string): void {
    this.entries.delete(sessionID)
    if (this.owner === sessionID) this.owner = undefined
  }

  /** True when nothing is running in the leased project's own lane. */
  private idle(now: number): boolean {
    const owner = this.owner === undefined ? undefined : this.entries.get(this.owner)
    if (!owner) return now - this.lease!.lastUse >= GRACE_MS
    return !owner.active || now - owner.lastUse >= STALE_MS
  }

  /** Drop the lease when its project was closed or llama-server restarted. */
  private refresh(now: number, presence: Presence): void {
    const lease = this.lease
    if (!lease) return
    const open = presence.open(lease.project)
    if (open) lease.seenOpen = true
    const restarted = lease.server !== undefined && presence.server !== undefined && lease.server !== presence.server
    lease.server ??= presence.server
    const closed = !open && ((open === false && lease.seenOpen) || now - lease.lastUse >= QUIET_MS)
    if (!restarted && !closed) return
    this.lease = undefined
    this.dropOwner()
  }

  private grant(project: string, now: number, presence: Presence): void {
    this.dropOwner()
    const seenOpen = presence.open(project) === true
    this.lease = { project, touched: false, seenOpen, lastUse: now, server: presence.server }
  }

  private dropOwner(): void {
    const previous = this.owner === undefined ? undefined : this.entries.get(this.owner)
    if (previous) previous.slot = undefined
    this.owner = undefined
  }

  private claim(sessionID: string, entry: Entry): Placement {
    if (this.owner !== sessionID) this.dropOwner()
    this.owner = sessionID
    entry.slot = 0
    return { slot: 0, reason: "root" }
  }

  private entry(sessionID: string, now: number): Entry {
    let entry = this.entries.get(sessionID)
    if (!entry) {
      entry = { active: false, lastUse: now, tokens: 0, requests: 0 }
      this.entries.set(sessionID, entry)
    }
    return entry
  }
}

/** The one registry shared by every plugin instance in this process. */
export function sharedRootLanes(): RootLanes {
  const key = Symbol.for("qwen-v100.root-lanes.v2")
  const store = globalThis as unknown as Record<symbol, RootLanes | undefined>
  return (store[key] ??= new RootLanes())
}
