/**
 * Tests for the GitHub fallback module.
 *
 * Two groups:
 *   - Pure functions: `renderAsciiTree` (depth pruning, basePath scoping,
 *     dirs-first sort, box-drawing output) and `isRepoNotIndexedError`
 *     (JSON 1001 detection + text fallback + non-trigger cases).
 *   - Fetch-mocked operations: `githubReadFile`, `githubListTree`,
 *     `githubCodeSearch` (URL shape, response parsing, 404/rate-limit errors,
 *     token gating). No real network.
 */

import { ApiError, McpError, McpTransportError } from "../src/errors.js"
import {
  _setGhTokenProviderForTests,
  getGithubTokenAsync,
  githubCodeSearch,
  githubListTree,
  githubReadFile,
  hasGithubTokenAsync,
  isRepoNotIndexedError,
  renderAsciiTree,
  shouldFallbackToGithub,
  type GithubTreeEntry,
} from "../src/github.js"
import { assert, jsonResponse, mockFetch, runTests, textResponse, withEnv } from "./harness.js"

// Hermetic tests: stub the `gh` CLI token provider OFF for the whole file so
// no test spawns the real `gh` on the host. Tests that exercise the gh path
// override the provider locally and restore it to "off" in their finally.
_setGhTokenProviderForTests(async () => undefined)

// A small flat tree mimicking GitHub git-trees output. Directories appear as
// explicit `tree` entries (this is what makes depth pruning work).
const ENTRIES: GithubTreeEntry[] = [
  { path: ".gitignore", type: "blob" },
  { path: "README.md", type: "blob" },
  { path: "src", type: "tree" },
  { path: "src/index.ts", type: "blob" },
  { path: "src/utils", type: "tree" },
  { path: "src/utils/a.ts", type: "blob" },
  { path: "src/utils/b.ts", type: "blob" },
  { path: "docs", type: "tree" },
  { path: "docs/guide.md", type: "blob" },
  { path: "packages/core", type: "tree" },
  { path: "packages/core/lib.rs", type: "blob" },
]

await runTests("github — renderAsciiTree", {
  "depth=1 lists only top-level entries (dirs get trailing slash)": async () => {
    const tree = renderAsciiTree(ENTRIES, "", 1)
    const lines = tree.split("\n")
    // dirs first (alphabetical), then files.
    assert.deepEqual(lines, ["├── docs/", "├── packages/", "├── src/", "├── .gitignore", "└── README.md"])
  },

  "depth=2 expands one level deeper": async () => {
    const tree = renderAsciiTree(ENTRIES, "", 2)
    assert.match(tree, /src\//)
    assert.match(tree, /index\.ts/)
    assert.match(tree, /src\/\n[│ ]*├── utils\//)
    // src/utils/a.ts is 3 segments deep → pruned at depth 2.
    assert.doesNotMatch(tree, /a\.ts/)
  },

  "depth=3 reveals deeply nested files": async () => {
    const tree = renderAsciiTree(ENTRIES, "", 3)
    assert.match(tree, /a\.ts/)
    assert.match(tree, /b\.ts/)
    assert.match(tree, /lib\.rs/)
  },

  "basePath scopes the tree and recomputes depth relative to it": async () => {
    const tree = renderAsciiTree(ENTRIES, "src", 1)
    const lines = tree.split("\n")
    // Relative to src/: index.ts (file) + utils/ (dir). Dir first.
    assert.deepEqual(lines, ["├── utils/", "└── index.ts"])
  },

  "basePath depth=2 expands children of the subdir": async () => {
    const tree = renderAsciiTree(ENTRIES, "src", 2)
    assert.match(tree, /utils\//)
    assert.match(tree, /a\.ts/)
    assert.match(tree, /b\.ts/)
    // Nothing outside src/ leaks in.
    assert.doesNotMatch(tree, /README\.md/)
    assert.doesNotMatch(tree, /guide\.md/)
  },

  "basePath with leading/trailing slashes is normalized": async () => {
    const a = renderAsciiTree(ENTRIES, "src", 1)
    const b = renderAsciiTree(ENTRIES, "/src/", 1)
    assert.equal(a, b)
  },

  "basePath equal to a tree entry is treated as the root (not listed)": async () => {
    // Asking for the tree of "src" should not list "src" itself.
    const tree = renderAsciiTree(ENTRIES, "src", 2)
    // The first line is utils/ (a child), never "src/".
    assert.doesNotMatch(tree.split("\n")[0] ?? "", /^src\//)
  },

  "empty entries yields an empty string": async () => {
    assert.equal(renderAsciiTree([], "", 1), "")
  },

  "files and dirs sort dirs-first, case-insensitive": async () => {
    const mixed: GithubTreeEntry[] = [
      { path: "Zebra.ts", type: "blob" },
      { path: "apple.ts", type: "blob" },
      { path: "Mango", type: "tree" },
      { path: "banana", type: "tree" },
    ]
    const lines = renderAsciiTree(mixed, "", 1).split("\n")
    assert.deepEqual(lines, ["├── banana/", "├── Mango/", "├── apple.ts", "└── Zebra.ts"])
  },
})

await runTests("github — isRepoNotIndexedError", {
  "McpError with embedded JSON code 1001 is detected": async () => {
    const err = new McpError('{"code":1001,"msg":"target not found, error: repo not found"}', -32000)
    assert.equal(isRepoNotIndexedError(err), true)
  },

  "McpError with free-text 'repo not found' is detected": async () => {
    assert.equal(isRepoNotIndexedError(new McpError("Repository not found")), true)
    assert.equal(isRepoNotIndexedError(new McpError("target not found")), true)
    assert.equal(isRepoNotIndexedError(new McpError("repo is not indexed yet")), true)
  },

  "unrelated McpError does not trigger fallback": async () => {
    assert.equal(isRepoNotIndexedError(new McpError("file not found in repo", -32000)), false)
    assert.equal(isRepoNotIndexedError(new McpError("internal error", 500)), false)
    // A different JSON error code must not be mistaken for 1001.
    assert.equal(isRepoNotIndexedError(new McpError('{"code":1301,"msg":"unsafe content"}', -32000)), false)
  },

  "non-McpError types are ignored": async () => {
    assert.equal(isRepoNotIndexedError(new Error("repo not found")), false)
    assert.equal(isRepoNotIndexedError(new ApiError("repo not found", 404)), false)
    assert.equal(isRepoNotIndexedError("repo not found"), false)
    assert.equal(isRepoNotIndexedError(undefined), false)
  },
})

await runTests("github — shouldFallbackToGithub", {
  "triggers on repo-not-indexed (1001)": async () => {
    const err = new McpError('{"code":1001,"msg":"target not found"}', -32000)
    assert.equal(shouldFallbackToGithub(err), true)
  },

  "triggers on McpTransportError (empty/garbled body)": async () => {
    assert.equal(
      shouldFallbackToGithub(new McpTransportError("MCP response body was empty (HTTP 200)")),
      true,
    )
    // Even when the garbled body carries the not-found signal, it's caught
    // (here via isRepoNotIndexedError matching the surfaced body text).
    assert.equal(
      shouldFallbackToGithub(
        new McpTransportError("Server reported: target not found. Body: {...}"),
      ),
      true,
    )
  },

  "does NOT trigger on auth / validation / generic MCP errors": async () => {
    assert.equal(shouldFallbackToGithub(new Error("boom")), false)
    assert.equal(shouldFallbackToGithub(new ApiError("rate limited", 429)), false)
    assert.equal(shouldFallbackToGithub(new McpError("invalid params", -32602)), false)
    assert.equal(shouldFallbackToGithub(new McpError("internal error", 500)), false)
  },
})

await runTests("github — readFile / listTree (fetch-mocked)", {
  "githubReadFile hits raw HEAD ref and returns the body": async () => {
    const mock = mockFetch([textResponse("hello world\n")])
    try {
      const out = await githubReadFile("altunenes/parakeet-rs", "Cargo.toml")
      assert.equal(out, "hello world\n")
      assert.equal(mock.calls.length, 1)
      assert.match(
        mock.calls[0]?.url ?? "",
        /^https:\/\/raw\.githubusercontent\.com\/altunenes\/parakeet-rs\/HEAD\/Cargo\.toml$/,
      )
      // User-Agent is mandatory for GitHub endpoints.
      const headers = new Headers(mock.calls[0]?.init?.headers)
      assert.match(headers.get("User-Agent") ?? "", /opencode-zai-tools/)
    } finally {
      mock.restore()
    }
  },

  "githubReadFile percent-encodes path segments (keeps slashes)": async () => {
    const mock = mockFetch([textResponse("x")])
    try {
      await githubReadFile("a/b", "src/some file.ts")
      assert.match(mock.calls[0]?.url ?? "", /\/HEAD\/src\/some%20file\.ts$/)
    } finally {
      mock.restore()
    }
  },

  "githubReadFile 404 throws an ApiError mentioning not found": async () => {
    const mock = mockFetch([
      jsonResponse({ message: "Not Found" }, { status: 404 }),
    ])
    try {
      await assert.rejects(
        () => githubReadFile("a/b", "missing.txt"),
        (err: unknown) => err instanceof ApiError && /not found/i.test(err.message),
      )
    } finally {
      mock.restore()
    }
  },

  "githubReadFile 403 rate-limit surfaces the unauthenticated hint": async () => {
    const mock = mockFetch([
      new Response('{"message":"rate limit"}', {
        status: 403,
        headers: { "X-RateLimit-Remaining": "0", "Content-Type": "application/json" },
      }),
    ])
    try {
      await assert.rejects(
        () => githubReadFile("a/b", "f"),
        (err: unknown) =>
          err instanceof ApiError && /rate limit/i.test(err.message) && /GITHUB_TOKEN/.test(err.message),
      )
    } finally {
      mock.restore()
    }
  },

  "githubListTree calls git-trees recursive and returns entries + truncated": async () => {
    const body = {
      tree: [
        { path: "src", type: "tree" },
        { path: "src/index.ts", type: "blob" },
      ],
      truncated: false,
    }
    const mock = mockFetch([jsonResponse(body)])
    try {
      const out = await githubListTree("a/b")
      assert.equal(out.truncated, false)
      assert.equal(out.entries.length, 2)
      assert.equal(out.entries[0]?.path, "src")
      assert.match(
        mock.calls[0]?.url ?? "",
        /api\.github\.com\/repos\/a\/b\/git\/trees\/HEAD\?recursive=1$/,
      )
    } finally {
      mock.restore()
    }
  },

  "githubListTree flags truncation": async () => {
    const mock = mockFetch([
      jsonResponse({ tree: [{ path: "a", type: "blob" }], truncated: true }),
    ])
    try {
      const out = await githubListTree("a/b")
      assert.equal(out.truncated, true)
    } finally {
      mock.restore()
    }
  },
})

await runTests("github — token resolution & codeSearch", {
  "hasGithubTokenAsync reflects GITHUB_TOKEN / GH_TOKEN env (with gh stubbed off)": async () => {
    _setGhTokenProviderForTests(async () => undefined) // pretend `gh` is absent
    try {
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        assert.equal(await hasGithubTokenAsync(), false)
      })
      await withEnv({ GITHUB_TOKEN: "tok-123" }, async () => {
        assert.equal(await hasGithubTokenAsync(), true)
      })
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: "gh-1" }, async () => {
        assert.equal(await hasGithubTokenAsync(), true)
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "env var takes priority over the gh CLI token": async () => {
    _setGhTokenProviderForTests(async () => "gho_fromcli")
    try {
      await withEnv({ GITHUB_TOKEN: "env-wins" }, async () => {
        assert.equal(await getGithubTokenAsync(), "env-wins")
      })
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        assert.equal(await getGithubTokenAsync(), "gho_fromcli")
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "gh CLI result is cached (provider invoked at most once)": async () => {
    let calls = 0
    _setGhTokenProviderForTests(async () => {
      calls++
      return "gho_cached"
    })
    try {
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        assert.equal(await getGithubTokenAsync(), "gho_cached")
        assert.equal(await getGithubTokenAsync(), "gho_cached")
        assert.equal(await getGithubTokenAsync(), "gho_cached")
        assert.equal(calls, 1)
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "gh provider returning undefined → no token (cached as 'none')": async () => {
    let calls = 0
    _setGhTokenProviderForTests(async () => {
      calls++
      return undefined
    })
    try {
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        assert.equal(await hasGithubTokenAsync(), false)
        assert.equal(await hasGithubTokenAsync(), false)
        assert.equal(calls, 1)
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "githubCodeSearch refuses to run without any token": async () => {
    _setGhTokenProviderForTests(async () => undefined)
    try {
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        await assert.rejects(
          () => githubCodeSearch("a/b", "fn main"),
          (err: unknown) => err instanceof Error && /GITHUB_TOKEN|gh auth login/.test(err.message),
        )
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "githubCodeSearch uses a gh-CLI token when no env var is set": async () => {
    _setGhTokenProviderForTests(async () => "gho_fromcli")
    try {
      await withEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined }, async () => {
        const body = { total_count: 1, items: [{ path: "lib.rs", html_url: "u", score: 1 }] }
        const mock = mockFetch([jsonResponse(body)])
        try {
          await githubCodeSearch("a/b", "x")
          const headers = new Headers(mock.calls[0]?.init?.headers)
          assert.equal(headers.get("Authorization"), "Bearer gho_fromcli")
        } finally {
          mock.restore()
        }
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },

  "githubCodeSearch queries search/code with the repo qualifier": async () => {
    _setGhTokenProviderForTests(async () => undefined)
    try {
      await withEnv({ GITHUB_TOKEN: "tok-123" }, async () => {
        const body = {
          total_count: 2,
          items: [
            { path: "src/a.ts", html_url: "https://github.com/a/b/blob/HEAD/src/a.ts", score: 1.5 },
            { path: "src/b.ts", html_url: "https://github.com/a/b/blob/HEAD/src/b.ts", score: 0.5 },
          ],
        }
        const mock = mockFetch([jsonResponse(body)])
        try {
          const out = await githubCodeSearch("a/b", "foo bar")
          assert.equal(out.total, 2)
          assert.equal(out.matches.length, 2)
          assert.equal(out.matches[0]?.path, "src/a.ts")
          assert.equal(out.matches[0]?.score, 1.5)
          const url = mock.calls[0]?.url ?? ""
          assert.match(url, /api\.github\.com\/search\/code/)
          assert.match(url, /q=foo%20bar%20repo%3Aa%2Fb/)
        const headers = new Headers(mock.calls[0]?.init?.headers)
        assert.equal(headers.get("Authorization"), "Bearer tok-123")
      } finally {
        mock.restore()
      }
      })
    } finally {
      _setGhTokenProviderForTests(async () => undefined)
    }
  },
})
