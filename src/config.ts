/**
 * Environment-driven configuration for the zai plugin.
 *
 * Loaded lazily on first tool invocation (NOT at plugin init) so that
 * opencode can load the plugin even when Z_AI_API_KEY is unset — the key
 * is only required when a `zai_*` tool actually runs. Mirrors the env
 * var contract of the legacy zai-cli (`zai-cli/packages/zai-cli/src/lib/config.ts`).
 */

import { AuthError } from "./errors.js"

export type ZaiMode = "ZAI" | "ZHIPU"

export interface ZaiConfig {
  apiKey: string
  mode: ZaiMode
  baseUrl: string
  timeoutMs: number
  visionModel: string
  temperature: number
  topP: number
  maxTokens: number
  retryCount: number
  retryBaseMs: number
  retryMaxMs: number
  retryJitterMs: number
}

const BASE_URLS: Record<ZaiMode, string> = {
  // The Coding Plan endpoint (/api/coding/paas/v4) is the historical default
  // and is what the legacy zai-cli targeted. If your Coding Plan is out of
  // balance, vision calls return a misleading "unsafe content" 400 (code
  // 1301) — see http.ts for a hint when that happens. To use the per-call
  // palette endpoint instead, set Z_AI_BASE_URL=https://api.z.ai/api/palette/v1.
  ZAI: "https://api.z.ai/api/coding/paas/v4",
  ZHIPU: "https://open.bigmodel.cn/api/paas/v4",
}

/** Public Z.AI MCP-over-HTTP endpoints (used by the repo + search tools). */
export const MCP_ENDPOINTS = {
  ZREAD: "https://api.z.ai/api/mcp/zread/mcp",
  // Web search shares the GLM Coding Plan's web-search/web-reader quota
  // (same pool as the reader), so it MUST go through the MCP `web_search_prime`
  // tool — NOT the REST `POST /web_search` path on the coding base URL, which
  // is a separately-billed surface that 429s with code 1113 ("no resource
  // package") even when the Coding Plan quota is active. See search.ts.
  WEB_SEARCH: "https://api.z.ai/api/mcp/web_search_prime/mcp",
} as const

const API_KEY_HELP_URL = "https://z.ai/manage-apikey/apikey-list"

/** Public: the help URL included in AuthError messages. */
export function getApiKeyHelpUrl(): string {
  return API_KEY_HELP_URL
}

function parseEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseEnvFloat(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

let cached: ZaiConfig | undefined

/**
 * Load and cache the config. Throws `AuthError` if the API key is missing —
 * opencode surfaces the message (including the key-management URL) to the
 * LLM so the user can see exactly what to fix.
 */
export function loadConfig(): ZaiConfig {
  if (cached) return cached

  const apiKey = process.env.Z_AI_API_KEY || process.env.ZAI_API_KEY
  if (!apiKey) {
    throw new AuthError(
      [
        "Z_AI_API_KEY environment variable is required.",
        `Get one at ${API_KEY_HELP_URL}.`,
        "Set it with: export Z_AI_API_KEY=\"<your-key>\" (or $env:Z_AI_API_KEY on PowerShell).",
      ].join("\n"),
    )
  }
  const rawMode = (process.env.Z_AI_MODE || process.env.PLATFORM_MODE || "ZAI").toUpperCase()
  const mode: ZaiMode = rawMode === "ZHIPU" ? "ZHIPU" : "ZAI"
  const baseUrl = process.env.Z_AI_BASE_URL || BASE_URLS[mode]

  cached = {
    apiKey,
    mode,
    baseUrl,
    timeoutMs: parseEnvInt("Z_AI_TIMEOUT", 300_000),
    visionModel: process.env.Z_AI_VISION_MODEL || "glm-4.6v",
    temperature: parseEnvFloat("Z_AI_TEMPERATURE", 0.8),
    topP: parseEnvFloat("Z_AI_TOP_P", 0.6),
    maxTokens: parseEnvInt("Z_AI_MAX_TOKENS", 32_768),
    retryCount: parseEnvInt("ZAI_MCP_RETRY_COUNT", 2),
    retryBaseMs: parseEnvInt("ZAI_MCP_RETRY_BASE_MS", 500),
    retryMaxMs: parseEnvInt("ZAI_MCP_RETRY_MAX_MS", 8_000),
    retryJitterMs: parseEnvInt("ZAI_MCP_RETRY_JITTER_MS", 250),
  }
  return cached
}

/**
 * Reset the cache. Test-only; used by unit tests to swap env vars between
 * cases without spawning a new process.
 */
export function _resetConfigCacheForTests(): void {
  cached = undefined
}
