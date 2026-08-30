/**
 * MCP-over-HTTP client tests — JSON-RPC envelope, session header capture,
 * both response modes (direct-JSON and SSE), id matching, error handling.
 *
 * Mocks globalThis.fetch; does NOT hit the network.
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { AuthError, McpError, McpTransportError } from "../src/errors.js"
import { McpHttpClient } from "../src/mcp.js"
import { assert, jsonResponse, mockFetch, runTests, textResponse, withEnv } from "./harness.js"

const TEST_ENV = {
  Z_AI_API_KEY: "test-key",
  Z_AI_TIMEOUT: "60000",
  ZAI_MCP_RETRY_COUNT: "2",
  ZAI_MCP_RETRY_BASE_MS: "1",
  ZAI_MCP_RETRY_MAX_MS: "5",
  ZAI_MCP_RETRY_JITTER_MS: "0",
}

interface CapturedRequest {
  jsonrpc: string
  id?: number
  method: string
  params?: unknown
}

function parseRequests(mock: ReturnType<typeof mockFetch>): CapturedRequest[] {
  return mock.calls.map((c) => JSON.parse(c.init?.body as string) as CapturedRequest)
}

/** Build an SSE-encoded response carrying one JSON-RPC payload. */
function sseResponse(payload: unknown, headers: Record<string, string> = {}): Response {
  const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`
  return textResponse(body, {
    headers: { "Content-Type": "text/event-stream", ...headers },
  })
}

/** Multi-event SSE response: noise events before the matching one. */
function sseMultiResponse(events: unknown[]): Response {
  const body = events
    .map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`)
    .join("")
  return textResponse(body, {
    headers: { "Content-Type": "text/event-stream" },
  })
}

await runTests("mcp", {
  "callTool performs initialize handshake then tools/call (JSON response)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        // initialize response
        jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "zread", version: "1" },
            capabilities: {},
          },
        }, { headers: { "Mcp-Session-Id": "sess-abc" } }),
        // notifications/initialized — server returns 202, no body
        new Response(null, { status: 202 }),
        // tools/call response
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [{ type: "text", text: "hello world" }],
            isError: false,
          },
        }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("search_doc", { repo_name: "x/y", query: "q" })
        assert.equal(out, "hello world")

        const requests = parseRequests(mock)
        assert.equal(requests.length, 3)
        assert.equal(requests[0]?.method, "initialize")
        assert.equal(requests[1]?.method, "notifications/initialized")
        assert.ok(!("id" in (requests[1] ?? {})), "notification must not have id")
        assert.equal(requests[2]?.method, "tools/call")
        assert.deepEqual((requests[2]?.params as { name: string }).name, "search_doc")
      } finally {
        mock.restore()
      }
    })
  },

  "Mcp-Session-Id is captured on initialize and echoed on subsequent calls": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "SESS-XYZ" } },
        ),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: "ok" }] },
        }),
      ])
      try {
        const client = new McpHttpClient()
        await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })

        // initialize call must NOT have the session header
        const initHeaders = new Headers(mock.calls[0]?.init?.headers)
        assert.equal(initHeaders.get("Mcp-Session-Id"), null)

        // tools/call call MUST echo the session header
        const callHeaders = new Headers(mock.calls[2]?.init?.headers)
        assert.equal(callHeaders.get("Mcp-Session-Id"), "SESS-XYZ")
      } finally {
        mock.restore()
      }
    })
  },

  "JSON-RPC id increments monotonically across calls": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        // First client: initialize (id 1), tools/call (id 2)
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s1" } }),
        new Response(null, { status: 202 }),
        jsonResponse({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "x" }] } }),
      ])
      try {
        const client = new McpHttpClient()
        await client.callTool("search_doc", { repo_name: "x/y", query: "q" })

        const requests = parseRequests(mock)
        // First request id is 1 (initialize); last is 2 (tools/call)
        assert.equal(requests[0]?.id, 1)
        assert.equal(requests[requests.length - 1]?.id, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "SSE response with a single event is parsed correctly": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        sseResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: "from-sse" }] },
        }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("search_doc", { repo_name: "x/y", query: "q" })
        assert.equal(out, "from-sse")
      } finally {
        mock.restore()
      }
    })
  },

  "SSE stream with multiple events extracts the one matching the id": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        sseMultiResponse([
          // noise: notification with no id
          { jsonrpc: "2.0", method: "notifications/progress", params: {} },
          // the actual response (id 2)
          {
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: "picked" }] },
          },
          // noise: a later event that should be ignored
          { jsonrpc: "2.0", id: 99, result: {} },
        ]),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("search_doc", { repo_name: "x/y", query: "q" })
        assert.equal(out, "picked")
      } finally {
        mock.restore()
      }
    })
  },

  "multiple text blocks are concatenated with newlines": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [
              { type: "text", text: "line1" },
              { type: "text", text: "line2" },
              { type: "text", text: "line3" },
            ],
          },
        }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(out, "line1\nline2\nline3")
      } finally {
        mock.restore()
      }
    })
  },

  "JSON-RPC error response throws McpError with code": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32602, message: "invalid params" },
        }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("search_doc", { repo_name: "x/y", query: "q" }),
          (err: unknown) => err instanceof McpError && err.code === -32602 && /invalid params/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "MCP result with isError=true throws McpError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [{ type: "text", text: "repo not found" }],
            isError: true,
          },
        }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("read_file", { repo_name: "a/b", file_path: "x" }),
          (err: unknown) => err instanceof McpError && /repo not found/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "handshake is cached: subsequent calls skip initialize": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        // First call: initialize + notification + tools/call
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        jsonResponse({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "first" }] } }),
        // Second call: just tools/call (no re-init)
        jsonResponse({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "second" }] } }),
      ])
      try {
        const client = new McpHttpClient()
        await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        await client.callTool("read_file", { repo_name: "a/b", file_path: "y" })

        const requests = parseRequests(mock)
        // 3 calls for first invocation + 1 for second = 4 total
        assert.equal(requests.length, 4)
        assert.equal(requests[3]?.method, "tools/call")
      } finally {
        mock.restore()
      }
    })
  },

  "HTTP 401 on the MCP endpoint throws AuthError with help URL (NOT McpError)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        // initialize succeeds with a session
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        // tools/call returns 401 (e.g. session expired)
        jsonResponse({ error: "unauthorized" }, { status: 401 }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("read_file", { repo_name: "a/b", file_path: "x" }),
          (err: unknown) => {
            if (!(err instanceof AuthError)) return false
            return /z\.ai\/manage-apikey/.test(err.message)
          },
        )
      } finally {
        mock.restore()
      }
    })
  },

  "HTTP 401 on initialize (bad key from the start) throws AuthError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      // initialize itself returns 401 — handshake never succeeds.
      const mock = mockFetch([
        jsonResponse({ error: "invalid api key" }, { status: 401 }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("read_file", { repo_name: "a/b", file_path: "x" }),
          (err: unknown) => err instanceof AuthError && /z\.ai\/manage-apikey/.test(err.message),
        )
        // Single initialize attempt — AuthError is non-retriable.
        assert.equal(mock.calls.length, 1)
      } finally {
        mock.restore()
      }
    })
  },

  "stale session: AuthError on tools/call resets the singleton state": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      // Simulate a session that expires mid-call: first call succeeds, second
      // call's tools/call returns 401. The next call should re-initialize.
      // (nextId is NOT reset by resetSession, so the third call's initialize
      // uses id=4 and its tools/call uses id=5 — see trace in mcp.ts.)
      const mock = mockFetch([
        // First call: init(id=1) + notification + tools/call(id=2, success)
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s1" } }),
        new Response(null, { status: 202 }),
        jsonResponse({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }] } }),
        // Second call: tools/call(id=3) returns 401 (session expired)
        jsonResponse({ error: "session expired" }, { status: 401 }),
        // Third call re-initializes: init(id=4) + notification + tools/call(id=5, recovered)
        jsonResponse({ jsonrpc: "2.0", id: 4, result: {} }, { headers: { "Mcp-Session-Id": "s2" } }),
        new Response(null, { status: 202 }),
        jsonResponse({ jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "recovered" }] } }),
      ])
      try {
        const client = new McpHttpClient()
        const first = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(first, "ok")
        // Second call fails with AuthError.
        await assert.rejects(
          () => client.callTool("read_file", { repo_name: "a/b", file_path: "x" }),
          (err: unknown) => err instanceof AuthError,
        )
        // Third call should succeed after re-init.
        const third = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(third, "recovered")
        // Verify a fresh initialize happened (id 4).
        const requests = parseRequests(mock)
        const initRequests = requests.filter((r) => r.method === "initialize")
        assert.equal(initRequests.length, 2, "expected two initialize handshakes")
        assert.equal(initRequests[1]?.id, 4)
      } finally {
        mock.restore()
      }
    })
  },

  "tools/call is retried on 503 then succeeds (uses withRetry)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        // initialize + notification
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        // First tools/call fails with 503
        jsonResponse({ error: "transient" }, { status: 503 }),
        // Retry succeeds
        jsonResponse({
          jsonrpc: "2.0",
          id: 3,
          result: { content: [{ type: "text", text: "recovered" }] },
        }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(out, "recovered")
        // Confirms withRetry fired: initialize + notification + 2 tools/call = 4 calls
        assert.equal(mock.calls.length, 4)
      } finally {
        mock.restore()
      }
    })
  },

  "JSON-RPC error (-32602 invalid params) is NOT retried": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32602, message: "invalid params" },
        }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("search_doc", { repo_name: "x/y", query: "q" }),
          (err: unknown) => err instanceof McpError && err.code === -32602,
        )
        // Single tools/call attempt — no retry.
        assert.equal(mock.calls.length, 3)
      } finally {
        mock.restore()
      }
    })
  },
})

await runTests("mcp — transport errors (empty / non-envelope body)", {
  "2xx with non-JSON-RPC gateway body throws McpTransportError that carries the body": async () => {
    _resetConfigCacheForTests()
    await withEnv({ ...TEST_ENV, ZAI_MCP_RETRY_COUNT: "0" }, async () => {
      // ZRead's gateway sometimes returns the error WITHOUT jsonrpc framing:
      // {"error":{"code":"1210","message":"{code:1001,...}"}}
      const gatewayBody = JSON.stringify({
        error: { code: "1210", message: '{"code":1001,"msg":"target not found, error: repo not found"}' },
      })
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        textResponse(gatewayBody, { headers: { "Content-Type": "application/json" } }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("search_doc", { repo_name: "x/y", query: "q" }),
          (err: unknown) => {
            if (!(err instanceof McpTransportError)) return false
            // The extracted server message AND the raw body must be present so
            // callers (isRepoNotIndexedError) can pattern-match "target not found".
            return /target not found/.test(err.message) && /1210/.test(err.message)
          },
        )
      } finally {
        mock.restore()
      }
    })
  },

  "2xx with empty body throws McpTransportError mentioning empty": async () => {
    _resetConfigCacheForTests()
    await withEnv({ ...TEST_ENV, ZAI_MCP_RETRY_COUNT: "0" }, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      ])
      try {
        const client = new McpHttpClient()
        await assert.rejects(
          () => client.callTool("read_file", { repo_name: "a/b", file_path: "x" }),
          (err: unknown) => err instanceof McpTransportError && /empty/i.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "McpTransportError is retried (transient) and succeeds on retry": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        // First tools/call: empty 200 body → McpTransportError (retriable)
        new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
        // Retry: success
        jsonResponse({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "recovered" }] } }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(out, "recovered")
        // init + notification + 2 tools/call attempts = 4 calls
        assert.equal(mock.calls.length, 4)
      } finally {
        mock.restore()
      }
    })
  },

  "SSE event with no trailing blank-line terminator still parses": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      // Server sends the event and ends the stream WITHOUT the final \n\n
      // (a long-lived SSE connection that we read to EOF via .text()).
      const body = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "ok" }] },
      })}`
      const mock = mockFetch([
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s" } }),
        new Response(null, { status: 202 }),
        textResponse(body, { headers: { "Content-Type": "text/event-stream" } }),
      ])
      try {
        const client = new McpHttpClient()
        const out = await client.callTool("read_file", { repo_name: "a/b", file_path: "x" })
        assert.equal(out, "ok")
      } finally {
        mock.restore()
      }
    })
  },
})
