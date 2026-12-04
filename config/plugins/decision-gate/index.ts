// OpenCode V2 entrypoint. Logic lives in decision-gate.ts so it is testable without the SDK.
import { Plugin } from "@opencode/plugin"
import { definition, type RuntimeContext } from "./decision-gate.ts"

export default Plugin.define({
  id: definition.id,
  setup: (ctx) => definition.setup(ctx as unknown as RuntimeContext),
})
