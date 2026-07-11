/**
 * Search tool tests — MCP `web_search_prime` tool invocation, argument
 * propagation, double-encoded response parsing, and result formatting.
 * Also covers format.ts (markdown formatter).
 *
 * Mocks the MCP-over-HTTP handshake (initialize + notification + tools/call);
 * does NOT hit the network.
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { searchTool } from "../src/search.js"
import { _resetMcpClientForTests } from "../src/mcp.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, withEnv } from "./harness.js"

const TEST_ENV = {
  Z_AI_API_KEY: "test-key",
  ZAI_MCP_RETRY_COUNT: "0",
}

const makeContext = () => makeToolContext()

/** The MCP envelope for a successful `web_search_prime` tools/call. */
function webSearchCallResponse(results: unknown[]): Response {
  // The live server returns content[0].text as a double-JSON-encoded array
  // (JSON.parse once → string, twice → array). Reproduce that exactly.
  const text = JSON.stringify(JSON.stringify(results))
  return jsonResponse({
    jsonrpc: "2.0",
    id: 2,
    result: {
      content: [{ type: "text", text }],
      isError: false,
    },
  })
}

/**
 * Queue the full 3-response MCP handshake (initialize → 202 → tools/call) with
 * the given search results in the final tools/call response.
 */
function mockMcpSearch(results: unknown[]) {
  return mockFetch([
    // initialize
    jsonResponse(
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "mcp-web-search-prime", version: "0.0.1" },
          capabilities: {},
        },
      },
      { headers: { "Mcp-Session-Id": "sess-test" } },
    ),
    // notifications/initialized — accepted, no body
    new Response(null, { status: 202 }),
    // tools/call
    webSearchCallResponse(results),
  ])
}

/** Parse the tools/call request body to read the MCP tool name + arguments. */
function readToolCall(mock: ReturnType<typeof mockFetch>): { name: string; args: Record<string, unknown> } {
  // The tools/call is the 3rd (index 2) request in the handshake.
  const callBody = JSON.parse(mock.calls[2]?.init?.body as string) as {
    method: string
    params?: { name?: string; arguments?: Record<string, unknown> }
  }
  return {
    name: callBody.params?.name ?? "",
    args: callBody.params?.arguments ?? {},
  }
}

await runTests("search", {
  "calls the web_search_prime MCP tool with the query": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([])
      try {
        await searchTool.execute({ query: "react 19" }, makeContext())
        const { name, args } = readToolCall(mock)
        assert.equal(name, "web_search_prime")
        assert.equal(args.search_query, "react 19")
        // search_engine is NOT sent — it's implied by the tool name now.
        assert.equal("search_engine" in args, false)
      } finally {
        mock.restore()
      }
    })
  },

  "the request targets the web_search_prime MCP endpoint": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([])
      try {
        await searchTool.execute({ query: "q" }, makeContext())
        for (const call of mock.calls) {
          assert.match(call.url, /\/mcp\/web_search_prime\/mcp$/)
        }
      } finally {
        mock.restore()
      }
    })
  },

  "domain, recency, content_size and location filters are propagated": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([])
      try {
        await searchTool.execute(
          {
            query: "node security",
            domain_filter: "nodejs.org",
            recency_filter: "oneWeek",
            content_size: "high",
            location: "us",
          },
          makeContext(),
        )
        const { args } = readToolCall(mock)
        assert.equal(args.search_domain_filter, "nodejs.org")
        assert.equal(args.search_recency_filter, "oneWeek")
        assert.equal(args.content_size, "high")
        assert.equal(args.location, "us")
      } finally {
        mock.restore()
      }
    })
  },

  "optional filters are omitted when not provided": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([])
      try {
        await searchTool.execute({ query: "q" }, makeContext())
        const { args } = readToolCall(mock)
        assert.equal("search_domain_filter" in args, false)
        assert.equal("search_recency_filter" in args, false)
        assert.equal("content_size" in args, false)
        assert.equal("location" in args, false)
      } finally {
        mock.restore()
      }
    })
  },

  "count slices the results client-side": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const many = Array.from({ length: 5 }, (_, i) => ({
        title: `t${i}`,
        content: `c${i}`,
        link: `https://x/${i}`,
      }))
      const mock = mockMcpSearch(many)
      try {
        const result = await searchTool.execute({ query: "q", count: 2 }, makeContext())
        // The MCP tool receives no `count` (it has no such param); slicing is
        // applied to the returned entries instead.
        const { args } = readToolCall(mock)
        assert.equal("count" in args, false)
        const metadata = (result as { metadata?: { count?: number } }).metadata
        assert.equal(metadata?.count, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "empty results return a friendly 'no results' message": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([])
      try {
        const result = await searchTool.execute({ query: "q" }, makeContext())
        const out = (result as { output: string }).output
        assert.match(out, /No results found/)
      } finally {
        mock.restore()
      }
    })
  },

  "double-encoded response is parsed into ranked entries": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockMcpSearch([
        {
          title: "First",
          content: "First summary.",
          link: "https://a.example",
          media: "a.example",
          publish_date: "2024-01-01",
        },
        {
          title: "Second",
          content: "Second summary.",
          link: "https://b.example",
        },
      ])
      try {
        const result = await searchTool.execute({ query: "q" }, makeContext())
        const out = (result as { output: string }).output
        assert.match(out, /### 1\. First/)
        assert.match(out, /### 2\. Second/)
        assert.match(out, /2024-01-01/)
        assert.match(out, /First summary\./)
        assert.match(out, /https:\/\/a\.example/)
      } finally {
        mock.restore()
      }
    })
  },

  "non-array / unparseable response throws ApiError": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      // Hand-rolled handshake returning garbage text (not JSON).
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: "not json at all" }] },
        }),
      ])
      try {
        await assert.rejects(
          () => searchTool.execute({ query: "q" }, makeContext()),
          (err: unknown) =>
            err instanceof Error && /unparseable response/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },
})
