import test from "node:test"
import assert from "node:assert/strict"
import {
  classifyTask,
  countToolRounds,
  countToolRoundsInTurn,
  currentTurn,
  hasToolResultInTurn,
  hasToolResult,
  higherPolicy,
  budgetFor,
  policyForMode,
  POLICIES,
  effortOverride,
} from "./reasoning-policy.ts"

test("only definitional trivia is FAST", () => {
  for (const text of [
    "hi",
    "Thanks!",
    "ok",
    "got it",
    "who are you?",
    "what did you just do?",
    "how many files did you edit?",
  ]) {
    assert.equal(classifyTask(text).mode, "FAST", text)
  }
})

test("anything with work content is L0, even when short", () => {
  for (const text of [
    "fix the bug",
    "add a test for parse()",
    "go on",
    "update README",
    "remove the unused import in src/app.ts",
    "what time is it?",
    "design a migration plan for the auth service",
    "why does the test fail intermittently?",
  ]) {
    assert.equal(classifyTask(text).mode, "L0", text)
  }
})

test("L1 needs a named depth cue or structure", () => {
  for (const text of [
    "think through this race condition",
    "reason step by step about the parser",
    "why is this wrong?",
    "is this correct?",
    "please do a security review of the auth flow",
    "write a postmortem for the outage",
    "find the root cause of the deadlock",
    "audit this endpoint for security issues",
  ]) {
    assert.equal(classifyTask(text).mode, "L1", text)
  }
})

test("substantial task categories start at L1", () => {
  for (const text of [
    "investigate why the cache misses on restart",
    "research the options for streaming parsers",
    "rename this helper across the codebase",
    "migrate from jest to vitest",
    "there is a memory leak in the worker pool",
    "fix the flaky test in ci",
  ]) {
    assert.equal(classifyTask(text).mode, "L1", text)
  }
})

test("a leading effort tag overrides every other signal", () => {
  assert.equal(classifyTask("effort:l2 rename x to y").mode, "L2")
  assert.equal(classifyTask("effort: high fix the typo").mode, "L2")
  assert.equal(classifyTask("effort:l1 hi").mode, "L1")
  assert.equal(classifyTask("effort:fast ultrathink the design").mode, "FAST")
  assert.equal(classifyTask("effort:l0 investigate the leak", { previousTurnFailed: true }).mode, "L0")
  assert.equal(effortOverride("set effort:l2 later"), undefined, "only a leading tag counts")
})

test("L2 needs an explicit max cue", () => {
  for (const text of ["ultrathink this migration", "think harder about the race", "max effort on this design"]) {
    assert.equal(classifyTask(text).mode, "L2", text)
  }
})

test("a failed previous turn escalates to L1", () => {
  assert.equal(classifyTask("try again", { previousTurnFailed: true }).mode, "L1")
  assert.equal(classifyTask("try again", { previousTurnFailed: false }).mode, "L0")
})

test("empty prompts fall back to L0", () => {
  assert.equal(classifyTask("   ").mode, "L0")
})

test("only FAST disables thinking", () => {
  assert.equal(POLICIES.FAST.thinking, false)
  assert.equal(POLICIES.FAST.reasoningControl, false)
  for (const mode of ["L0", "L1", "L2"] as const) {
    assert.equal(POLICIES[mode].thinking, true, mode)
    assert.equal(POLICIES[mode].reasoningControl, true, mode)
  }
  assert.equal(POLICIES.L0.guard.maxReasoningChars, 0)
  assert.ok(POLICIES.L1.guard.maxReasoningChars > 0)
  assert.ok(POLICIES.L2.guard.maxReasoningChars > 0)
})

test("tool results and rounds are read from the request messages", () => {
  const messages = [
    { role: "user", content: "fix it" },
    { role: "assistant", content: "" },
    { role: "tool", content: "ok", tool_call_id: "call_1" },
    { role: "tool", content: "ok", tool_call_id: "call_2" },
    { role: "tool", content: "ok", tool_call_id: "call_2" },
  ]
  assert.equal(hasToolResult(messages), true)
  assert.equal(countToolRounds(messages), 2)
  assert.equal(hasToolResult([]), false)
  assert.equal(countToolRounds([{ role: "user", content: "hi" }]), 0)
})

test("upgrades are one-way within a turn", () => {
  assert.equal(higherPolicy(POLICIES.L2, POLICIES.FAST).mode, "L2")
  assert.equal(higherPolicy(POLICIES.FAST, POLICIES.L1).mode, "L1")
  assert.equal(higherPolicy(POLICIES.L1, POLICIES.L1).mode, "L1")
})

test("policyForMode maps legacy names and falls back to L0", () => {
  assert.equal(policyForMode("DEEP").mode, "L2")
  assert.equal(policyForMode("NORMAL").mode, "L0")
  assert.equal(policyForMode("nonsense" as never).mode, "L0")
})

test("tiers are ordered and every guard cap sits above its start budget", () => {
  const order = ["L0", "L1", "L2"] as const
  for (let i = 1; i < order.length; i += 1) {
    const lower = POLICIES[order[i - 1]]
    const higher = POLICIES[order[i]]
    assert.ok(higher.startBudgetTokens! > lower.startBudgetTokens!, `${higher.mode} start`)
    assert.ok(higher.stepBudgetTokens! > lower.stepBudgetTokens!, `${higher.mode} step`)
  }
  for (const mode of order) {
    const p = POLICIES[mode]
    assert.ok(p.startBudgetTokens! > p.stepBudgetTokens!, `${mode}: start must exceed step`)
    const cap = p.guard.maxReasoningChars
    assert.ok(cap === 0 || cap >= p.startBudgetTokens! * 3, `${mode} cap ${cap} too low`)
  }
  // FAST sends no budget; L0 start/step are the documented 4K/2K, L1 12K/4K.
  assert.equal(budgetFor(POLICIES.FAST, true), undefined)
  assert.equal(budgetFor(POLICIES.L0, true), 4096)
  assert.equal(budgetFor(POLICIES.L0, false), 2048)
  assert.equal(budgetFor(POLICIES.L1, true), 12_288)
  assert.equal(budgetFor(POLICIES.L1, false), 4096)
})

test("turn helpers look only after the last user message", () => {
  const messages = [
    { role: "tool", tool_call_id: "a" },
    { role: "tool", tool_call_id: "b" },
    { role: "user", content: "next" },
    { role: "tool", tool_call_id: "c" },
  ]
  assert.equal(currentTurn(messages).length, 1)
  assert.equal(countToolRoundsInTurn(messages), 1)
  assert.equal(hasToolResultInTurn(messages), true)
  assert.equal(hasToolResultInTurn([{ role: "tool" }, { role: "user", content: "x" }]), false)
  // no user message at all: the whole list is the turn
  assert.equal(countToolRoundsInTurn([{ role: "tool", tool_call_id: "a" }, { role: "tool", tool_call_id: "b" }]), 2)
})
