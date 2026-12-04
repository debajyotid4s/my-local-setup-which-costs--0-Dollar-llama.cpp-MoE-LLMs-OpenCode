// OpenCode V2 entrypoint. The logic lives in deliberate.ts so it can be tested without the SDK.
import { Plugin } from "@opencode/plugin"
import { definition, type RuntimeContext } from "./deliberate.ts"

export default Plugin.define({
  id: definition.id,
  setup: (ctx) => definition.setup(ctx as unknown as RuntimeContext),
})
