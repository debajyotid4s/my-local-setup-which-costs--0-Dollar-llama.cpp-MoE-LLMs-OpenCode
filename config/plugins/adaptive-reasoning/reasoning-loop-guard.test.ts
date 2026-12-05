import test from "node:test"
import assert from "node:assert/strict"
import { ReasoningLoopGuard, ToolLoopGuard, stable } from "./reasoning-loop-guard.ts"
import type { GuardLimits } from "./reasoning-policy.ts"

const LIMITS: GuardLimits = {
  maxReasoningChars: 0,
  repeatMinLength: 96,
  repeatCount: 3,
  repeatWindow: 2000,
}

function block(): string {
  return Array.from({ length: 96 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
}

test("unique reasoning does not trigger", () => {
  const guard = new ReasoningLoopGuard(LIMITS)
  guard.push("I will read the failing test first, then trace where the fixture is built.")
  guard.push("The stack trace points at parse(), which returns early on an empty token list.")
  assert.equal(guard.push("Next I will check the caller in src/app.ts."), null)
})

test("a repeated block triggers once", () => {
  const guard = new ReasoningLoopGuard(LIMITS)
  const text = block()
  let trigger = null
  for (let i = 0; i < 4 && !trigger; i += 1) trigger = guard.push(text)
  assert.ok(trigger, "expected a repetition trigger")
  assert.equal(trigger.type, "reasoning_repetition")
  assert.equal(guard.push(text), null, "the guard reports at most once")
})

test("a repeated line triggers", () => {
  const guard = new ReasoningLoopGuard(LIMITS)
  const line = "Let me reconsider whether the fixture is actually built before the test runs."
  let trigger = null
  for (let i = 0; i < 3 && !trigger; i += 1) trigger = guard.push(`${line}\n`)
  assert.ok(trigger)
  assert.match(trigger.detail, /line repeated/)
})

test("the safety cap triggers independent of repetition", () => {
  const guard = new ReasoningLoopGuard({
    ...LIMITS,
    repeatMinLength: 0,
    repeatCount: 0,
    maxReasoningChars: 500,
  })
  const trigger = guard.push("a".repeat(499))
  assert.equal(trigger, null)
  const capped = guard.push("b")
  assert.ok(capped && capped.type === "reasoning_length" && capped.chars === 500)
})

test("a disabled guard never triggers", () => {
  const guard = new ReasoningLoopGuard({
    maxReasoningChars: 0,
    repeatMinLength: 0,
    repeatCount: 0,
    repeatWindow: 0,
  })
  assert.equal(guard.push("x".repeat(10_000)), null)
})

test("tool guard reports consecutive identical calls", () => {
  const guard = new ToolLoopGuard(3)
  assert.equal(guard.record("bash", { command: "go test ./..." }), null)
  assert.equal(guard.record("bash", { command: "go test ./..." }), null)
  const trigger = guard.record("bash", { command: "go test ./..." })
  assert.ok(trigger)
  assert.equal(trigger.type, "tool_repetition")
  assert.equal(trigger.count, 3)
  assert.equal(guard.record("bash", { command: "go test ./..." }), null, "reported once per streak")
  assert.equal(guard.record("bash", { command: "go test ./..." }), null)
})

test("tool guard resets the streak on a different call", () => {
  const guard = new ToolLoopGuard(2)
  assert.equal(guard.record("bash", { command: "ls" }), null)
  assert.equal(guard.record("read", { path: "a.ts" }), null)
  assert.equal(guard.record("read", { path: "a.ts" })?.count, 2)
})

test("stable() ignores key order", () => {
  assert.equal(stable({ a: 1, b: { c: 2, d: 3 } }), stable({ b: { d: 3, c: 2 }, a: 1 }))
})
