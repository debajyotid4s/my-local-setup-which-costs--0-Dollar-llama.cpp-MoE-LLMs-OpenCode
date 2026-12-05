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
  policyForMode,
  POLICIES,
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

test("anything with work content is NORMAL, even when short", () => {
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
    assert.equal(classifyTask(text).mode, "NORMAL", text)
  }
})

test("DEEP needs a named positive signal", () => {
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
    assert.equal(classifyTask(text).mode, "DEEP", text)
  }
})

test("a failed previous turn is a DEEP signal", () => {
  assert.equal(classifyTask("try again", { previousTurnFailed: true }).mode, "DEEP")
  assert.equal(classifyTask("try again", { previousTurnFailed: false }).mode, "NORMAL")
})

test("empty prompts fall back to NORMAL", () => {
  assert.equal(classifyTask("   ").mode, "NORMAL")
})

test("only FAST disables thinking", () => {
  assert.equal(POLICIES.FAST.thinking, false)
  assert.equal(POLICIES.FAST.reasoningControl, false)
  assert.equal(POLICIES.NORMAL.thinking, true)
  assert.equal(POLICIES.DEEP.thinking, true)
  assert.ok(POLICIES.DEEP.guard.maxReasoningChars > 0)
  assert.equal(POLICIES.NORMAL.guard.maxReasoningChars, 0)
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

test("upgrades are one-way for the session", () => {
  assert.equal(higherPolicy(POLICIES.DEEP, POLICIES.FAST).mode, "DEEP")
  assert.equal(higherPolicy(POLICIES.FAST, POLICIES.NORMAL).mode, "NORMAL")
})

test("policyForMode falls back to NORMAL", () => {
  assert.equal(policyForMode("DEEP").mode, "DEEP")
  assert.equal(policyForMode("nonsense" as never).mode, "NORMAL")
})

test("DEEP can never reason less than NORMAL (character cap vs token budget)", () => {
  // ~4 characters per token is the ratio the old 24k cap silently broke: it cut DEEP at
  // ~6k tokens while NORMAL was allowed 8192.
  const normalChars = POLICIES.NORMAL.budgetTokens! * 3
  const cap = POLICIES.DEEP.guard.maxReasoningChars
  assert.ok(cap === 0 || cap >= normalChars, `DEEP cap ${cap} < NORMAL allowance ${normalChars}`)
  assert.ok(POLICIES.DEEP.budgetTokens! > POLICIES.NORMAL.budgetTokens!)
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
