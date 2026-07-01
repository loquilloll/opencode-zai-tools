/**
 * HTTP client tests — retry behaviour, error mapping, Authorization header.
 *
 * Mocks globalThis.fetch; does NOT hit the network.
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { ApiError, AuthError, TimeoutError } from "../src/errors.js"
import { ZaiHttpClient, withRetry } from "../src/http.js"
import { assert, jsonResponse, mockFetch, runTests, withEnv } from "./harness.js"

const TEST_ENV = {
  Z_AI_API_KEY: "test-key",
  Z_AI_TIMEOUT: "60000",
  ZAI_MCP_RETRY_COUNT: "2",
  ZAI_MCP_RETRY_BASE_MS: "1",
  ZAI_MCP_RETRY_MAX_MS: "5",
  ZAI_MCP_RETRY_JITTER_MS: "0",
}

await runTests("http", {
  "Authorization header is set as Bearer": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ ok: true })])
      try {
        const client = new ZaiHttpClient()
        await client.post("/web_search", { search_query: "x" })
        assert.equal(mock.calls.length, 1)
        const headers = new Headers(mock.calls[0]?.init?.headers)
        assert.equal(headers.get("Authorization"), "Bearer test-key")
        assert.equal(headers.get("Content-Type"), "application/json")
      } finally {
        mock.restore()
      }
    })
  },

  "POST body is JSON-encoded and URL is correct": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ result: 1 })])
      try {
        const client = new ZaiHttpClient()
        const out = await client.post<{ result: number }>("/reader", { url: "https://x" })
        assert.deepEqual(out, { result: 1 })
        assert.equal(mock.calls[0]?.url, "https://api.z.ai/api/coding/paas/v4/reader")
        assert.equal(mock.calls[0]?.init?.body, JSON.stringify({ url: "https://x" }))
      } finally {
        mock.restore()
      }
    })
  },

  "401 throws AuthError and is NOT retried": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ error: { message: "invalid api key" } }, { status: 401 }),
      ])
      try {
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", { search_query: "x" }),
          (err: unknown) => err instanceof AuthError,
        )
        // Critical: only one attempt despite retryCount=2.
        assert.equal(mock.calls.length, 1)
      } finally {
        mock.restore()
      }
    })
  },

  "5xx is retried up to retryCount then throws ApiError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ err: "boom" }, { status: 503 }),
        jsonResponse({ err: "boom" }, { status: 503 }),
        jsonResponse({ err: "boom" }, { status: 503 }),
      ])
      try {
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", { search_query: "x" }),
          (err: unknown) => err instanceof ApiError && err.status === 503,
        )
        // Initial + 2 retries = 3 attempts.
        assert.equal(mock.calls.length, 3)
      } finally {
        mock.restore()
      }
    })
  },

  "4xx (non-auth) is NOT retried": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ error: "bad request" }, { status: 400 }),
      ])
      try {
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", { search_query: "x" }),
          (err: unknown) => err instanceof ApiError && err.status === 400,
        )
        assert.equal(mock.calls.length, 1)
      } finally {
        mock.restore()
      }
    })
  },

  "contentFilter 1301 error appends palette-endpoint hint": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse(
          {
            contentFilter: [{ level: 2, role: "user" }],
            error: {
              code: "1301",
              message:
                "System detected potentially unsafe or sensitive content in input or generation.",
            },
          },
          { status: 400 },
        ),
      ])
      try {
        const client = new ZaiHttpClient()
        const err = await client
          .post("/chat/completions", {})
          .catch((e: unknown) => e as ApiError)
        assert.ok(err instanceof ApiError)
        assert.equal(err.status, 400)
        // The hint should mention both the palette URL and the manage-apikey URL.
        assert.match(err.message, /palette\/v1/)
        assert.match(err.message, /manage-apikey/)
      } finally {
        mock.restore()
      }
    })
  },

  "gateway-wrapped error (200 OK with {success:false, code, msg}) throws ApiError": async () => {
    _resetConfigCacheForTests()
    // Use retryCount=2 + queue 3 responses: the wrapped code is 500, so the
    // error is retriable. Verifies the wrapped-error detection fires AND
    // retries don't change the outcome.
    await withEnv({ ...TEST_ENV, ZAI_MCP_RETRY_COUNT: "2" }, async () => {
      // Use a function so each retry attempt gets a fresh Response (bodies
      // are single-use).
      const makeWrapped = () =>
        jsonResponse(
          { code: 500, msg: "404 NOT_FOUND", success: false },
          { status: 200 },
        )
      const mock = mockFetch([makeWrapped, makeWrapped, makeWrapped])
      try {
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", { search_query: "x" }),
          (err: unknown) =>
            err instanceof ApiError &&
            err.status === 500 &&
            /404 NOT_FOUND/.test(err.message) &&
            /Z\.AI gateway error/.test(err.message),
        )
        // Initial + 2 retries = 3 attempts (status 500 is retriable).
        assert.equal(mock.calls.length, 3)
      } finally {
        mock.restore()
      }
    })
  },

  "non-JSON 200 response throws a clear ApiError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        new Response("not json at all", { status: 200 }),
      ])
      try {
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", { search_query: "x" }),
          (err: unknown) =>
            err instanceof ApiError && /not valid JSON/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "429 is retried (rate-limit is considered transient)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ error: "rate limited" }, { status: 429 }),
        jsonResponse({ ok: true }),
      ])
      try {
        const client = new ZaiHttpClient()
        const out = await client.post<{ ok: boolean }>("/web_search", { search_query: "x" })
        assert.equal(out.ok, true)
        assert.equal(mock.calls.length, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "408 (request timeout) is retried": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ error: "timeout" }, { status: 408 }),
        jsonResponse({ ok: true }),
      ])
      try {
        const client = new ZaiHttpClient()
        const out = await client.post<{ ok: boolean }>("/web_search", { search_query: "x" })
        assert.equal(out.ok, true)
        assert.equal(mock.calls.length, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "success after one retry": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ err: "transient" }, { status: 503 }),
        jsonResponse({ ok: true }),
      ])
      try {
        const client = new ZaiHttpClient()
        const out = await client.post<{ ok: boolean }>("/web_search", { search_query: "x" })
        assert.equal(out.ok, true)
        assert.equal(mock.calls.length, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "outer AbortSignal aborts with TimeoutError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const original = globalThis.fetch
      globalThis.fetch = (() =>
        new Promise((_resolve, reject) => {
          const err = new Error("aborted")
          err.name = "AbortError"
          reject(err)
        })) as typeof fetch
      try {
        const ctrl = new AbortController()
        ctrl.abort()
        const client = new ZaiHttpClient()
        await assert.rejects(
          () => client.post("/web_search", {}, { signal: ctrl.signal }),
          (err: unknown) => err instanceof TimeoutError,
        )
      } finally {
        globalThis.fetch = original
      }
    })
  },

  "withRetry: non-retriable errors throw immediately": async () => {
    let calls = 0
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls++
            throw new AuthError("nope")
          },
          3,
          1,
          10,
          0,
        ),
      (err: unknown) => err instanceof AuthError,
    )
    assert.equal(calls, 1)
  },

  "withRetry: returns value without retry on success": async () => {
    let calls = 0
    const out = await withRetry(
      async () => {
        calls++
        return "ok"
      },
      3,
      1,
      10,
      0,
    )
    assert.equal(out, "ok")
    assert.equal(calls, 1)
  },
})
