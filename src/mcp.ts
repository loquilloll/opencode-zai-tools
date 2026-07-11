/**
 * MCP-over-HTTP client for Z.AI's ZRead endpoint.
 *
 * The repo tools (`zai_repo_*`) have no public REST equivalent — Z.AI only
 * exposes them via the MCP Streamable HTTP transport at
 * `https://api.z.ai/api/mcp/zread/mcp`. We speak JSON-RPC 2.0 directly
 * instead of spawning the @z_ai/mcp-server subprocess.
 *
 * Wire protocol (MCP 2025-03-26):
 *   1. POST `initialize`         → server replies with capabilities + `Mcp-Session-Id` header
 *   2. POST `notifications/initialized` (notification; no response expected)
 *   3. POST `tools/call`         → server replies with `{content: [{type:"text", text}], isError}`
 *
 * The response Content-Type may be either:
 *   - `application/json`        → body is the JSON-RPC envelope directly
 *   - `text/event-stream`       → SSE stream; the envelope is in the first
 *                                 `data:` line whose id matches our request
 */

import { getApiKeyHelpUrl, loadConfig, MCP_ENDPOINTS, type ZaiConfig } from "./config.js"
import { AuthError, McpError, NetworkError, TimeoutError } from "./errors.js"
import { withRetry } from "./http.js"

const MCP_PROTOCOL_VERSION = "2025-03-26"
const CLIENT_INFO = { name: "opencode-zai-tools", version: "1.0.0" }

interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: number
  method: string
  params?: unknown
}
interface JsonRpcResponse {
  jsonrpc: "2.0"
  id?: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}
interface McpToolResultContent {
  type: string
  text?: string
  [k: string]: unknown
}
interface McpToolResult {
  content: McpToolResultContent[]
  isError?: boolean
}

export interface McpCallOptions {
  signal?: AbortSignal
}

/**
 * Process-wide registry so consecutive MCP tool invocations reuse the cached
 * session per endpoint (avoiding the 3-RTT `initialize` + `initialized` +
 * `tools/call` handshake on every call). Each endpoint (ZRead, web search)
 * keeps its own session. Reset on auth failure so a stale session is
 * recovered automatically.
 */
const clients = new Map<string, McpHttpClient>()

/**
 * Return the cached singleton client for `endpoint` (default: the ZRead
 * endpoint). Repo tools call this with no argument; the search tool passes
 * the web_search_prime endpoint.
 */
export function getMcpClient(endpoint: string = MCP_ENDPOINTS.ZREAD): McpHttpClient {
  let client = clients.get(endpoint)
  if (!client) {
    client = new McpHttpClient({ endpoint })
    clients.set(endpoint, client)
  }
  return client
}

/** Test-only: clear all cached MCP clients. */
export function _resetMcpClientForTests(): void {
  clients.clear()
}

export class McpHttpClient {
  private readonly endpoint: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly retryCount: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly retryJitterMs: number
  private nextId = 1
  private sessionId: string | undefined
  private initPromise: Promise<void> | undefined

  constructor(opts?: { endpoint?: string; config?: ZaiConfig }) {
    const config = opts?.config ?? loadConfig()
    this.endpoint = opts?.endpoint ?? MCP_ENDPOINTS.ZREAD
    this.apiKey = config.apiKey
    this.timeoutMs = config.timeoutMs
    this.retryCount = config.retryCount
    this.retryBaseMs = config.retryBaseMs
    this.retryMaxMs = config.retryMaxMs
    this.retryJitterMs = config.retryJitterMs
  }

  /**
   * Call a ZRead MCP tool by name. Lazily performs the initialize handshake
   * on first invocation. Returns the concatenated `text` content blocks as
   * a single string. Throws `McpError` on JSON-RPC errors or MCP `isError`,
   * `AuthError` on 401/403, `TimeoutError` on abort/timeout.
   *
   * Transient failures (network, 429, 5xx) are retried with the same
   * exponential-backoff policy as `ZaiHttpClient`.
   *
   * If an `AuthError` escapes the retry loop (e.g. the server invalidated
   * our session mid-call), the cached session is reset so the next call
   * re-initializes automatically.
   */
  async callTool(name: string, args: Record<string, unknown>, options: McpCallOptions = {}): Promise<string> {
    await this.ensureInitialized(options.signal)
    try {
      const result = await withRetry(
        () =>
          this.sendRequest<McpToolResult>(
            "tools/call",
            { name, arguments: args },
            options.signal,
          ),
        this.retryCount,
        this.retryBaseMs,
        this.retryMaxMs,
        this.retryJitterMs,
      )
      if (result.isError) {
        const text = result.content.map((c) => c.text ?? "").join("\n")
        throw new McpError(text || `MCP tool ${name} returned isError`, -32000)
      }
      return result.content.map((c) => c.text ?? "").join("\n")
    } catch (error) {
      // A stale session (server returned 401 after a successful handshake)
      // would otherwise poison every subsequent call. Reset so the next
      // invocation re-initializes and self-heals.
      if (error instanceof AuthError) this.resetSession()
      throw error
    }
  }

  /** Force a fresh initialize on next call. Test hook. */
  resetSession(): void {
    this.sessionId = undefined
    this.initPromise = undefined
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.initPromise) {
      await this.initPromise
      return
    }
    this.initPromise = this.doInitialize(signal).catch((e) => {
      // Reset so the next attempt can retry the handshake.
      this.initPromise = undefined
      throw e
    })
    await this.initPromise
  }

  private async doInitialize(signal?: AbortSignal): Promise<void> {
    const result = await this.sendRaw<{ serverInfo?: unknown; capabilities?: unknown }>(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      },
      signal,
      (resp) => {
        // Capture session id from header regardless of body match.
        return resp
      },
    )
    // `result` is unused beyond handshake success; serverInfo is informational.
    void result

    // Fire-and-forget the initialized notification. Per spec, the server
    // may not even reply; we don't wait.
    await this.sendRaw(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      signal,
    ).catch(() => {
      // Best-effort: a missing notification response is not fatal.
    })
  }

  private async sendRequest<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    const request: JsonRpcRequest = { jsonrpc: "2.0", id: this.nextId++, method, params }
    return this.sendRaw<T>(request, signal)
  }

  /**
   * POST one JSON-RPC message and await its matching response (id-based).
   * Handles both direct-JSON and SSE-encoded responses.
   *
   * The `onResponse` hook lets callers read response headers (e.g.
   * `Mcp-Session-Id`) before the body is parsed.
   */
  private async sendRaw<T>(
    message: JsonRpcRequest | { jsonrpc: "2.0"; method: string; params?: unknown },
    signal?: AbortSignal,
    onResponse?: (resp: Response) => void,
  ): Promise<T> {
    const isNotification = !("id" in message)
    const expectedId = "id" in message ? message.id : undefined

    const timeoutCtrl = new AbortController()
    const timeoutId = setTimeout(() => timeoutCtrl.abort(), this.timeoutMs)
    const onOuterAbort = () => timeoutCtrl.abort()
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeoutId)
        throw new TimeoutError(0)
      }
      signal.addEventListener("abort", onOuterAbort, { once: true })
    }

    let response: Response
    try {
      response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        },
        body: JSON.stringify(message),
        signal: timeoutCtrl.signal,
      })
    } catch (error) {
      clearTimeout(timeoutId)
      if (signal) signal.removeEventListener("abort", onOuterAbort)
      if (signal?.aborted) throw new TimeoutError(0)
      const msg = error instanceof Error ? error.message : String(error)
      throw new NetworkError(`MCP fetch failed: ${msg}`)
    }

    // Capture session id from initialize response.
    const sid = response.headers.get("Mcp-Session-Id")
    if (sid && !this.sessionId) this.sessionId = sid
    onResponse?.(response)

    // 2024/2025 returns are accepted without a body for notifications.
    if (isNotification) {
      clearTimeout(timeoutId)
      if (signal) signal.removeEventListener("abort", onOuterAbort)
      // Drain to unlock the connection.
      await response.body?.cancel().catch(() => {})
      return undefined as T
    }

    try {
      const contentType = response.headers.get("Content-Type") || ""
      let envelope: JsonRpcResponse | undefined
      if (contentType.includes("text/event-stream")) {
        envelope = await readFirstJsonRpcEvent(response, expectedId, signal)
      } else if (contentType.includes("application/json")) {
        const text = await response.text()
        envelope = safeParseJsonRpc(text)
      } else {
        // Server returned a non-MIME-typed body; try to parse as JSON anyway.
        const text = await response.text()
        envelope = safeParseJsonRpc(text)
      }

      if (!response.ok) {
        const msg = envelope?.error?.message ?? `HTTP ${response.status}`
        if (response.status === 401 || response.status === 403) {
          throw new AuthError(
            `Z.AI MCP authentication failed (${response.status}): ${msg}\nGet a key at ${getApiKeyHelpUrl()}.`,
          )
        }
        throw new McpError(msg, response.status)
      }

      if (!envelope) {
        throw new McpError(`MCP response was empty or unparseable (HTTP ${response.status})`)
      }
      if (envelope.error) {
        throw new McpError(envelope.error.message, envelope.error.code)
      }
      // Defensive: ensure the response matches our request id; if not, we
      // likely consumed an unrelated event.
      if (expectedId !== undefined && envelope.id !== undefined && envelope.id !== expectedId) {
        throw new McpError(
          `MCP response id mismatch (expected ${expectedId}, got ${envelope.id})`,
        )
      }
      return envelope.result as T
    } finally {
      clearTimeout(timeoutId)
      if (signal) signal.removeEventListener("abort", onOuterAbort)
      // Drain or cancel any unread body so the underlying socket returns to
      // the keep-alive pool (otherwise long sessions leak TCP connections).
      await response.body?.cancel().catch(() => {})
    }
  }
}

/**
 * Read an SSE stream to completion and return the first JSON-RPC envelope
 * whose `id` matches `expectedId` (or the first envelope if `expectedId`
 * is undefined). Honors the outer abort signal.
 */
async function readFirstJsonRpcEvent(
  response: Response,
  expectedId: number | undefined,
  outerSignal?: AbortSignal,
): Promise<JsonRpcResponse | undefined> {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  try {
    while (true) {
      if (outerSignal?.aborted) throw new TimeoutError(0)
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      // SSE events are separated by a blank line (`\n\n`).
      let sepIndex: number
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex)
        buffer = buffer.slice(sepIndex + 2)
        const candidate = parseSseEvent(rawEvent)
        if (!candidate) continue
        // When we have an expected id, we are waiting for a *response* —
        // skip notifications (no id) and responses with a different id.
        if (expectedId !== undefined) {
          if (candidate.id === undefined) continue
          if (candidate.id !== expectedId) continue
        }
        return candidate
      }
    }
    // Stream ended without a match; try a final flush of the trailing buffer.
    if (buffer.trim()) {
      const candidate = parseSseEvent(buffer)
      // Apply the same id filter as the main loop so a truncated non-matching
      // event isn't returned by mistake.
      if (
        candidate &&
        (expectedId === undefined ||
          (candidate.id !== undefined && candidate.id === expectedId))
      ) {
        return candidate
      }
    }
    return undefined
  } finally {
    reader.releaseLock()
  }
}

/** Parse one raw SSE event (possibly multi-line `data:` blocks) into JSON-RPC. */
function parseSseEvent(raw: string): JsonRpcResponse | undefined {
  const lines = raw.split("\n")
  const dataLines: string[] = []
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^\s/, ""))
    }
    // Ignore `event:`, `id:`, `retry:` lines — we don't need them.
  }
  if (dataLines.length === 0) return undefined
  const payload = dataLines.join("\n")
  return safeParseJsonRpc(payload)
}

function safeParseJsonRpc(text: string): JsonRpcResponse | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object" && parsed.jsonrpc === "2.0") return parsed
    return undefined
  } catch {
    return undefined
  }
}
