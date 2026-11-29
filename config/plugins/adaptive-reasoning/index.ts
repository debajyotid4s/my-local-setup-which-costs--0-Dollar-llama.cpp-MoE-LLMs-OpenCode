// OpenCode V2 entrypoint. The controller lives in adaptive-reasoning.ts so it
// can be exercised without importing the plugin SDK. The cast is the only place
// where the narrower, testable RuntimeContext meets the SDK's Context.
import { Plugin } from "@opencode/plugin"
import { definition, type RuntimeContext } from "./adaptive-reasoning.ts"

export default Plugin.define({
  id: definition.id,
  setup: (ctx) => definition.setup(ctx as unknown as RuntimeContext),
})
