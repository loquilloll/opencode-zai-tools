// opencode scans .opencode/plugins/*.ts and loads each default export as a
// plugin. This shim re-exports the real entry from src/, so the source lives
// in a normal project layout (src/) while opencode's discovery path is
// satisfied. For a published build, consume dist/plugin.js instead
// (`"plugin": ["opencode-zai-tools"]` in the consumer's opencode.json).
//
// Dual-format default export so one artifact loads under both plugin APIs:
// opencode 1.x reads `{ id, server }` and calls `server(input)`; opencode 2.x
// reads `{ id, setup }` and calls `setup(ctx)` with its plugin Context. Each
// loader ignores the other key. v2Setup re-registers the same tools through
// v2's tool editor.

import plugin, { v2Setup } from "../../src/plugin.ts"

export default { id: "zai", server: plugin, setup: v2Setup }
