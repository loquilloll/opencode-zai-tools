/**
 * Search tool tests — request body shape and result formatting.
 * Also covers format.ts (markdown formatter).
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { searchTool } from "../src/search.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, withEnv } from "./harness.js"

const TEST_ENV = {
  Z_AI_API_KEY: "test-key",
  ZAI_MCP_RETRY_COUNT: "0",
}

const makeContext = () => makeToolContext()

await runTests("search", {
  "request body has search_engine=search-prime and the query": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ search_result: [] }),
      ])
      try {
        await searchTool.execute({ query: "react 19" }, makeContext())
        const body = JSON.parse(mock.calls[0]?.init?.body as string)
        assert.equal(body.search_engine, "search-prime")
        assert.equal(body.search_query, "react 19")
      } finally {
        mock.restore()
      }
    })
  },

  "domain and recency filters are propagated": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ search_result: [] }),
      ])
      try {
        await searchTool.execute(
          {
            query: "node security",
            domain_filter: "nodejs.org",
            recency_filter: "oneWeek",
          },
          makeContext(),
        )
        const body = JSON.parse(mock.calls[0]?.init?.body as string)
        assert.equal(body.search_domain_filter, "nodejs.org")
        assert.equal(body.search_recency_filter, "oneWeek")
      } finally {
        mock.restore()
      }
    })
  },

  "count is sent to the API and slices the response": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const many = Array.from({ length: 5 }, (_, i) => ({
        title: `t${i}`,
        content: `c${i}`,
        link: `https://x/${i}`,
        media: "",
        icon: "",
        refer: "",
      }))
      const mock = mockFetch([jsonResponse({ search_result: many })])
      try {
        const result = await searchTool.execute({ query: "q", count: 2 }, makeContext())
        const body = JSON.parse(mock.calls[0]?.init?.body as string)
        assert.equal(body.count, 2)
        // Result is the structured ToolResult object.
        assert.equal(typeof result, "object")
        const metadata = (result as { metadata?: { count?: number } }).metadata
        assert.equal(metadata?.count, 2)
      } finally {
        mock.restore()
      }
    })
  },

  "empty results return a friendly 'no results' message": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ search_result: [] })])
      try {
        const result = await searchTool.execute({ query: "q" }, makeContext())
        const out = (result as { output: string }).output
        assert.match(out, /No results found/)
      } finally {
        mock.restore()
      }
    })
  },

  "results are formatted as a ranked markdown list": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({
          search_result: [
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
          ],
        }),
      ])
      try {
        const result = await searchTool.execute({ query: "q" }, makeContext())
        const out = (result as { output: string }).output
        assert.match(out, /### 1\. First/)
        assert.match(out, /### 2\. Second/)
        assert.match(out, /2024-01-01/)
        assert.match(out, /First summary\./)
      } finally {
        mock.restore()
      }
    })
  },
})
