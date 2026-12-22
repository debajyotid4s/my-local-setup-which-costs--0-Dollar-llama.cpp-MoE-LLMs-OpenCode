// Do not let OpenCode work on projects nobody has open (ADR-030).
//
// OpenCode resumes every unfinished session when its service starts, in any
// project, and has no setting to turn that off. A resumed session of a closed
// project spends the GPU and may ask questions nobody sees. It is stopped before
// its first request; the history stays, and a new prompt continues it.

import type { Presence } from "./project-presence.ts"

/** Sessions that got a prompt in this OpenCode process; shared by all plugin instances. */
export function promptedSessions(): Set<string> {
  const key = Symbol.for("qwen-v100.prompted-sessions")
  const store = globalThis as unknown as Record<symbol, Set<string> | undefined>
  return (store[key] ??= new Set())
}

export function isUnattendedResume(input: {
  prompted: boolean
  child: boolean
  project: string
  presence: Presence
}): boolean {
  // Unknown presence (undefined) never stops anything. A subagent follows its parent.
  return !input.prompted && !input.child && input.presence.open(input.project) === false
}
