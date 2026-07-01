/**
 * Repo tool tests — covers the ASCII-tree parser, normalizeDirPath,
 * collectTreeSnapshots (BFS depth expansion + abort + cycle dedup),
 * validateRepo (called via the tool), and the singleton behavior.
 *
 * Mocks the MCP client at the boundary (no fetch, no network).
 */

import { _resetConfigCacheForTests } from "../src/config.js"
import { TimeoutError, ValidationError } from "../src/errors.js"
import {
  collectTreeSnapshots,
  extractImmediateDirectories,
  extractStructureBlock,
  normalizeDirPath,
  repoTools,
  type RepoMcpClientLike,
} from "../src/repo.js"
import { _resetMcpClientForTests } from "../src/mcp.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, withEnv } from "./harness.js"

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
