// Which projects are open right now (ADR-030). An open project has an OpenCode
// client process (the TUI, usually in a VS Code terminal) running in its folder;
// closing the terminal or the VS Code window ends that process. The background
// service (`opencode serve`) also holds sessions of closed projects, so it does
// not count. Linux only: elsewhere presence is unknown and leases expire by idle time.

import { readdir, readFile, readlink } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"

export interface Presence {
  /** true = a client is open there, false = none, undefined = cannot tell. */
  open(project: string): boolean | undefined
  /** Identity of the running llama-server; it changes when the server restarts. */
  server?: string
}

export const UNKNOWN_PRESENCE: Presence = { open: () => undefined }

export interface ProcessInfo {
  pid: string
  comm: string
  args: string[]
  cwd: string
  started: string
}

export function presenceFrom(processes: ProcessInfo[]): Presence {
  const folders = new Set<string>()
  let server: string | undefined
  for (const p of processes) {
    if (p.comm === "llama-server") server ??= `${p.pid}:${p.started}`
    if (p.comm !== "opencode" || p.args.includes("serve")) continue
    folders.add(p.cwd)
    // `opencode /path/to/project` opens that folder instead of the cwd.
    for (const arg of p.args.slice(1)) {
      if (isAbsolute(arg) || arg.startsWith(".")) folders.add(resolve(p.cwd, arg))
    }
  }
  return {
    server,
    open: (project) => [...folders].some((f) => f === project || f.startsWith(`${project}/`)),
  }
}

async function readProcess(pid: string): Promise<ProcessInfo | undefined> {
  try {
    const comm = (await readFile(`/proc/${pid}/comm`, "utf8")).trim()
    if (comm !== "opencode" && comm !== "llama-server") return undefined
    const [cmdline, stat, cwd] = await Promise.all([
      readFile(`/proc/${pid}/cmdline`, "utf8"),
      readFile(`/proc/${pid}/stat`, "utf8"),
      readlink(`/proc/${pid}/cwd`),
    ])
    // Field 22 (starttime), counted after the parenthesised command name.
    const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? ""
    return { pid, comm, args: cmdline.split("\0").filter(Boolean), cwd, started }
  } catch {
    return undefined // The process ended while we looked, or belongs to someone else.
  }
}

let cache: { at: number; value: Promise<Presence> } | undefined

/** Scan /proc, at most once every `ttlMs`. */
export function scanPresence(ttlMs = 2_000): Promise<Presence> {
  const now = Date.now()
  if (cache && now - cache.at < ttlMs) return cache.value
  const value = readdir("/proc")
    .then((names) => Promise.all(names.filter((n) => /^\d+$/.test(n)).map(readProcess)))
    .then((found) => presenceFrom(found.filter((p): p is ProcessInfo => p !== undefined)))
    .catch(() => UNKNOWN_PRESENCE)
  cache = { at: now, value }
  return value
}
