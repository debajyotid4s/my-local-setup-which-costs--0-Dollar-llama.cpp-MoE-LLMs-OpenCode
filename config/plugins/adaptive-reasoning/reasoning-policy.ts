// Pure task category classifier for the adaptive-reasoning plugin.
//
// It does NOT estimate difficulty. Difficulty is a property of the work, not
// of the prompt text: "fix the race condition" can be one line or fifteen tool
// rounds. At t=0 only the category is knowable; depth is observed at runtime
// by the two upgrade gates in adaptive-reasoning.ts.
//
// FAST   definitional trivia with no plausible tool use
// L0     default for everything with real work content (start 4K, step 2K)
// L1     named depth cue, structure, substantial task category, or the runtime
//        failure gate (12K / 4K)
// L2     explicit "ultrathink" / "think harder" / max cue (32K / 10K)
// Ambiguity falls back to L0. Round count is not a difficulty signal (ADR-023).
// A leading `effort:<fast|l0|l1|l2>` tag (the /quick, /think, /deep commands) is a
// deterministic override and beats every other signal (ADR-024).
//
// No OpenCode imports: tests load this file directly with tsx.

export type ReasoningMode = "FAST" | "L0" | "L1" | "L2"

export interface GuardLimits {
  /** Safety cap on reasoning characters per request; 0 disables the cap. */
  maxReasoningChars: number
  /** Length of the repeating block that counts as stagnation; 0 disables. */
  repeatMinLength: number
  /** Occurrences of that block inside the tail window that trigger a stop. */
  repeatCount: number
  /** Tail characters scanned for repetition. */
  repeatWindow: number
}

export interface ReasoningPolicy {
  mode: ReasoningMode
  /** Sent to llama.cpp as chat_template_kwargs.enable_thinking. */
  thinking: boolean
  /** Send reasoning_control: true so the control endpoint can end reasoning. */
  reasoningControl: boolean
  guard: GuardLimits
  reason: string
  /** FAST: thinking stays enabled in the template (the flag is part of the cached prefix)
   *  and the budget is 0, so thinking ends at once (ADR-026). */
  reasoningEffortNone?: boolean
  /** First request of a turn (no tool result yet). */
  startBudgetTokens?: number
  /** Continuation step (at least one tool result in the current turn). */
  stepBudgetTokens?: number
}

const NO_GUARD: GuardLimits = {
  maxReasoningChars: 0,
  repeatMinLength: 0,
  repeatCount: 0,
  repeatWindow: 0,
}

const L0_GUARD: GuardLimits = {
  maxReasoningChars: 0,
  repeatMinLength: 160,
  repeatCount: 4,
  repeatWindow: 2400,
}

const L1_GUARD: GuardLimits = {
  // Above the 12,288-token start budget (~49k characters at 4 chars/token).
  maxReasoningChars: 56_000,
  repeatMinLength: 128,
  repeatCount: 3,
  repeatWindow: 2000,
}

const L2_GUARD: GuardLimits = {
  // Above the 32,768-token start budget (~130k characters). The token budget is
  // the real ceiling; this only stops a runaway before the budget is reached.
  maxReasoningChars: 120_000,
  repeatMinLength: 96,
  repeatCount: 3,
  repeatWindow: 2000,
}

// Tier matrix (ADR-023). The start budget is for the first request of a turn;
// continuation steps get a smaller ceiling because the history is warm and the
// step should decide, not re-deliberate.
export const POLICIES: Record<ReasoningMode, ReasoningPolicy> = {
  FAST: {
    mode: "FAST",
    thinking: false,
    reasoningControl: false,
    guard: NO_GUARD,
    reason: "definitional trivia, no tool use",
    reasoningEffortNone: true,
  },
  L0: {
    mode: "L0",
    thinking: true,
    reasoningControl: true,
    guard: L0_GUARD,
    reason: "default tier for work content",
    startBudgetTokens: 4096,
    stepBudgetTokens: 2048,
  },
  L1: {
    mode: "L1",
    thinking: true,
    reasoningControl: true,
    guard: L1_GUARD,
    reason: "named depth cue, structure, substantial category, or failure gate",
    startBudgetTokens: 12_288,
    stepBudgetTokens: 4096,
  },
  L2: {
    mode: "L2",
    thinking: true,
    reasoningControl: true,
    guard: L2_GUARD,
    reason: "ultrathink / think harder / max cue",
    startBudgetTokens: 32_768,
    stepBudgetTokens: 10_240,
  },
}

// Conversational trivia: greetings, acknowledgements, and questions about the
// agent itself. Deliberately small; anything else is NORMAL.
const TRIVIAL =
  /^(?:hi|hello|hey|yo|thanks|thank you|thx|ok|okay|k|cool|nice|great|sure|yes|no|nope|got it|sounds good|good morning|good night)\b[!. ]*$/

const AGENT_META =
  /^(?:who are you|what are you|what model are you|what can you do|how are you|are you there|what did you just do|how many files did you edit|what did you change)\b/i

// Any plausible action excludes FAST, even if the sentence looks conversational.
const WORK =
  /\b(?:fix|debug|test|tests|implement|write|edit|change|update|add|remove|delete|create|refactor|run|check|read|open|find|search|build|install|commit|merge|repo|file|directory|function|class|api|error|bug)\b|```|`[^`]+`|\b[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|java|kt|sh|bash|json|ya?ml|toml|md)\b/i

// L2 requires an explicit "max" cue. No "this looks complex" heuristics.
const L2_CUE =
  /\b(?:ultrathink|think harder|think really hard|max(?:imum)? (?:effort|thinking))\b/i

// L1: a named depth cue or a named structure. It applies to the turn start;
// continuation steps then use L1's smaller step budget.
const L1_CUE =
  /\b(?:think hard|think deeply|think through|think carefully|reason step by step|review this|audit this|is this correct|why (?:is|was) (?:this|it) wrong|double.?check)\b/i

const L1_STRUCTURE =
  /\b(?:architecture|multi-system|cross-system|security review|security audit|correctness review|design review|postmortem|root cause)\b/i

// Task categories that are substantial by kind, not by wording: investigation,
// research, cross-file change, concurrency and performance faults. Kept narrow:
// ADR-022 measured the latency cost of over-firing an upgrade.
const L1_CATEGORY =
  /\b(?:investigate|research|compare (?:the )?(?:approaches|options|libraries)|trade-?offs?|across (?:the )?(?:codebase|repo|repository|files|modules)|multi-?file|migrat(?:e|ion) (?:from|to)|race condition|deadlock|memory leak|flaky test|performance regression)\b/i

// Deterministic override written by /quick, /think, /deep (config/commands/).
const EFFORT_TAG = /^\s*effort\s*[:=]\s*(fast|l0|l1|l2|low|medium|high|max)\b/i
const EFFORT_ALIAS: Record<string, ReasoningMode> = {
  fast: "FAST", l0: "L0", low: "L0", l1: "L1", medium: "L1", l2: "L2", high: "L2", max: "L2",
}

/** The explicit effort tag at the start of a prompt, if any. */
export function effortOverride(text: string): ReasoningMode | undefined {
  const match = EFFORT_TAG.exec(text ?? "")
  return match ? EFFORT_ALIAS[match[1].toLowerCase()] : undefined
}

export function policyForMode(mode: ReasoningMode | string): ReasoningPolicy {
  const key = String(mode ?? "").toUpperCase()
  // Legacy names stay accepted for ADAPTIVE_REASONING_DEFAULT_MODE.
  if (key === "NORMAL") return POLICIES.L0
  if (key === "DEEP") return POLICIES.L2
  return POLICIES[key as ReasoningMode] ?? POLICIES.L0
}

/** The budget for this request: start of turn vs continuation step. */
export function budgetFor(policy: ReasoningPolicy, firstRequest: boolean): number | undefined {
  if (policy.reasoningEffortNone) return undefined
  return firstRequest ? policy.startBudgetTokens : policy.stepBudgetTokens
}

export interface ClassifyOptions {
  /** Set when the previous turn ended in an error or a test failure. */
  previousTurnFailed?: boolean
}

export function classifyTask(text: string, options: ClassifyOptions = {}): ReasoningPolicy {
  const trimmed = (text ?? "").trim()
  if (!trimmed) return POLICIES.L0

  const override = effortOverride(trimmed)
  if (override) return POLICIES[override]

  const compact = trimmed.toLowerCase().replace(/\s+/g, " ")

  if (options.previousTurnFailed === true) return POLICIES.L1
  if (L2_CUE.test(compact)) return POLICIES.L2
  if (L1_CUE.test(compact) || L1_STRUCTURE.test(compact) || L1_CATEGORY.test(compact)) return POLICIES.L1

  // Agent meta-questions may contain words like "files" or "edit" but ask for
  // no work; they are retrospective and need no tool.
  if (AGENT_META.test(compact) || (!WORK.test(trimmed) && TRIVIAL.test(compact))) {
    return POLICIES.FAST
  }

  return POLICIES.L0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A tool result message is the unambiguous marker that a FAST contract broke. */
export function hasToolResult(messages: readonly unknown[]): boolean {
  return messages.some((message) => isRecord(message) && message.role === "tool")
}

/** Distinct tool call/result pairs, identified by the result's tool_call_id. */
export function countToolRounds(messages: readonly unknown[]): number {
  const ids = new Set<string>()
  let results = 0
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "tool") continue
    results += 1
    if (typeof message.tool_call_id === "string") ids.add(message.tool_call_id)
  }
  return ids.size > 0 ? ids.size : results
}

/**
 * The messages of the CURRENT turn: everything after the last user message.
 * A request body carries the whole conversation, so counting tool results over all of
 * it (as the gates did before) promoted every long session to DEEP permanently and made
 * FAST impossible after the first tool call. When there is no user message the whole
 * list is the turn.
 */
export function currentTurn(messages: readonly unknown[]): readonly unknown[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (isRecord(message) && message.role === "user") return messages.slice(i + 1)
  }
  return messages
}

export function hasToolResultInTurn(messages: readonly unknown[]): boolean {
  return hasToolResult(currentTurn(messages))
}

export function countToolRoundsInTurn(messages: readonly unknown[]): number {
  return countToolRounds(currentTurn(messages))
}

const RANK: Record<ReasoningMode, number> = { FAST: 0, L0: 1, L1: 2, L2: 3 }

/**
 * Upgrades are one-way WITHIN a turn: a gate never returns to a lower mode. A new user
 * prompt is classified afresh (see the prompt hook), so a session does not stay DEEP
 * forever because of one hard task.
 */
export function higherPolicy(current: ReasoningPolicy, incoming: ReasoningPolicy): ReasoningPolicy {
  return RANK[incoming.mode] > RANK[current.mode] ? incoming : current
}
