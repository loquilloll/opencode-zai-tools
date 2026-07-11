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

import type { Plugin } from "@opencode-ai/plugin"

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
