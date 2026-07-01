/**
 * Plugin config tests — loader behavior (missing/malformed/valid files),
 * merge semantics (global vs project), selectTools (allowlist/denylist/
 * disabled), and category-alias resolution.
 *
 * File I/O is exercised against real temp files (no mocks).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  ALL_TOOLS,
  CATEGORIES,
  loadPluginConfig,
  resolveNames,
  selectTools,
  type PluginConfig,
} from "../src/plugin-config.js"
import { assert, runTests, withEnv } from "./harness.js"

const ALL_TOOL_NAMES = Object.keys(ALL_TOOLS)
const TOTAL_TOOL_COUNT = ALL_TOOL_NAMES.length

/** Sentinel path that doesn't exist — used to isolate tests from the user's
 *  real global config at ~/.config/opencode/zai-tools.json(c). */
const NO_GLOBAL = join(tmpdir(), `zai-no-global-${process.pid}-${Date.now()}.json`)

/** Write a config file inside a fresh temp worktree's .opencode/ dir. */
function withWorktree(configContents?: string): {
  worktree: string
  configPath: string
  cleanup: () => void
} {
  const worktree = mkdtempSync(join(tmpdir(), "zai-cfg-"))
  const opencodeDir = join(worktree, ".opencode")
  mkdirSync(opencodeDir, { recursive: true })
  const configPath = join(opencodeDir, "zai-tools.json")
  if (configContents !== undefined) writeFileSync(configPath, configContents)
  return { worktree, configPath, cleanup: () => rmSync(worktree, { recursive: true, force: true }) }
}

/** Isolate a test from the user's real global config. */
async function noGlobal<T>(fn: () => Promise<T> | T): Promise<T> {
  return withEnv({ ZAI_PLUGIN_CONFIG: NO_GLOBAL }, fn)
}

await runTests("plugin-config — selectTools", {
  "empty config → all 13 tools": async () => {
    const result = selectTools({})
    assert.equal(Object.keys(result.tools).length, TOTAL_TOOL_COUNT)
    assert.equal(result.unknown.length, 0)
  },

  "enabled:false → zero tools, no unknown": async () => {
    const result = selectTools({ enabled: false })
    assert.equal(Object.keys(result.tools).length, 0)
    assert.equal(result.unknown.length, 0)
  },

  "enabled:true is the same as undefined": async () => {
    const a = selectTools({ enabled: true })
    const b = selectTools({})
    assert.deepEqual(Object.keys(a.tools).sort(), Object.keys(b.tools).sort())
  },

  "tools:['vision'] → 8 vision tools": async () => {
    const result = selectTools({ tools: ["vision"] })
    const names = Object.keys(result.tools).sort()
    assert.equal(names.length, 8)
    assert.ok(names.every((n) => n.startsWith("zai_vision_")))
    assert.equal(result.unknown.length, 0)
  },

  "tools:['search'] → just zai_search_web": async () => {
    const result = selectTools({ tools: ["search"] })
    assert.deepEqual(Object.keys(result.tools), ["zai_search_web"])
  },

  "tools:['reader'] → just zai_read_page": async () => {
    const result = selectTools({ tools: ["reader"] })
    assert.deepEqual(Object.keys(result.tools), ["zai_read_page"])
  },

  "tools:['repo'] → 3 repo tools": async () => {
    const result = selectTools({ tools: ["repo"] })
    const names = Object.keys(result.tools).sort()
    assert.equal(names.length, 3)
    assert.ok(names.every((n) => n.startsWith("zai_repo_")))
  },

  "tools:['vision','search'] → 9 tools combined": async () => {
    const result = selectTools({ tools: ["vision", "search"] })
    assert.equal(Object.keys(result.tools).length, 9)
  },

  "tools with exact tool name": async () => {
    const result = selectTools({ tools: ["zai_vision_analyze_image", "zai_repo_tree"] })
    assert.deepEqual(Object.keys(result.tools).sort(), ["zai_repo_tree", "zai_vision_analyze_image"])
  },

  "tools + excludedTools removes specific tool": async () => {
    const result = selectTools({
      tools: ["vision"],
      excludedTools: ["zai_vision_analyze_video"],
    })
    const names = Object.keys(result.tools)
    assert.equal(names.length, 7)
    assert.ok(!names.includes("zai_vision_analyze_video"))
  },

  "excludedTools with category alias removes the whole category": async () => {
    const result = selectTools({
      excludedTools: ["repo"],
    })
    const names = Object.keys(result.tools)
    assert.equal(names.length, TOTAL_TOOL_COUNT - 3)
    assert.ok(!names.some((n) => n.startsWith("zai_repo_")))
  },

  "tools:[] (empty allowlist) → 0 tools": async () => {
    const result = selectTools({ tools: [] })
    assert.equal(Object.keys(result.tools).length, 0)
  },

  "unknown tool name is collected in `unknown`": async () => {
    const result = selectTools({ tools: ["vision", "totally_made_up"] })
    assert.equal(result.unknown.length, 1)
    assert.equal(result.unknown[0], "totally_made_up")
    // Valid entry still resolves.
    assert.equal(Object.keys(result.tools).length, 8)
  },

  "case-insensitive matching of aliases and tool names": async () => {
    const result = selectTools({ tools: ["VISION", "ZAI_SEARCH_WEB"] })
    assert.equal(Object.keys(result.tools).length, 9)
  },

  "whitespace in entries is trimmed": async () => {
    const result = selectTools({ tools: ["  vision  ", "  search  "] })
    assert.equal(Object.keys(result.tools).length, 9)
  },
})

await runTests("plugin-config — resolveNames", {
  "category alias expands to tool list": async () => {
    const r = resolveNames(["vision"])
    assert.deepEqual(r.names.sort(), CATEGORIES.vision!.sort())
    assert.equal(r.unknown.length, 0)
  },

  "duplicate entries are deduped": async () => {
    const r = resolveNames(["vision", "vision", "search", "search"])
    const expected = [...CATEGORIES.vision!, "zai_search_web"]
    assert.deepEqual(r.names.sort(), expected.sort())
  },
})

await runTests("plugin-config — file loading", {
  "no config file → empty config object (all tools selected)": async () => {
    const { worktree, cleanup } = withWorktree()
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg, {})
    } finally {
      cleanup()
    }
  },

  "valid project config loads": async () => {
    const { worktree, cleanup } = withWorktree(JSON.stringify({ tools: ["search"] }))
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.equal(cfg.tools?.length, 1)
      assert.equal(cfg.tools?.[0], "search")
    } finally {
      cleanup()
    }
  },

  "malformed JSON → empty config (warnings on stderr, no throw)": async () => {
    const { worktree, cleanup } = withWorktree("{ not valid json")
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg, {})
    } finally {
      cleanup()
    }
  },

  "non-object JSON (e.g. an array) → empty config": async () => {
    const { worktree, cleanup } = withWorktree("[1, 2, 3]")
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg, {})
    } finally {
      cleanup()
    }
  },

  "wrong-typed fields are dropped": async () => {
    const { worktree, cleanup } = withWorktree(
      JSON.stringify({ enabled: "yes", tools: "vision", excludedTools: null }),
    )
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.equal(cfg.enabled, undefined)
      assert.equal(cfg.tools, undefined)
      assert.equal(cfg.excludedTools, undefined)
    } finally {
      cleanup()
    }
  },

  "JSONC line comments are stripped": async () => {
    const contents = `{
  // just vision, please
  "tools": ["vision"]  /* inline block */
}`
    const { worktree, cleanup } = withWorktree(contents)
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg.tools, ["vision"])
    } finally {
      cleanup()
    }
  },

  "trailing commas are stripped (JSONC convention)": async () => {
    const contents = `{
  "tools": ["vision",],
  "excludedTools": ["zai_vision_analyze_video",],
}`
    const { worktree, cleanup } = withWorktree(contents)
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg.tools, ["vision"])
      assert.deepEqual(cfg.excludedTools, ["zai_vision_analyze_video"])
    } finally {
      cleanup()
    }
  },

  ".jsonc extension is preferred over .json when both exist": async () => {
    const worktree = mkdtempSync(join(tmpdir(), "zai-cfg-"))
    const opencodeDir = join(worktree, ".opencode")
    mkdirSync(opencodeDir, { recursive: true })
    writeFileSync(join(opencodeDir, "zai-tools.json"), JSON.stringify({ tools: ["search"] }))
    writeFileSync(join(opencodeDir, "zai-tools.jsonc"), JSON.stringify({ tools: ["reader"] }))
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      // jsonc wins
      assert.deepEqual(cfg.tools, ["reader"])
    } finally {
      rmSync(worktree, { recursive: true, force: true })
    }
  },

  "unknown top-level keys are dropped (warned)": async () => {
    const { worktree, cleanup } = withWorktree(
      JSON.stringify({ tools: ["search"], wat: 42 }),
    )
    try {
      const cfg = await noGlobal(() => loadPluginConfig(worktree))
      assert.deepEqual(cfg.tools, ["search"])
      assert.equal(("wat" in cfg), false)
    } finally {
      cleanup()
    }
  },
})

await runTests("plugin-config — global + project merge", {
  "project overrides global for `enabled`": async () => {
    const globalWorktree = withWorktree()
    const projectWorktree = withWorktree(JSON.stringify({ enabled: true }))
    try {
      // Point ZAI_PLUGIN_CONFIG at the "global" file, set worktree to the project.
      const globalCfgPath = join(globalWorktree.worktree, ".opencode", "zai-tools.json")
      writeFileSync(globalCfgPath, JSON.stringify({ enabled: false }))
      await withEnv({ ZAI_PLUGIN_CONFIG: globalCfgPath }, () => {
        const cfg = loadPluginConfig(projectWorktree.worktree)
        assert.equal(cfg.enabled, true) // project wins
      })
    } finally {
      globalWorktree.cleanup()
      projectWorktree.cleanup()
    }
  },

  "project's `tools` replaces global's `tools`": async () => {
    const globalWorktree = withWorktree()
    const projectWorktree = withWorktree(JSON.stringify({ tools: ["search"] }))
    try {
      const globalCfgPath = join(globalWorktree.worktree, ".opencode", "zai-tools.json")
      writeFileSync(globalCfgPath, JSON.stringify({ tools: ["vision", "reader"] }))
      await withEnv({ ZAI_PLUGIN_CONFIG: globalCfgPath }, () => {
        const cfg = loadPluginConfig(projectWorktree.worktree)
        // Project's list wins, no concat.
        assert.deepEqual(cfg.tools, ["search"])
      })
    } finally {
      globalWorktree.cleanup()
      projectWorktree.cleanup()
    }
  },

  "excludedTools from both layers concat (defense in depth)": async () => {
    const globalWorktree = withWorktree()
    const projectWorktree = withWorktree(
      JSON.stringify({ excludedTools: ["zai_vision_analyze_video"] }),
    )
    try {
      const globalCfgPath = join(globalWorktree.worktree, ".opencode", "zai-tools.json")
      writeFileSync(globalCfgPath, JSON.stringify({ excludedTools: ["repo"] }))
      await withEnv({ ZAI_PLUGIN_CONFIG: globalCfgPath }, () => {
        const cfg = loadPluginConfig(projectWorktree.worktree)
        assert.deepEqual(cfg.excludedTools?.sort(), [
          "repo",
          "zai_vision_analyze_video",
        ])
      })
    } finally {
      globalWorktree.cleanup()
      projectWorktree.cleanup()
    }
  },

  "project-only (no global file) still works": async () => {
    const { worktree, cleanup } = withWorktree(JSON.stringify({ tools: ["reader"] }))
    try {
      // No ZAI_PLUGIN_CONFIG env; global file at ~/.config won't exist in test sandbox.
      await withEnv({ ZAI_PLUGIN_CONFIG: join(tmpdir(), "nonexistent-zai-config-" + Date.now() + ".json") }, () => {
        const cfg = loadPluginConfig(worktree)
        assert.deepEqual(cfg.tools, ["reader"])
      })
    } finally {
      cleanup()
    }
  },
})

// Type-only sanity check (compile-time assertion):
;(_: PluginConfig) => undefined
