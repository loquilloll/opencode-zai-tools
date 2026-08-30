/**
 * Typed error hierarchy for the zai plugin.
 *
 * Every error extends `Error`; tools throw these from `execute` and opencode
 * surfaces the `.message` to the LLM. The error class lets `http.ts` /
 * `mcp.ts` decide retry behaviour (auth/validation errors are not retried).
 */

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

export class TimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`)
    this.name = "TimeoutError"
    this.timeoutMs = timeoutMs
  }
}

export class NetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NetworkError"
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ValidationError"
  }
}

export class McpError extends Error {
  readonly code?: number
  constructor(message: string, code?: number) {
    super(message)
    this.name = "McpError"
    this.code = code
  }
}

/**
 * The MCP server returned an HTTP response that wasn't a usable JSON-RPC
 * envelope (empty body, malformed JSON, or a gateway-style error without
 * `jsonrpc:"2.0"` framing). Distinct from `McpError` so callers can treat it
 * as a transient transport hiccup — retriable, and a trigger for the repo
 * tools' GitHub fallback (ZRead sometimes returns a garbled/empty body for
 * repos it hasn't indexed instead of the clean `code 1001` result).
 */
export class McpTransportError extends McpError {
  constructor(message: string) {
    super(message)
    this.name = "McpTransportError"
  }
}

/**
 * True for HTTP statuses / error names that should never be retried.
 *  - `AuthError`, `ValidationError` — never retriable
 *  - `TimeoutError(timeoutMs === 0)` — outer AbortSignal fired; retrying
 *    would just throw the same error again
 *  - `ApiError` / `McpError` 4xx (except 408/429) — client error, won't recover
 *  - 2xx/3xx wrapped errors — request technically succeeded; retrying won't help
 *  - JSON-RPC error codes (e.g. -32602 invalid params) — application errors
 *  - `McpTransportError` — transient (empty/garbled response); retriable
 */
export function isNonRetriable(error: unknown): boolean {
  if (error instanceof AuthError || error instanceof ValidationError) return true
  if (error instanceof TimeoutError && error.timeoutMs === 0) return true
  // Transport hiccups (empty/unparseable body) are transient — retry.
  if (error instanceof McpTransportError) return false
  if (error instanceof ApiError) {
    return isHttpStatusNonRetriable(error.status)
  }
  if (error instanceof McpError) {
    // HTTP status code (>= 400) stored as McpError.code
    if (error.code !== undefined && error.code >= 400 && error.code < 600) {
      return isHttpStatusNonRetriable(error.code)
    }
    // JSON-RPC error codes (-32xxx) are application errors — not retriable.
    return true
  }
  return false
}

/**
 * Only 5xx (server error), 429 (rate limit), and 408 (request timeout) are
 * retriable. Everything else (success 2xx/3xx, other 4xx) is terminal —
 * the request either succeeded or failed in a non-transient way.
 */
function isHttpStatusNonRetriable(status: number): boolean {
  const retriable = status >= 500 || status === 429 || status === 408
  return !retriable
}
