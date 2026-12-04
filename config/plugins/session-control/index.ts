// session-control: a /stop command that does not depend on the Esc key.
//
// OpenCode's interrupt keybind only acts on the SECOND press within about a second, and two
// Escape bytes that arrive together are read as one key (anomalyco/opencode#67359), which is
// easy to trigger in a VS Code terminal. /stop calls the same server API (session.interrupt).
// Whether a slash command is handled while a turn is running depends on the OpenCode build:
// if it queues behind the turn, use scripts/llm-cancel.sh instead.
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "session-control",
  async setup(ctx) {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "stop",
        description: "Interrupt the running turn (no double-Esc needed)",
        execute: async ({ sessionID }) => {
          const result = await ctx.session.interrupt({ sessionID, resume: false })
          console.log(`[session-control] /stop ${sessionID}: interrupted=${String(result?.interrupted)}`)
        },
      })
    })
    return () => {}
  },
})
