/**
 * Reader tool tests — URL/params propagation, error paths, format flags.
 * Mirrors test/search.ts structure.
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { ApiError } from "../src/errors.js"
import { readerTool } from "../src/reader.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, withEnv } from "./harness.js"

const TEST_ENV = { Z_AI_API_KEY: "test-key", ZAI_MCP_RETRY_COUNT: "0" }

await runTests("reader", {
  "request body has url and defaults (return_format=markdown, retain_images=true)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ reader_result: { content: "# hi", title: "Hi" } }),
      ])
      try {
        await readerTool.execute({ url: "https://example.com" }, makeToolContext())
        const body = JSON.parse(mock.calls[0]?.init?.body as string)
        assert.equal(body.url, "https://example.com")
        assert.equal(body.return_format, "markdown")
        assert.equal(body.retain_images, true)
        assert.equal(body.with_links_summary, false)
      } finally {
        mock.restore()
      }
    })
  },

  "return_format=text and other flags propagate": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ reader_result: { content: "hi" } }),
      ])
      try {
        await readerTool.execute(
          {
            url: "https://example.com/x",
            return_format: "text",
            retain_images: false,
            with_links_summary: true,
            timeout: 30,
            no_cache: true,
          },
          makeToolContext(),
        )
        const body = JSON.parse(mock.calls[0]?.init?.body as string)
        assert.equal(body.return_format, "text")
        assert.equal(body.retain_images, false)
        assert.equal(body.with_links_summary, true)
        assert.equal(body.timeout, 30)
        assert.equal(body.no_cache, true)
      } finally {
        mock.restore()
      }
    })
  },

  "missing reader_result throws ApiError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({})])
      try {
        await assert.rejects(
          () => readerTool.execute({ url: "https://example.com" }, makeToolContext()),
          (err: unknown) => err instanceof ApiError && /no content/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "reader_result with empty content throws ApiError": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ reader_result: { content: "" } })])
      try {
        await assert.rejects(
          () => readerTool.execute({ url: "https://example.com" }, makeToolContext()),
          (err: unknown) => err instanceof ApiError,
        )
      } finally {
        mock.restore()
      }
    })
  },

  "title from response falls back to URL": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({ reader_result: { content: "body content" } }),
      ])
      try {
        const result = await readerTool.execute(
          { url: "https://example.com/page" },
          makeToolContext(),
        )
        const obj = result as { title?: string; output: string }
        assert.equal(obj.title, "Read — https://example.com/page")
        assert.equal(obj.output, "body content")
      } finally {
        mock.restore()
      }
    })
  },

  "response title is preferred over URL fallback": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({
          reader_result: { content: "body", title: "Real Title" },
        }),
      ])
      try {
        const result = await readerTool.execute(
          { url: "https://example.com/x" },
          makeToolContext(),
        )
        assert.equal((result as { title?: string }).title, "Read — Real Title")
      } finally {
        mock.restore()
      }
    })
  },
})
