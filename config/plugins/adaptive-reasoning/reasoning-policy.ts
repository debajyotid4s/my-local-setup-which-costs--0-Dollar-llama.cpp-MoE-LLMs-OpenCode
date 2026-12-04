// Pure task category classifier for the adaptive-reasoning plugin.
//
// It does NOT estimate difficulty. Difficulty is a property of the work, not
// of the prompt text: "fix the race condition" can be one line or fifteen tool
// rounds. At t=0 only the category is knowable; depth is observed at runtime
// by the two upgrade gates in adaptive-reasoning.ts.
//
// FAST   definitional trivia with no plausible tool use
// NORMAL default for everything with real work content
// DEEP   only a named positive signal (user cue, task structure, or a failed
//        previous turn). Ambiguity falls back to NORMAL.
//
// No OpenCode imports: tests load this file directly with tsx.

export type ReasoningMode = "FAST" | "NORMAL" | "DEEP"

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
  /** FAST: send reasoning_effort: none instead of the template switch. */
  reasoningEffortNone?: boolean
  /** NORMAL/DEEP: per-request safety budget in tokens. */
  budgetTokens?: number
}

const NO_GUARD: GuardLimits = {
  maxReasoningChars: 0,
  repeatMinLength: 0,
  repeatCount: 0,
  repeatWindow: 0,
}

const NORMAL_GUARD: GuardLimits = {
  maxReasoningChars: 0,
  repeatMinLength: 160,
  repeatCount: 4,
  repeatWindow: 2400,
}

const DEEP_GUARD: GuardLimits = {
  // A safety limit, not an effort level. It must sit ABOVE what the token budget
  // can produce (32768 tokens is roughly 130k characters), otherwise the guard
  // silently turns DEEP into something shallower than NORMAL (8192 tokens, no
  // character cap). 120k characters keeps DEEP >= NORMAL for every tokenizer ratio
  // seen on this model; the token budget remains the real ceiling.
  maxReasoningChars: 120_000,
  repeatMinLength: 96,
  repeatCount: 3,
  repeatWindow: 2000,
}

export const POLICIES: Record<ReasoningMode, ReasoningPolicy> = {
  FAST: {
    mode: "FAST",
    thinking: false,
    reasoningControl: false,
    guard: NO_GUARD,
    reason: "definitional trivia, no tool use",
    reasoningEffortNone: true,
  },
  NORMAL: {
    mode: "NORMAL",
    thinking: true,
    reasoningControl: true,
    guard: NORMAL_GUARD,
    reason: "default policy for work content",
    budgetTokens: 8192,
  },
  DEEP: {
    mode: "DEEP",
    thinking: true,
    reasoningControl: true,
    guard: DEEP_GUARD,
    reason: "explicit reasoning cue or prior turn failure",
    // DEEP may use the full 32K output cap.
    budgetTokens: 32768,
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

// DEEP requires a named signal. No "this looks complex" heuristics.
const DEEP_CUE =
  /\b(?:think (?:through|about|carefully|step by step)|reason step by step|why is this wrong|is this correct|are you sure|double.?check|review this|audit this)\b/i

const DEEP_STRUCTURE =
  /\b(?:architecture|multi-system|cross-system|security review|security audit|correctness review|design review|postmortem|root cause)\b/i

export function policyForMode(mode: ReasoningMode): ReasoningPolicy {
  return POLICIES[mode] ?? POLICIES.NORMAL
}

export interface ClassifyOptions {
  /** Set when the previous turn ended in an error or a test failure. */
  previousTurnFailed?: boolean
}

export function classifyTask(text: string, options: ClassifyOptions = {}): ReasoningPolicy {
  const trimmed = (text ?? "").trim()
  if (!trimmed) return POLICIES.NORMAL

  const compact = trimmed.toLowerCase().replace(/\s+/g, " ")

  if (options.previousTurnFailed === true) return POLICIES.DEEP
  if (DEEP_CUE.test(compact) || DEEP_STRUCTURE.test(compact)) return POLICIES.DEEP

  // Agent meta-questions may contain words like "files" or "edit" but ask for
  // no work; they are retrospective and need no tool.
  if (AGENT_META.test(compact) || (!WORK.test(trimmed) && TRIVIAL.test(compact))) {
    return POLICIES.FAST
  }

  return POLICIES.NORMAL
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

const RANK: Record<ReasoningMode, number> = { FAST: 0, NORMAL: 1, DEEP: 2 }

/**
 * Upgrades are one-way WITHIN a turn: a gate never returns to a lower mode. A new user
 * prompt is classified afresh (see the prompt hook), so a session does not stay DEEP
 * forever because of one hard task.
 */
export function higherPolicy(current: ReasoningPolicy, incoming: ReasoningPolicy): ReasoningPolicy {
  return RANK[incoming.mode] > RANK[current.mode] ? incoming : current
}
