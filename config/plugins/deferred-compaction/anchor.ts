// Context anchor (ADR-026): keep the session's goal and the user's words true across
// a long context and across compactions.
//
// Two failure modes this addresses:
//   1. Drift as the context grows. At 150K+ tokens the first user message sits far up
//      the window and a local model loses it ("lost in the middle").
//   2. Summary-of-summary decay. OpenCode compacts iteratively ("update the existing
//      checkpoint"), so every compaction re-summarizes the previous summary. Requests
//      and paths get paraphrased, then dropped, and hypotheses from reasoning turn
//      into "facts".
//
// The anchor is deterministic: it never asks the model to remember anything.
//   - A ledger records the original goal and every user request verbatim, plus the
//     files the agent changed, from the raw hooks. It is persisted per session.
//   - After a compaction the ledger is appended to the checkpoint message. Where the
//     summary and the ledger disagree, the ledger wins, and it says so.
//   - Every `strideTokens` of context a goal reminder is appended to the first user or
//     tool message past the boundary, like Claude Code's <system-reminder>.
//
// Prefix-cache safety: llama.cpp reuses the KV cache only for an identical prefix.
// Every injection is a pure function of the messages BEFORE it (and of a ledger
// snapshot frozen per checkpoint), so request N+1 renders the old messages byte for
// byte the same as request N. Nothing is added to the system prompt and no message is
// inserted; text is appended to messages that already exist.

export interface Ledger {
  goal?: string
  requests: string[]
  files: string[]
  /** Frozen ledger text per checkpoint message ID. Never rewritten once set. */
  checkpoints: Record<string, string>
}

export interface AnchorOptions {
  /** Append a goal reminder every this many (estimated) tokens. 0 disables. */
  strideTokens: number
  /** Where the full ledger is kept, named in the rendered text. */
  ledgerPath?: string
}

export const LEDGER_TAG = "<task-ledger>"
export const REMINDER_TAG = "<system-reminder data-anchor>"
const CHECKPOINT = "<conversation-checkpoint>"
const SYSTEM_UPDATE = "<system-update>"
const GOAL_CHARS = 2000
const REQUEST_CHARS = 500
const LATEST_CHARS = 1000
const MAX_REQUESTS = 20
const MAX_FILES = 60
/** Tools whose calls change files. OpenCode 2.4: edit, write, patch; older names too. */
const EDIT_TOOLS = /^(edit|write|patch|multiedit|apply_patch|str_replace\w*|create)$/i
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm

export function emptyLedger(): Ledger {
  return { requests: [], files: [], checkpoints: {} }
}

export function normalizeLedger(value: unknown): Ledger {
  const ledger = emptyLedger()
  if (!isRecord(value)) return ledger
  if (typeof value.goal === "string") ledger.goal = value.goal
  if (Array.isArray(value.requests)) ledger.requests = value.requests.filter((r): r is string => typeof r === "string")
  if (Array.isArray(value.files)) ledger.files = value.files.filter((f): f is string => typeof f === "string")
  if (isRecord(value.checkpoints))
    for (const [k, v] of Object.entries(value.checkpoints)) if (typeof v === "string") ledger.checkpoints[k] = v
  return ledger
}

/** Strip the leading `effort:<tier>` routing tag; it is not part of the request. */
export function requestText(prompt: string): string {
  return prompt.replace(/^\s*effort:\s*\S+\s*/i, "").trim()
}

/** Record one user prompt. Returns true when the ledger changed. */
export function recordPrompt(ledger: Ledger, prompt: string): boolean {
  const text = requestText(prompt)
  if (!text || isHarnessText(text)) return false
  if (ledger.goal === undefined) ledger.goal = clip(text, GOAL_CHARS)
  if (ledger.requests.at(-1) === text) return false
  ledger.requests.push(text)
  return true
}

/** Record the files changed by edit-type tool calls in `messages`. Returns true when new. */
export function scanFiles(ledger: Ledger, messages: readonly unknown[]): boolean {
  const known = new Set(ledger.files)
  const before = known.size
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "tool-call" || typeof part.name !== "string") continue
      if (!EDIT_TOOLS.test(part.name)) continue
      for (const path of pathsOf(part.input)) known.add(path)
    }
  }
  if (known.size === before) return false
  ledger.files = [...known]
  return true
}

/** Take the goal from the first real user message when the prompt hook never saw it. */
export function seedGoal(ledger: Ledger, messages: readonly unknown[]): boolean {
  if (ledger.goal !== undefined) return false
  for (const message of messages) {
    const text = userText(message)
    if (text === undefined || isHarnessText(text)) continue
    const request = requestText(text)
    if (!request) continue
    ledger.goal = clip(request, GOAL_CHARS)
    if (ledger.requests.length === 0) ledger.requests.push(request)
    return true
  }
  return false
}

export function renderLedger(ledger: Ledger, ledgerPath?: string): string {
  const lines = [
    LEDGER_TAG,
    "Recorded by the harness from the raw conversation, not summarized. Where the summary above disagrees with this ledger, the ledger is right.",
  ]
  if (ledger.goal) lines.push("", "Original goal (verbatim):", quote(ledger.goal))
  const later = ledger.requests.slice(ledger.requests[0] === ledger.goal ? 1 : 0)
  if (later.length > 0) {
    const shown = later.slice(-MAX_REQUESTS)
    const omitted = later.length - shown.length
    lines.push("", "User requests since, oldest first (verbatim; later ones override earlier ones):")
    if (omitted > 0) lines.push(`(${omitted} earlier requests omitted${ledgerPath ? `; full list in ${ledgerPath}` : ""})`)
    shown.forEach((r, i) => lines.push(`${omitted + i + 1}. ${clip(r, REQUEST_CHARS).replace(/\n+/g, " ")}`))
  }
  if (ledger.files.length > 0) {
    const files = ledger.files.slice(-MAX_FILES)
    lines.push("", `Files changed in this session (${ledger.files.length}): ${files.join(", ")}`)
  }
  lines.push("</task-ledger>")
  return lines.join("\n")
}

/**
 * Append the frozen ledger to the checkpoint and goal reminders at stride boundaries.
 * Mutates `messages` (replacing elements, never nested objects). Returns how many
 * messages were changed and whether a new checkpoint snapshot was frozen.
 */
export function anchorMessages(
  messages: unknown[],
  ledger: Ledger,
  options: AnchorOptions,
): { changed: number; frozen: boolean } {
  let changed = 0
  let frozen = false

  // Sizes first, from the untouched text, so positions never depend on injections.
  const sizes = messages.map((m) => estimateTokens(m))

  // 1. Checkpoint: append the ledger snapshot frozen for this checkpoint.
  const cp = messages.findIndex((m) => userText(m)?.startsWith(CHECKPOINT))
  if (cp >= 0) {
    const message = messages[cp] as Record<string, unknown>
    const key = typeof message.id === "string" ? message.id : `index:${cp}`
    let snapshot = ledger.checkpoints[key]
    if (snapshot === undefined) {
      snapshot = renderLedger(ledger, options.ledgerPath)
      ledger.checkpoints[key] = snapshot
      frozen = true
    }
    const next = appendText(message, snapshot, LEDGER_TAG)
    if (next) {
      messages[cp] = next
      changed++
    }
  }

  // 2. Goal reminders every strideTokens.
  const goal = ledger.goal ?? firstRequest(messages)
  if (!goal || options.strideTokens <= 0) return { changed, frozen }
  let cumulative = 0
  let nextBoundary = options.strideTokens
  let latest: string | undefined
  for (let i = 0; i < messages.length; i++) {
    const text = userText(messages[i])
    if (text !== undefined && !isHarnessText(text)) latest = requestText(text) || latest
    cumulative += sizes[i]
    if (cumulative < nextBoundary) continue
    if (i === cp || !appendable(messages[i])) continue
    const k = Math.floor(cumulative / options.strideTokens)
    const next = appendText(messages[i] as Record<string, unknown>, reminder(goal, latest, k * options.strideTokens), REMINDER_TAG)
    if (next) {
      messages[i] = next
      changed++
    }
    nextBoundary = (k + 1) * options.strideTokens
  }
  return { changed, frozen }
}

/** Extra rules for the compaction request; appended at the end, never to the system prompt. */
export const COMPACTION_RULES = [
  "Fidelity rules for this summary:",
  "- Record work as done only when a tool result in the history confirms it (a passing test, a command's output, a successful edit). Label anything else as unverified.",
  "- Do not carry forward hypotheses, plans, or conclusions that appear only in the assistant's reasoning.",
  "- Keep the user's original goal and every still-open user request in their exact words.",
  "- Keep failed approaches and the reason each failed, so the next agent does not retry them.",
  "- The harness keeps a verbatim <task-ledger> of user requests and changed files next to the summary. Do not copy it into the summary.",
].join("\n")

function reminder(goal: string, latest: string | undefined, atTokens: number): string {
  const lines = [
    REMINDER_TAG,
    `About ${Math.round(atTokens / 1024)}K tokens into this context. The task this session started with (verbatim):`,
    quote(goal),
  ]
  if (latest && latest !== goal && !goal.startsWith(latest)) {
    lines.push("Latest user request (verbatim):", quote(clip(latest, LATEST_CHARS)))
  }
  lines.push(
    "Keep working toward these. Facts come from tool output, not from earlier reasoning: re-check anything you have not verified.",
    "</system-reminder>",
  )
  return lines.join("\n")
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n")
}

function firstRequest(messages: readonly unknown[]): string | undefined {
  for (const m of messages) {
    const text = userText(m)
    if (text === undefined || isHarnessText(text)) continue
    const request = requestText(text)
    if (request) return clip(request, GOAL_CHARS)
  }
  return undefined
}

function isHarnessText(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith(CHECKPOINT) || t.startsWith(SYSTEM_UPDATE) || t.startsWith("<system-reminder")
}

/** Concatenated text of a user message, or undefined for other roles. */
export function userText(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "user") return undefined
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  return content.map((p) => (isRecord(p) && p.type === "text" && typeof p.text === "string" ? p.text : "")).join("")
}

function appendable(message: unknown): boolean {
  if (!isRecord(message)) return false
  if (message.role === "user") return userText(message) !== undefined && !isHarnessText(userText(message)!)
  if (message.role !== "tool" || !Array.isArray(message.content)) return false
  const last = message.content.at(-1)
  return isRecord(last) && last.type === "tool-result" && isRecord(last.result) && typeof last.result.value === "string"
}

/** A copy of `message` with `text` appended, or undefined when it is already there. */
function appendText(message: Record<string, unknown>, text: string, marker: string): Record<string, unknown> | undefined {
  if (message.role === "user") {
    const content = message.content
    if (typeof content === "string") {
      if (content.includes(marker)) return undefined
      return { ...message, content: `${content}\n\n${text}` }
    }
    if (!Array.isArray(content)) return undefined
    if (content.some((p) => isRecord(p) && typeof p.text === "string" && p.text.includes(marker))) return undefined
    return { ...message, content: [...content, { type: "text", text }] }
  }
  if (message.role === "tool" && Array.isArray(message.content)) {
    const parts = message.content
    const last = parts.at(-1)
    if (!isRecord(last) || !isRecord(last.result) || typeof last.result.value !== "string") return undefined
    if (last.result.value.includes(marker)) return undefined
    const result = { ...last.result, value: `${last.result.value}\n\n${text}` }
    return { ...message, content: [...parts.slice(0, -1), { ...last, result }] }
  }
  return undefined
}

/** ~4 characters per token, over the text the model sees, ignoring anchor injections. */
export function estimateTokens(message: unknown): number {
  if (!isRecord(message)) return 0
  let chars = 0
  const add = (value: unknown) => {
    if (typeof value === "string") chars += stripInjected(value).length
    else if (value !== undefined) chars += (JSON.stringify(value) ?? "").length
  }
  const content = message.content
  if (typeof content === "string") add(content)
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (!isRecord(part)) continue
      if (typeof part.text === "string") add(part.text)
      if (part.input !== undefined) add(part.input)
      if (isRecord(part.result)) add(part.result.value)
    }
  }
  return Math.ceil(chars / 4)
}

function stripInjected(text: string): string {
  for (const marker of [`\n\n${LEDGER_TAG}`, `\n\n${REMINDER_TAG}`]) {
    const at = text.indexOf(marker)
    if (at >= 0) text = text.slice(0, at)
  }
  return text
}

function pathsOf(input: unknown): string[] {
  if (!isRecord(input)) return []
  const out: string[] = []
  for (const key of ["path", "filePath", "file_path", "filename"]) {
    const v = input[key]
    if (typeof v === "string" && v.trim()) out.push(v.trim())
  }
  for (const key of ["patch", "patchText", "input"]) {
    const v = input[key]
    if (typeof v !== "string") continue
    for (const match of v.matchAll(PATCH_FILE)) out.push(match[1].trim())
  }
  return out
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters]`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
