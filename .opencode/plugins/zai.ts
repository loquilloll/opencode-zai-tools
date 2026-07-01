// opencode scans .opencode/plugins/*.ts and loads each default export as a
// plugin. This shim re-exports the real entry from src/, so the source lives
// in a normal project layout (src/) while opencode's discovery path is
// satisfied. For a published build, consume dist/plugin.js instead
// (`"plugin": ["opencode-zai-tools"]` in the consumer's opencode.json).

import plugin from "../../src/plugin.ts"

export default plugin
