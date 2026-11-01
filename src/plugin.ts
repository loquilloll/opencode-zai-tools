/**
 * opencode-zai-tools — opencode plugin entry.
 *
 * Registers a configurable subset of 13 custom tools that call Z.AI's HTTP
 * APIs directly via `fetch`:
 *   - 8 vision tools (zai_vision_*)         → POST /chat/completions (glm-4.6v)
 *   - 1 web search tool (zai_search_web)    → MCP-over-HTTP (web_search_prime/mcp)
 *   - 1 web reader tool (zai_read_page)     → POST /reader
 *   - 3 repo tools (zai_repo_*)             → MCP-over-HTTP (zread/mcp)
 *
 * ## Configuration
 *
 * Loaded from a `zai-tools.json` file in `.opencode/` (project) and/or
 * `~/.config/opencode/` (global). Lets users install a subset of tools:
 *
 *   {
 *     "enabled": true,
 *     "tools": ["vision", "search"],
 *     "excludedTools": ["zai_vision_analyze_video"]
 *   }
 *
 * If no config file exists, all 13 tools are registered. See
 * `src/plugin-config.ts` for the full schema and `selectTools` semantics.
 *
 * API config (Z_AI_API_KEY etc.) is loaded lazily on first tool call so the
 * plugin loads cleanly even when the key is unset.
 *
 * Loaded by opencode via the shim at `.opencode/plugins/zai.ts`. Also
 * publishable: `npm run build` emits `dist/plugin.js`.
 */

import { tool, type Plugin, type ToolDefinition } from "@opencode-ai/plugin"

import { loadPluginConfig, selectTools } from "./plugin-config.js"

const plugin: Plugin = async (input) => {
  const worktree = input?.worktree
  const cfg = loadPluginConfig(worktree)
  const { tools, unknown } = selectTools(cfg)
  for (const name of unknown) {
    console.error(
      `[opencode-zai-tools] config: "${name}" is not a known tool name or category alias; ignoring. Valid: vision, search, reader, repo, or any zai_* tool name.`,
    )
  }
  const count = Object.keys(tools).length
  if (count > 0) {
    console.error(
      `[opencode-zai-tools] registered ${count}/${13} tool${count === 1 ? "" : "s"}.`,
    )
  } else if (cfg.enabled === false) {
    console.error(`[opencode-zai-tools] disabled via config; registering 0 tools.`)
  } else {
    console.error(
      `[opencode-zai-tools] config resolved to 0 tools; check your .opencode/zai-tools.json "tools" list.`,
    )
  }
  return { tool: tools }
}

export default plugin

// Re-export key pieces for programmatic consumption / testing.
export { loadConfig, _resetConfigCacheForTests } from "./config.js"
export { ZaiHttpClient, withRetry } from "./http.js"
export { McpHttpClient, getMcpClient, _resetMcpClientForTests } from "./mcp.js"
export { callVision, visionTools } from "./vision.js"
export { searchTool } from "./search.js"
export { readerTool } from "./reader.js"
export { repoTools } from "./repo.js"
export {
  ALL_TOOLS,
  CATEGORIES,
  loadPluginConfig,
  selectTools,
  resolveNames,
  type PluginConfig,
  type SelectionResult,
} from "./plugin-config.js"
export {
  AuthError,
  ApiError,
  TimeoutError,
  NetworkError,
  ValidationError,
  McpError,
} from "./errors.js"

// ---------------------------------------------------------------------------
// opencode 2.x promise-plugin setup
//
// opencode 2.x only loads a scanned file whose default export decodes as
// `{ id, effect | setup }` (its Module schema); opencode 1.x accepts
// `{ id, server }` (calls `server(input)`) or a bare function. The shims
// (`~/.config/opencode/plugins/zai.ts` and the repo-local
// `.opencode/plugins/zai.ts`) therefore default-export
// `{ id: "zai", server: plugin, setup: v2Setup }` — 1.x calls `server` with
// its PluginInput, 2.x calls `setup` with its plugin Context, and each
// ignores the other key (both loaders tolerate the extra property).
//
// This setup re-registers the same v1 tool definitions through v2's tool
// editor: the JSON Schema input is generated from each tool's zod `args`
// shape (zod 4 native toJSONSchema), the execute context is bridged (v2 has
// no per-tool directory, so the plugin location stands in for both
// `directory` and `worktree`; there is no v1 `ask` bridge, so the vision
// tools reject out-of-worktree local files with their built-in config hint
// instead of prompting), and results are wrapped as v2 `content` (the v1
// `title` field is display sugar and is dropped). The v1 plugin registers
// no event hooks, so nothing else needs bridging.

// Structural subset of opencode 2.x's promise-plugin Context
// (@opencode-ai/plugin/promise) and ToolEditor — enough to register tools
// without depending on the v2 package.
interface V2PluginContext {
  readonly location: { readonly directory: string }
  readonly tool: {
    readonly transform: (callback: (editor: V2ToolEditor) => void) => Promise<unknown>
  }
}

interface V2ToolEditor {
  add(definition: {
    name: string
    description: string
    input: unknown
    options: { codemode: false }
    execute: (input: any, context: { signal: AbortSignal }) => Promise<{ content: unknown; metadata?: unknown }>
  }): void
}

// v1 ToolResult is `string | { title?, output, metadata? }`; v2 wants
// `{ content, metadata? }`.
function toV2Result(result: unknown): { content: unknown; metadata?: unknown } {
  if (typeof result === "string") return { content: result }
  if (result && typeof result === "object" && "output" in result) {
    const record = result as { output?: unknown; metadata?: unknown }
    return { content: record.output, metadata: record.metadata }
  }
  return { content: result }
}

export const v2Setup = async (ctx: V2PluginContext) => {
  const directory = ctx.location.directory
  const hooks = await plugin({ directory, worktree: directory } as Parameters<Plugin>[0])
  await ctx.tool.transform((editor) => {
    for (const [name, definition] of Object.entries(hooks.tool ?? {})) {
      editor.add({
        name,
        description: definition.description,
        input: tool.schema.toJSONSchema(tool.schema.object(definition.args)),
        options: { codemode: false },
        execute: async (input, context) =>
          toV2Result(
            await definition.execute(
              input,
              { directory, worktree: directory, abort: context.signal } as Parameters<ToolDefinition["execute"]>[1],
            ),
          ),
      })
    }
  })
}
