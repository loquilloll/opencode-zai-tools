/**
 * Repo tool tests — covers the ASCII-tree parser, normalizeDirPath,
 * collectTreeSnapshots (BFS depth expansion + abort + cycle dedup),
 * validateRepo (called via the tool), and the singleton behavior.
 *
 * Mocks the MCP client at the boundary (no fetch, no network).
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { TimeoutError, ValidationError } from "../src/errors.js"
import { _setGhTokenProviderForTests } from "../src/github.js"
import {
  collectTreeSnapshots,
  extractImmediateDirectories,
  extractStructureBlock,
  normalizeDirPath,
  repoTools,
  type RepoMcpClientLike,
} from "../src/repo.js"
import { _resetMcpClientForTests } from "../src/mcp.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, textResponse, withEnv } from "./harness.js"

const TEST_ENV = { Z_AI_API_KEY: "test-key", ZAI_MCP_RETRY_COUNT: "0" }

// A directory tree fixture returned by `get_repo_structure` (matches the
// ASCII-tree format the ZRead MCP server actually emits, including the
// <structure> wrapper).
const TREE_WITH_DIRS = `<structure>
├── .file.ts
├── src/
├── docs/
└── README.md
</structure>`

const TREE_LEAF = `<structure>
├── index.ts
└── utils.ts
</structure>`

await runTests("repo — ASCII parser", {
  "extractStructureBlock unwraps the <structure> tag": async () => {
    // Use a prefix-free fixture here — extractStructureBlock just unwraps
    // tags; it doesn't care about ASCII tree characters.
    const lines = extractStructureBlock("<structure>\n.file.ts\nsrc/\nREADME.md\n</structure>")
    assert.deepEqual(lines, [".file.ts", "src/", "README.md"])
  },

  "extractStructureBlock falls back to plain text when no <structure> tag": async () => {
    const lines = extractStructureBlock("foo\nbar\n")
    assert.deepEqual(lines, ["foo", "bar"])
  },

  "extractStructureBlock tolerates CRLF line endings": async () => {
    const crlf = "<structure>\r\nsrc/\r\ndocs/\r\n</structure>"
    const lines = extractStructureBlock(crlf)
    assert.deepEqual(lines, ["src/", "docs/"])
  },

  "extractImmediateDirectories returns only top-level dirs (depth-0)": async () => {
    const dirs = extractImmediateDirectories(TREE_WITH_DIRS, "")
    assert.deepEqual(dirs, ["src", "docs"])
  },

  "extractImmediateDirectories prefixes basePath": async () => {
    const dirs = extractImmediateDirectories(TREE_WITH_DIRS, "packages")
    assert.deepEqual(dirs, ["packages/src", "packages/docs"])
  },

  "extractImmediateDirectories ignores deeper-nested dirs (level > 0)": async () => {
    const tree = `<structure>
├── src/
│   ├── nested1/
│   │   └── nested2/
│   └── file.ts
</structure>`
    const dirs = extractImmediateDirectories(tree, "")
    assert.deepEqual(dirs, ["src"])
  },

  "extractImmediateDirectories handles non-directory entries": async () => {
    const tree = `<structure>
├── file.ts
├── othersrc/
├── deep/
└── README.md
</structure>`
    const dirs = extractImmediateDirectories(tree, "")
    assert.deepEqual(dirs, ["othersrc", "deep"])
  },

  "normalizeDirPath strips slashes and dot": async () => {
    assert.equal(normalizeDirPath("/foo/bar/"), "foo/bar")
    assert.equal(normalizeDirPath("./"), undefined)
    assert.equal(normalizeDirPath("/"), undefined)
    assert.equal(normalizeDirPath("."), undefined)
    assert.equal(normalizeDirPath(undefined), undefined)
    assert.equal(normalizeDirPath("  /packages/  "), "packages")
  },
})

await runTests("repo — collectTreeSnapshots BFS", {
  "depth=1 fetches only the root": async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const client: RepoMcpClientLike = {
      async callTool(name, args) {
        calls.push({ name, args })
        return TREE_WITH_DIRS
      },
    }
    const out = await collectTreeSnapshots(client, "a/b", undefined, 1, new AbortController().signal)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.name, "get_repo_structure")
    assert.deepEqual(calls[0]?.args, { repo_name: "a/b" })
    assert.equal(out.length, 1)
    assert.equal(out[0]?.path, "/")
  },

  "depth=2 expands immediate subdirectories (BFS)": async () => {
    const calls: Array<{ args: Record<string, unknown> }> = []
    const client: RepoMcpClientLike = {
      async callTool(_name, args) {
        calls.push({ args })
        // Root returns dirs src/ + docs/; subdirs return leaf trees.
        const dirPath = args.dir_path
        if (!dirPath) return TREE_WITH_DIRS
        return TREE_LEAF
      },
    }
    const out = await collectTreeSnapshots(client, "a/b", undefined, 2, new AbortController().signal)
    // 1 root call + 2 subdir calls (src, docs)
    assert.equal(calls.length, 3)
    assert.equal(out.length, 3)
    assert.equal(out[0]?.path, "/")
    assert.equal(out[1]?.path, "src")
    assert.equal(out[2]?.path, "docs")
  },

  "depth=3 does not recurse past depth (subdir leaves have no children)": async () => {
    const client: RepoMcpClientLike = {
      async callTool() {
        return TREE_WITH_DIRS // every dir contains src/ + docs/
      },
    }
    const out = await collectTreeSnapshots(client, "a/b", undefined, 3, new AbortController().signal)
    // Root + src + docs + src/src + src/docs + docs/src + docs/docs = 7
    assert.equal(out.length, 7)
  },

  "abort signal throws TimeoutError": async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const client: RepoMcpClientLike = {
      async callTool() {
        return TREE_WITH_DIRS
      },
    }
    await assert.rejects(
      () => collectTreeSnapshots(client, "a/b", undefined, 1, ctrl.signal),
      (err: unknown) => err instanceof TimeoutError,
    )
  },

  "basePath scopes the BFS": async () => {
    const calls: Array<{ args: Record<string, unknown> }> = []
    const client: RepoMcpClientLike = {
      async callTool(_name, args) {
        calls.push({ args })
        // Always return a tree with subdirs so expansion happens at every level.
        return TREE_WITH_DIRS
      },
    }
    const out = await collectTreeSnapshots(client, "a/b", "packages", 2, new AbortController().signal)
    assert.equal(calls[0]?.args.dir_path, "packages")
    // Root(packages) + packages/src + packages/docs = 3
    assert.equal(out.length, 3)
    assert.equal(out[1]?.path, "packages/src")
  },

  "duplicate paths are deduped via the seen set": async () => {
    // If the server returns the same subdir name twice (shouldn't, but
    // defensively), the BFS must not loop forever.
    const weird = `<structure>
├── src/
└── src/
</structure>`
    const client: RepoMcpClientLike = {
      async callTool() {
        return weird
      },
    }
    const out = await collectTreeSnapshots(client, "a/b", undefined, 2, new AbortController().signal)
    // root + src (deduped) = 2 snapshots
    assert.equal(out.length, 2)
  },
})

await runTests("repo — tools", {
  "zai_repo_search rejects invalid repo names": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      await assert.rejects(
        () => repoTools.zai_repo_search.execute({ repo: "no-slash", query: "q" }, makeToolContext()),
        (err: unknown) => err instanceof ValidationError,
      )
      await assert.rejects(
        () => repoTools.zai_repo_search.execute({ repo: "has space/x", query: "q" }, makeToolContext()),
        (err: unknown) => err instanceof ValidationError,
      )
      await assert.rejects(
        () => repoTools.zai_repo_search.execute({ repo: "../etc/passwd", query: "q" }, makeToolContext()),
        (err: unknown) => err instanceof ValidationError,
      )
    })
  },

  "zai_repo_read_file rejects empty path": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      await assert.rejects(
        () => repoTools.zai_repo_read_file.execute({ repo: "a/b", path: "  " }, makeToolContext()),
        (err: unknown) => err instanceof ValidationError,
      )
    })
  },

  "zai_repo_tree invokes the singleton MCP client (depth 1)": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: TREE_WITH_DIRS }] },
        }),
      ])
      try {
        const result = await repoTools.zai_repo_tree.execute(
          { repo: "facebook/react", depth: 1 },
          makeToolContext(),
        )
        const out = (result as { output: string }).output
        assert.match(out, /src\//)
      } finally {
        mock.restore()
      }
    })
  },
})

/**
 * Helpers for the GitHub-fallback wiring tests. The MCP client and the GitHub
 * fallback both use global `fetch`, so one mock queue serves both: the first
 * 3 entries are the MCP handshake (initialize → 202 → tools/call isError), and
 * any 4th+ entry is the GitHub fallback call.
 */
function mcpNotIndexedResponses(toolCallId: number): Response[] {
  return [
    jsonResponse(
      { jsonrpc: "2.0", id: 1, result: {} },
      { headers: { "Mcp-Session-Id": "s" } },
    ),
    new Response(null, { status: 202 }),
    jsonResponse({
      jsonrpc: "2.0",
      id: toolCallId,
      result: {
        content: [{ type: "text", text: '{"code":1001,"msg":"target not found, error: repo not found"}' }],
        isError: true,
      },
    }),
  ]
}

// Hermetic GitHub-fallback tests: stub the `gh` CLI token provider off so the
// env var is the sole token source. Otherwise these tests would spawn the
// real `gh` on the host machine (slow + environment-coupled), and the "no
// token" cases would break wherever `gh` happens to be authenticated.
_setGhTokenProviderForTests(async () => undefined)

await runTests("repo — GitHub fallback when ZRead hasn't indexed a repo", {
  "zai_repo_read_file falls back to raw.githubusercontent (HEAD ref)": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        ...mcpNotIndexedResponses(2),
        textResponse("name = \"parakeet-rs\"\n"),
      ])
      try {
        const result = await repoTools.zai_repo_read_file.execute(
          { repo: "altunenes/parakeet-rs", path: "Cargo.toml" },
          makeToolContext(),
        )
        const r = result as { title: string; output: string }
        assert.match(r.output, /parakeet-rs/)
        assert.match(r.title, /via GitHub/)
        // 3 MCP fetches + 1 GitHub fetch.
        assert.equal(mock.calls.length, 4)
        assert.match(
          mock.calls[3]?.url ?? "",
          /raw\.githubusercontent\.com\/altunenes\/parakeet-rs\/HEAD\/Cargo\.toml$/,
        )
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_read_file rethrows non-1001 MCP errors (no fallback)": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        // A generic isError (NOT repo-not-found) must not trigger fallback.
        jsonResponse({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [{ type: "text", text: "file not found in repo" }],
            isError: true,
          },
        }),
      ])
      try {
        await assert.rejects(
          () =>
            repoTools.zai_repo_read_file.execute(
              { repo: "facebook/react", path: "nope.md" },
              makeToolContext(),
            ),
          (err: unknown) => err instanceof Error && /file not found in repo/.test(err.message),
        )
        // Only the 3 MCP calls happened — no GitHub fetch.
        assert.equal(mock.calls.length, 3)
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_tree falls back to git-trees and renders a depth-1 tree": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        ...mcpNotIndexedResponses(2),
        jsonResponse({
          tree: [
            { path: "src", type: "tree" },
            { path: "src/index.ts", type: "blob" },
            { path: "README.md", type: "blob" },
            { path: "docs", type: "tree" },
          ],
          truncated: false,
        }),
      ])
      try {
        const result = await repoTools.zai_repo_tree.execute(
          { repo: "altunenes/parakeet-rs", depth: 1 },
          makeToolContext(),
        )
        const r = result as { title: string; output: string }
        assert.match(r.output, /src\//)
        assert.match(r.output, /docs\//)
        assert.match(r.output, /README\.md/)
        assert.match(r.title, /via GitHub/)
        // depth-1 prunes nested files.
        assert.doesNotMatch(r.output, /index\.ts/)
        assert.match(
          mock.calls[3]?.url ?? "",
          /api\.github\.com\/repos\/altunenes\/parakeet-rs\/git\/trees\/HEAD\?recursive=1$/,
        )
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_tree fallback honors depth>1 in a single GitHub call": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        ...mcpNotIndexedResponses(2),
        jsonResponse({
          tree: [
            { path: "src", type: "tree" },
            { path: "src/index.ts", type: "blob" },
            { path: "src/sub", type: "tree" },
            { path: "src/sub/deep.ts", type: "blob" },
          ],
          truncated: false,
        }),
      ])
      try {
        const result = await repoTools.zai_repo_tree.execute(
          { repo: "a/b", depth: 2 },
          makeToolContext(),
        )
        const out = (result as { output: string }).output
        assert.match(out, /index\.ts/)
        assert.match(out, /sub\//)
        // depth 2 prunes the 3-segment-deep file.
        assert.doesNotMatch(out, /deep\.ts/)
        // Still only ONE GitHub call (no BFS).
        assert.equal(mock.calls.length, 4)
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_tree fallback notes truncation": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        ...mcpNotIndexedResponses(2),
        jsonResponse({ tree: [{ path: "a", type: "blob" }], truncated: true }),
      ])
      try {
        const result = await repoTools.zai_repo_tree.execute(
          { repo: "a/b", depth: 1 },
          makeToolContext(),
        )
        const out = (result as { output: string }).output
        assert.match(out, /truncated/i)
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_search without a token returns actionable guidance (no GitHub call)": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([...mcpNotIndexedResponses(2)])
      try {
        await assert.rejects(
          () =>
            repoTools.zai_repo_search.execute(
              { repo: "thewh1teagle/sona", query: "diarize" },
              makeToolContext(),
            ),
          (err: unknown) =>
            err instanceof Error &&
            /not indexed/i.test(err.message) &&
            /GITHUB_TOKEN/.test(err.message) &&
            /zai_repo_read_file/.test(err.message),
        )
        // No GitHub search call was made.
        assert.equal(mock.calls.length, 3)
      } finally {
        mock.restore()
      }
    })
  },

  "zai_repo_search with a token falls back to GitHub code search": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "tok-123" }, async () => {
      const mock = mockFetch([
        ...mcpNotIndexedResponses(2),
        jsonResponse({
          total_count: 1,
          items: [{ path: "src/lib.rs", html_url: "https://github.com/a/b/blob/HEAD/src/lib.rs" }],
        }),
      ])
      try {
        const result = await repoTools.zai_repo_search.execute(
          { repo: "a/b", query: "diarize" },
          makeToolContext(),
        )
        const r = result as { title: string; output: string }
        assert.match(r.title, /via GitHub/)
        assert.match(r.output, /src\/lib\.rs/)
        assert.match(mock.calls[3]?.url ?? "", /search\/code/)
      } finally {
        mock.restore()
      }
    })
  },
})

await runTests("repo — GitHub fallback on MCP transport failure (empty/garbled body)", {
  "read_file falls back when ZRead returns an empty 200 body": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        // tools/call returns 200 with an EMPTY body → McpTransportError.
        new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
        // GitHub raw fallback.
        textResponse("name = \"parakeet-rs\"\n"),
      ])
      try {
        const result = await repoTools.zai_repo_read_file.execute(
          { repo: "altunenes/parakeet-rs", path: "Cargo.toml" },
          makeToolContext(),
        )
        const r = result as { title: string; output: string }
        assert.match(r.output, /parakeet-rs/)
        assert.match(r.title, /via GitHub/)
        assert.match(
          mock.calls[3]?.url ?? "",
          /raw\.githubusercontent\.com\/altunenes\/parakeet-rs\/HEAD\/Cargo\.toml$/,
        )
      } finally {
        mock.restore()
      }
    })
  },

  "read_file falls back when ZRead returns a non-envelope gateway body": async () => {
    _resetConfigCacheForTests()
    _resetMcpClientForTests()
    await withEnv({ ...TEST_ENV, GITHUB_TOKEN: "" }, async () => {
      // The gateway returns the 1001 error WITHOUT jsonrpc framing — the old
      // client threw "empty or unparseable" and discarded it; now it surfaces
      // the body and the repo tool falls back to GitHub.
      const gatewayBody = JSON.stringify({
        error: { code: "1210", message: '{"code":1001,"msg":"target not found, error: repo not found"}' },
      })
      const mock = mockFetch([
        jsonResponse(
          { jsonrpc: "2.0", id: 1, result: {} },
          { headers: { "Mcp-Session-Id": "s" } },
        ),
        new Response(null, { status: 202 }),
        textResponse(gatewayBody, { headers: { "Content-Type": "application/json" } }),
        textResponse("file contents here\n"),
      ])
      try {
        const result = await repoTools.zai_repo_read_file.execute(
          { repo: "a/b", path: "Cargo.toml" },
          makeToolContext(),
        )
        const r = result as { title: string; output: string }
        assert.match(r.output, /file contents here/)
        assert.match(r.title, /via GitHub/)
      } finally {
        mock.restore()
      }
    })
  },
})
