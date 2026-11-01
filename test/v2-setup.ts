/**
 * v2Setup tests — the opencode 2.x promise-plugin bridge.
 *
 * Runs v2Setup against a stub v2 Context (capturing editor.add calls) and
 * asserts it re-registers the same tool set with generated JSON Schema
 * inputs, and that the execute bridge wraps v1 results as v2 `content`.
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { v2Setup } from "../src/plugin.ts"
import { assert, jsonResponse, mockFetch, runTests, withEnv } from "./harness.js"

interface AddedTool {
  name: string
  description: string
  input: unknown
  options: { codemode: false }
  execute: (input: any, context: { signal: AbortSignal }) => Promise<{ content: unknown; metadata?: unknown }>
}

/** Run v2Setup with a stub v2 plugin Context; returns everything editor.add saw. */
async function runSetup(directory: string): Promise<AddedTool[]> {
  const added: AddedTool[] = []
  await v2Setup({
    location: { directory },
    tool: {
      transform: async (callback) => {
        callback({
          add: (definition) => {
            added.push(definition as AddedTool)
          },
        })
      },
    },
  })
  return added
}

await runTests("v2-setup", {
  "registers all 13 tools with JSON Schema inputs": async () => {
    const added = await runSetup(process.cwd())
    assert.equal(added.length, 13)
    for (const t of added) {
      assert.equal(typeof t.name, "string", `tool ${t.name} has a name`)
      assert.ok(t.description.length > 0, `tool ${t.name} has a description`)
      assert.deepEqual(t.options, { codemode: false }, `tool ${t.name} options`)
      const schema = t.input as { type: string; properties: Record<string, unknown>; required?: string[] }
      assert.equal(schema.type, "object", `tool ${t.name} input is an object schema`)
      assert.ok(Object.keys(schema.properties).length > 0, `tool ${t.name} schema has properties`)
    }
    const readPage = added.find((t) => t.name === "zai_read_page")
    assert.ok(readPage, "zai_read_page registered")
    assert.ok((readPage!.input as { required: string[] }).required.includes("url"), "url is required")
  },

  "execute bridge wraps the v1 result as v2 content and passes the signal through": async () => {
    _resetConfigCacheForTests()
    await withEnv({ Z_AI_API_KEY: "test-key", ZAI_MCP_RETRY_COUNT: "0" }, async () => {
      const mock = mockFetch([jsonResponse({ reader_result: { content: "# hi", title: "Hi" } })])
      try {
        const added = await runSetup(process.cwd())
        const readPage = added.find((t) => t.name === "zai_read_page")!
        const ctrl = new AbortController()
        const result = await readPage.execute({ url: "https://example.com" }, { signal: ctrl.signal })
        // v1 reader returns { title, output } — the bridge unwraps to v2 content.
        assert.equal(result.content, "# hi")
        assert.equal(mock.calls.length, 1)
        assert.ok(mock.calls[0]?.init?.signal instanceof AbortSignal, "abort signal bridged to fetch")
      } finally {
        mock.restore()
      }
    })
  },
})
