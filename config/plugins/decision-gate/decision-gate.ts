// decision-gate: two mechanical guards against a local model deciding things it should not.
//
//  1. ASK PROTOCOL. A short, static reminder is appended to the system prompt of the
//     primary agents on every request (AGENTS.md alone fades after long contexts and
//     compaction). It tells the model which choices are the user's and to use the built-in
//     `question` tool, and to run `deliberate` when it is unsure.
//
//  2. EVIDENCE LEDGER. An existing file may only be edited or overwritten after the model has
//     read it in this session. Editing from memory or imagination is the most common way a
//     local model "hallucinates" code; this makes it a tool error ("read it first") instead
//     of a silent wrong edit. New files are always allowed. The ledger is cleared when the
//     session is compacted, because the model no longer holds the file content afterwards.
//
// Static permission rules (dependency installs, history rewrites, config files, paths outside the
// project) live in opencode.json, not here: a rule is more robust than a plugin hook.
//
// No OpenCode imports and no dependencies: tests load this file directly with tsx.

import { existsSync } from "node:fs"
import { resolve, isAbsolute } from "node:path"

export const MARKER = "[decision-gate]"

export const PROTOCOL = `${MARKER} Who decides:
- The USER decides: behaviour or API shape the request did not specify; choice of library, framework, algorithm or architecture; adding, removing or upgrading dependencies; data formats, schemas, public interfaces; anything hard to undo; scope larger than asked; two reasonable options with different outcomes. For these, STOP and call the \`question\` tool once, with every open question batched and your recommendation first.
- YOU decide: mechanical steps and small reversible choices inside the request. Proceed, and state the assumption in one line.
- If you do not know a fact you need (file content, signature, flag, version, intent), look it up with a tool. If tools cannot settle it, ask. Never fill a gap by guessing; "I could not verify" is an acceptable answer.
- Unsure which of the above applies, or facing two serious options with real stakes: call \`deliberate\` first. If it returns split or needs_user, ask the user.
- Edit an existing file only after reading it in this session.`

const DEFAULT_SKIP_AGENTS = ["explore", "general", "reviewer", "title", "summary", "compaction"]

export function shouldInject(agent: string | undefined, skip: readonly string[]): boolean {
  if (!agent) return true
  for (const name of skip) if (name === agent) return false
  return true
}

export function pathFromInput(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  for (const key of ["filePath", "file_path", "path", "file"]) {
    const value = record[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

/**
 * The `patch` tool (opencode v2.4.x) carries its file list inside `patchText` as
 * `*** Update File:` / `*** Add File:` / `*** Delete File:` / `*** Move to:` lines, so
 * `pathFromInput` cannot see them. One patch may touch many files; every one of them must
 * be gated, not just the first.
 */
export function pathsFromPatchText(text: string): string[] {
  const out: string[] = []
  const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm
  let m: RegExpExecArray | null = re.exec(text)
  while (m !== null) {
    const p = m[1].trim()
    if (p) out.push(p)
    m = re.exec(text)
  }
  return out
}

/** Every file a tool call would touch: a single path key, or the paths inside a patch. */
export function pathsFromInput(input: unknown): string[] {
  const single = pathFromInput(input)
  if (single) return [single]
  if (typeof input === "object" && input !== null) {
    const patchText = (input as Record<string, unknown>).patchText
    if (typeof patchText === "string" && patchText.length > 0) return pathsFromPatchText(patchText)
  }
  return []
}

export function absolutePath(cwd: string, p: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p)
}

/** Which files the model has read (or written) in each session. */
export class Ledger {
  private readonly seen = new Map<string, Set<string>>()

  mark(session: string, file: string): void {
    let set = this.seen.get(session)
    if (!set) {
      set = new Set()
      this.seen.set(session, set)
    }
    set.add(file)
  }

  has(session: string, file: string): boolean {
    const set = this.seen.get(session)
    return set !== undefined && set.has(file)
  }

  clear(session: string): void {
    this.seen.delete(session)
  }
}

export interface GateConfig {
  readTools: readonly string[]
  editTools: readonly string[]
  skipAgents: readonly string[]
  enforce: boolean
}

function list(value: string | undefined, fallback: readonly string[]): readonly string[] {
  if (value === undefined) return fallback
  const out: string[] = []
  let current = ""
  for (let i = 0; i <= value.length; i += 1) {
    const ch = i < value.length ? value[i] : ","
    if (ch === ",") {
      const item = current.trim()
      if (item) out.push(item)
      current = ""
    } else current += ch
  }
  return out
}

export function configFromEnv(): GateConfig {
  return {
    readTools: list(process.env.DECISION_GATE_READ_TOOLS, ["read"]),
    editTools: list(process.env.DECISION_GATE_EDIT_TOOLS, ["edit", "write", "patch"]),
    skipAgents: list(process.env.DECISION_GATE_SKIP_AGENTS, DEFAULT_SKIP_AGENTS),
    enforce: process.env.DECISION_GATE_LEDGER !== "0",
  }
}

/**
 * Returns an error message when the call must be refused, otherwise null (and records what the
 * model now knows). `exists` is injected so tests do not touch the disk.
 */
export function guardTool(
  tool: string,
  input: unknown,
  session: string,
  cwd: string,
  ledger: Ledger,
  config: GateConfig,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const raws = pathsFromInput(input)
  if (raws.length === 0) return null

  let isRead = false
  for (const name of config.readTools) if (name === tool) isRead = true
  if (isRead) {
    for (const raw of raws) ledger.mark(session, absolutePath(cwd, raw))
    return null
  }

  let isEdit = false
  for (const name of config.editTools) if (name === tool) isEdit = true
  if (!isEdit || !config.enforce) return null

  // A patch touches several files: every existing file in it must have been read.
  const unread: string[] = []
  for (const raw of raws) {
    const file = absolutePath(cwd, raw)
    if (exists(file) && !ledger.has(session, file)) unread.push(raw)
  }
  if (unread.length > 0) {
    const list = unread.join(", ")
    const verb = unread.length === 1 ? "exists but has not been read" : "exist but have not been read"
    return (
      `Read-before-edit: ${list} ${verb} in this session ` +
      `(or the context was compacted since). Read ${unread.length === 1 ? "it" : "them"} with the read tool, then repeat the edit. ` +
      `Do not edit a file from memory.`
    )
  }
  for (const raw of raws) ledger.mark(session, absolutePath(cwd, raw)) // after a write the model knows the content
  return null
}

// ───────────────────────── plugin wiring ─────────────────────────

export interface RuntimeContext {
  location?: { directory?: string }
  session: {
    hook(
      name: "context",
      callback: (event: {
        readonly sessionID: string
        readonly agent: string
        system: Array<{ type: string; text?: string }>
      }) => void | Promise<void>,
    ): Promise<unknown>
  }
  tool: {
    hook(
      name: "execute.before",
      callback: (event: { tool: string; input: unknown; sessionID?: string }) => void | Promise<void>,
    ): Promise<unknown>
  }
  event: { subscribe(options: { signal: AbortSignal; types?: string[] }): AsyncIterable<{ type: string; data?: Record<string, unknown> }> }
}

export const definition = {
  id: "decision-gate",

  async setup(ctx: RuntimeContext): Promise<() => void> {
    const config = configFromEnv()
    const ledger = new Ledger()
    const cwd = ctx.location?.directory ?? process.cwd()
    const controller = new AbortController()

    await ctx.session.hook("context", (event) => {
      if (!shouldInject(event.agent, config.skipAgents)) return
      for (const part of event.system) if (part.text?.includes(MARKER)) return
      event.system.push({ type: "text", text: PROTOCOL })
    })

    await ctx.tool.hook("execute.before", (event) => {
      const message = guardTool(event.tool, event.input, event.sessionID ?? "global", cwd, ledger, config)
      if (message) throw new Error(message)
    })

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
          types: ["session.compaction.ended", "session.deleted"],
        })) {
          const id = event.data?.sessionID
          if (typeof id === "string") ledger.clear(id)
        }
      } catch {
        // stream closed on cleanup
      }
    })()

    console.log(`[decision-gate] active (ledger=${config.enforce ? "on" : "off"})`)
    return () => controller.abort()
  },
}
