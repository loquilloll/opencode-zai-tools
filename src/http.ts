/**
 * ZaiHttpClient — REST POST client for the Z.AI v4 API.
 *
 * Used by the vision and reader tools. Talks directly to:
 *   - {BaseUrl}/chat/completions   (vision, glm-4.6v multimodal)
 *   - {BaseUrl}/reader              (web → markdown)
 *
 * (Web search formerly used {BaseUrl}/web_search here but now goes through the
 * MCP `web_search_prime` tool — see search.ts — because the REST path bills
 * against a separate, often-unprovisioned surface.)
 *
 * Mirrors the legacy `ZaiApiClient` in zai-cli/packages/zai-cli/src/lib/api-client.ts
 * but with env-configurable retry/backoff and proper AbortSignal plumbing
 * (so opencode can cancel an in-flight tool call).
 */

import type { ZaiConfig } from "./config.js"
import { loadConfig } from "./config.js"
import {
  ApiError,
  AuthError,
  isNonRetriable,
  NetworkError,
  TimeoutError,
} from "./errors.js"

export interface RequestOptions {
  /** Outer signal from the opencode tool context; aborts the whole attempt. */
  signal?: AbortSignal
}

export class ZaiHttpClient {
  private readonly config: ZaiConfig

  constructor(config?: ZaiConfig) {
    this.config = config ?? loadConfig()
  }

  /**
   * POST `body` as JSON to `${baseUrl}${endpoint}` and return the parsed
   * JSON response. Retries retriable failures (network, timeout, 429, 5xx)
   * with exponential backoff. Auth and validation errors throw immediately.
   */
  async post<T>(endpoint: string, body: unknown, options: RequestOptions = {}): Promise<T> {
    const url = `${this.config.baseUrl}${endpoint}`
    return withRetry(
      () => this.postOnce<T>(url, body, options.signal),
      this.config.retryCount,
      this.config.retryBaseMs,
      this.config.retryMaxMs,
      this.config.retryJitterMs,
    )
  }

  private async postOnce<T>(url: string, body: unknown, outerSignal?: AbortSignal): Promise<T> {
    // Compose the timeout AbortController with the outer signal so either
    // tripping aborts the fetch.
    const timeoutCtrl = new AbortController()
    const timeoutId = setTimeout(() => timeoutCtrl.abort(), this.config.timeoutMs)

    const onOuterAbort = () => timeoutCtrl.abort()
    if (outerSignal) {
      if (outerSignal.aborted) {
        clearTimeout(timeoutId)
        throw new TimeoutError(0)
      }
      outerSignal.addEventListener("abort", onOuterAbort, { once: true })
    }

    try {
      let response: Response
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Type": "application/json",
            "Accept-Language": "en-US,en",
          },
          body: JSON.stringify(body),
          signal: timeoutCtrl.signal,
        })
      } catch (error) {
        if (timeoutCtrl.signal.aborted && (!outerSignal || !outerSignal.aborted)) {
          // Our own timeout fired.
          throw new TimeoutError(this.config.timeoutMs)
        }
        if (outerSignal?.aborted) {
          // Caller cancelled; surface as TimeoutError(0) for symmetry.
          throw new TimeoutError(0)
        }
        const msg = error instanceof Error ? error.message : String(error)
        throw new NetworkError(msg)
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "")
        throw buildHttpError(text, response.status)
      }

      // Some Z.AI gateway paths return HTTP 200 with an error body
      // ({success: false, code, msg}) — e.g. when the inner service 404s or
      // the resource isn't provisioned on this account. Detect that shape
      // and throw so callers see a useful error instead of "no content".
      const raw = await response.text()
      const wrapped = safeParseWrappedError(raw)
      if (wrapped) throw new ApiError(`Z.AI gateway error: ${wrapped.msg} (code ${wrapped.code})`, wrapped.code)

      // Re-parse for the caller. We consumed the body with .text() above, so
      // we hand back the parsed JSON directly.
      try {
        return JSON.parse(raw) as T
      } catch {
        throw new ApiError(`Z.AI response was not valid JSON: ${raw.slice(0, 200)}`, 200)
      }
    } finally {
      clearTimeout(timeoutId)
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort)
    }
  }
}

/** Detect the Z.AI gateway's wrapped-error body shape: {success: false, code, msg}. */
function safeParseWrappedError(text: string): { code: number; msg: string } | undefined {
  if (!text) return undefined
  try {
    const j = JSON.parse(text) as unknown
    if (
      j &&
      typeof j === "object" &&
      !Array.isArray(j) &&
      (j as { success?: unknown }).success === false &&
      typeof (j as { msg?: unknown }).msg === "string"
    ) {
      const obj = j as { code?: unknown; msg: string }
      const code = typeof obj.code === "number" ? obj.code : 500
      return { code, msg: obj.msg }
    }
  } catch {
    /* not JSON */
  }
  return undefined
}

/** Parse the error body the way the Z.AI API formats it (several shapes seen in the wild). */
function buildHttpError(bodyText: string, status: number): Error {
  let message = `HTTP ${status}`
  let parsed: Record<string, unknown> | undefined
  if (bodyText) {
    try {
      const j: unknown = JSON.parse(bodyText)
      if (j && typeof j === "object" && !Array.isArray(j)) {
        parsed = j as Record<string, unknown>
      }
      const candidate = parsed
        ? parsed.message ??
          (parsed.error as { message?: string } | undefined)?.message ??
          parsed.error ??
          parsed.msg
        : j
      message = typeof candidate === "string" ? candidate : JSON.stringify(candidate)
    } catch {
      message = bodyText.slice(0, 500)
    }
  }
  if (status === 401 || status === 403) {
    return new AuthError(`Z.AI authentication failed (${status}): ${message}`)
  }
  // Z.AI's content filter (code 1301) is triggered by the Coding Plan endpoint
  // when the account is out of balance — the "unsafe content" wording is
  // misleading. Detect this case and append a more helpful hint.
  const errorObj = parsed?.error as { code?: string } | undefined
  if (
    status === 400 &&
    parsed &&
    Array.isArray(parsed.contentFilter) &&
    errorObj?.code === "1301"
  ) {
    message =
      `${message}\n\nThis "contentFilter" 1301 error usually means the ` +
      `Z.AI Coding Plan is out of balance, not that the input is actually ` +
      `unsafe. Try Z_AI_BASE_URL=https://api.z.ai/api/palette/v1 (the palette ` +
      `endpoint bills per-call without a plan) or top up at ` +
      `https://z.ai/manage-apikey/apikey-list.`
  }
  return new ApiError(`Z.AI API error (${status}): ${message}`, status)
}

/**
 * Retry helper. Exponential backoff with jitter; honors isNonRetriable().
 * Exported so unit tests can call it directly with a synthetic function.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  baseMs: number,
  maxMs: number,
  jitterMs: number,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (isNonRetriable(error)) throw error
      if (attempt === maxRetries) break
      // Exponential backoff capped at maxMs, plus up to jitterMs of randomness.
      const exp = Math.min(maxMs, baseMs * 2 ** attempt)
      const delay = exp + Math.floor(Math.random() * (jitterMs + 1))
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  throw lastError
}
