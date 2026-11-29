// Repetition detection for reasoning text and tool calls.
//
// Pure module: no OpenCode imports, tests run it directly with tsx.
// Reasoning loops are cut off through llama.cpp's control endpoint; tool loops
// are only reported, because the tool loop belongs to the agent executor, not
// to the token stream.

import type { GuardLimits } from "./reasoning-policy.ts"

export type LoopTrigger =
  | { type: "reasoning_length"; chars: number }
  | { type: "reasoning_repetition"; detail: string }

export type ToolTrigger = {
  type: "tool_repetition"
  tool: string
  count: number
  detail: string
}

const MAX_TAIL = 65_536
/** Scan the repetition window at most once per this many characters. */
const CHECK_EVERY = 32

export class ReasoningLoopGuard {
  private tail = ""
  private characters = 0
  private checkedAt = 0
  private fired = false

  constructor(private readonly limits: GuardLimits) {}

  get length(): number {
    return this.characters
  }

  /** Feed a reasoning delta; returns a trigger at most once. */
  push(delta: string): LoopTrigger | null {
    if (this.fired || !delta) return null

    this.characters += delta.length
    this.tail = (this.tail + delta).slice(-MAX_TAIL)

    const { maxReasoningChars, repeatMinLength, repeatCount, repeatWindow } = this.limits

    if (maxReasoningChars > 0 && this.characters >= maxReasoningChars) {
      return this.fire({ type: "reasoning_length", chars: this.characters })
    }

    if (repeatMinLength <= 0 || repeatCount <= 1 || repeatWindow < repeatMinLength) return null
    if (this.tail.length < repeatMinLength) return null

    // Checking every push would scan the window thousands of times per answer.
    if (this.characters - this.checkedAt < CHECK_EVERY) return null
    this.checkedAt = this.characters

    const window = this.tail.slice(-repeatWindow)

    const line = this.repeatedLine(window, repeatCount)
    if (line) {
      return this.fire({
        type: "reasoning_repetition",
        detail: `line repeated ${repeatCount}+ times: ${line.slice(0, 80)}`,
      })
    }

    const block = window.slice(-repeatMinLength)
    let count = 0
    let from = 0
    for (;;) {
      const at = window.indexOf(block, from)
      if (at < 0) break
      count += 1
      from = at + 1
    }
    if (count >= repeatCount) {
      return this.fire({
        type: "reasoning_repetition",
        detail: `block of ${repeatMinLength} chars repeated ${count} times`,
      })
    }

    return null
  }

  private repeatedLine(window: string, count: number): string | null {
    const seen = new Map<string, number>()
    for (const raw of window.split("\n")) {
      const line = raw.trim()
      if (line.length < 40) continue
      const next = (seen.get(line) ?? 0) + 1
      if (next >= count) return line
      seen.set(line, next)
    }
    return null
  }

  private fire(trigger: LoopTrigger): LoopTrigger {
    this.fired = true
    return trigger
  }
}

export class ToolLoopGuard {
  private lastKey = ""
  private streak = 0
  private reported = false

  constructor(private readonly repeatCount = 3) {}

  reset(): void {
    this.lastKey = ""
    this.streak = 0
    this.reported = false
  }

  /** Feed a completed tool call; reports once per consecutive streak. */
  record(name: string, input: unknown): ToolTrigger | null {
    const key = `${name}:${stable(input).slice(0, 4096)}`

    if (key === this.lastKey) this.streak += 1
    else {
      this.lastKey = key
      this.streak = 1
      this.reported = false
    }

    if (this.repeatCount <= 1 || this.streak < this.repeatCount) return null
    if (this.reported) return null
    this.reported = true

    return {
      type: "tool_repetition",
      tool: name,
      count: this.streak,
      detail: stable(input).slice(0, 120),
    }
  }
}

/** JSON with sorted object keys, so equal inputs compare equal. */
export function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`
}
