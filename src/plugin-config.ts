/**
 * Plugin configuration loaded from the opencode config folder.
 *
 * Two locations are checked (project overrides global; both can be present):
 *   - Project: `<worktree>/.opencode/zai-tools.json` (or `.jsonc`)
 *   - Global:  `~/.config/opencode/zai-tools.json` (or `.jsonc`)
 *
 * Schema:
 *   {
 *     "enabled": true,                       // optional; false disables ALL tools
 *     "tools": ["vision", "search"],         // optional allowlist
 *     "excludedTools": ["zai_vision_video"]  // optional denylist (applied last)
 *   }
 *
 * Both `tools` and `excludedTools` accept:
 *   - Category aliases: "vision" | "search" | "reader" | "repo"
 *   - Exact tool names: "zai_search_web", "zai_vision_analyze_image", ...
 *
 * If `tools` is omitted, all 13 tools are registered (then `excludedTools`
 * is applied, if any). If `enabled: false`, no tools are registered.
 *
 * `.jsonc` is preferred over `.json` when both exist (matches the opencode
 * `opencode.jsonc` convention for files with comments). The loader strips
 * `//` and `/* *​/` comments so `.json` files may also use them.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { readerTool } from "./reader.js"
import { repoTools } from "./repo.js"
import { searchTool } from "./search.js"
import { visionTools } from "./vision.js"
import type { ToolDefinition } from "@opencode-ai/plugin"

// ---------------------------------------------------------------------------
// Canonical registry — single source of truth for tool names + categories.
// ---------------------------------------------------------------------------

/** All 13 tools this plugin can register, keyed by their opencode name. */
export const ALL_TOOLS: Record<string, ToolDefinition> = {
  ...visionTools,
  zai_search_web: searchTool,
  zai_read_page: readerTool,
  ...repoTools,
}

/** Category alias → list of exact tool names. */
export const CATEGORIES: Record<string, string[]> = {
  vision: Object.keys(visionTools),
  search: ["zai_search_web"],
  reader: ["zai_read_page"],
  repo: Object.keys(repoTools),
}

const VALID_TOOL_NAMES = new Set<string>(Object.keys(ALL_TOOLS))
const VALID_CATEGORY_NAMES = new Set<string>(Object.keys(CATEGORIES))

// ---------------------------------------------------------------------------
// Config types
// ---------------------------------------------------------------------------

export interface PluginConfig {
  /** Master switch. `false` disables all tools. Defaults to `true`. */
  enabled?: boolean
  /** Allowlist. Each entry is a category alias or an exact tool name. */
  tools?: string[]
  /** Denylist (applied after `tools`). Same entry format as `tools`. */
  excludedTools?: string[]
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

const PROJECT_BASENAME = "zai-tools"
const PROJECT_SUBDIR = ".opencode"
const PROJECT_CANDIDATES = [`${PROJECT_BASENAME}.jsonc`, `${PROJECT_BASENAME}.json`]
const GLOBAL_DIR = join(homedir(), ".config", "opencode")

/**
 * Load the plugin config. Project config overrides global on a
 * per-field basis; `excludedTools` arrays concat across both layers.
 *
 * Returns `{}` if neither file exists. Never throws — malformed JSON or
 * unknown fields produce a stderr warning and a fallback to defaults.
 */
export function loadPluginConfig(worktree?: string): PluginConfig {
  const globalPath = envOverridePath() ?? findFirst(GLOBAL_DIR)
  const projectDir =
    worktree && worktree.length > 0
      ? join(worktree, PROJECT_SUBDIR)
      : join(process.cwd(), PROJECT_SUBDIR)
  const projectPath = findFirst(projectDir)

  const globalCfg = readConfigFile(globalPath, "global")
  const projectCfg = readConfigFile(projectPath, "project")
  return mergeConfigs(globalCfg, projectCfg)
}

/** Find the first matching candidate file in `dir`; returns absolute path or "". */
function findFirst(dir: string): string {
  for (const name of PROJECT_CANDIDATES) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return ""
}

/** Allow tests to point at a custom file. */
function envOverridePath(): string | undefined {
  const p = process.env.ZAI_PLUGIN_CONFIG
  return p && p.length > 0 ? p : undefined
}

function readConfigFile(path: string, scope: "global" | "project"): PluginConfig {
  if (!path || !existsSync(path)) return {}
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[opencode-zai-tools] ${scope} config unreadable at ${path}: ${msg}`)
    return {}
  }
  try {
    const parsed = JSON.parse(stripJsoncComments(text)) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.error(`[opencode-zai-tools] ${scope} config at ${path} is not a JSON object; ignoring.`)
      return {}
    }
    return validateConfig(parsed as Record<string, unknown>, path, scope)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[opencode-zai-tools] ${scope} config at ${path} is invalid JSON: ${msg}`)
    return {}
  }
}

/**
 * Strip `//` line comments, `/* block *​/` comments, and trailing commas so
 * users can write JSONC (matching opencode's `.opencode/opencode.jsonc`
 * convention). Naive but adequate for hand-authored config files.
 */
function stripJsoncComments(text: string): string {
  let out = ""
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (ch === "\\" && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === "/" && next === "/") {
      // Skip to end of line.
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  // Strip trailing commas before ] or } (JSONC convention).
  return out.replace(/,(\s*[}\]])/g, "$1")
}

function validateConfig(raw: Record<string, unknown>, path: string, scope: "global" | "project"): PluginConfig {
  const cfg: PluginConfig = {}
  let hadError = false

  if ("enabled" in raw) {
    if (typeof raw.enabled !== "boolean") {
      console.error(`[opencode-zai-tools] ${scope} config "${path}": "enabled" must be boolean; ignoring.`)
      hadError = true
    } else {
      cfg.enabled = raw.enabled
    }
  }

  if ("tools" in raw) {
    const t = raw.tools
    if (!Array.isArray(t) || t.some((x) => typeof x !== "string")) {
      console.error(`[opencode-zai-tools] ${scope} config "${path}": "tools" must be an array of strings; ignoring.`)
      hadError = true
    } else {
      cfg.tools = t as string[]
    }
  }

  if ("excludedTools" in raw) {
    const t = raw.excludedTools
    if (!Array.isArray(t) || t.some((x) => typeof x !== "string")) {
      console.error(`[opencode-zai-tools] ${scope} config "${path}": "excludedTools" must be an array of strings; ignoring.`)
      hadError = true
    } else {
      cfg.excludedTools = t as string[]
    }
  }

  // Warn on unknown top-level keys.
  for (const k of Object.keys(raw)) {
    if (k !== "enabled" && k !== "tools" && k !== "excludedTools") {
      console.error(`[opencode-zai-tools] ${scope} config "${path}": unknown key "${k}"; ignoring.`)
      hadError = true
    }
  }

  return hadError ? cfg : cfg
}

function mergeConfigs(global: PluginConfig, project: PluginConfig): PluginConfig {
  const merged: PluginConfig = {}

  // enabled: project overrides global; default true (left unset if both
  // unspecified so the result deep-equals `{}`).
  const enabled = project.enabled ?? global.enabled
  if (enabled !== undefined) merged.enabled = enabled

  // tools: project's list wins (no concat — ambiguous semantics).
  const tools = project.tools ?? global.tools
  if (tools !== undefined) merged.tools = tools

  // excludedTools: concat both layers (defense-in-depth).
  const ex: string[] = []
  if (global.excludedTools) ex.push(...global.excludedTools)
  if (project.excludedTools) ex.push(...project.excludedTools)
  if (ex.length > 0) merged.excludedTools = ex

  return merged
}

// ---------------------------------------------------------------------------
// Selector — expand aliases and filter ALL_TOOLS
// ---------------------------------------------------------------------------

export interface SelectionResult {
  tools: Record<string, ToolDefinition>
  /** Names that were requested but didn't match a tool or category. */
  unknown: string[]
}

/**
 * Resolve a list of category aliases + exact tool names to a deduped set of
 * tool names. Unknown entries are collected in `unknown` for caller warnings.
 */
export function resolveNames(entries: readonly string[]): { names: string[]; unknown: string[] } {
  const out = new Set<string>()
  const unknown: string[] = []
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase()
    if (entry === "") continue
    if (VALID_CATEGORY_NAMES.has(entry)) {
      for (const n of CATEGORIES[entry]!) out.add(n)
      continue
    }
    if (VALID_TOOL_NAMES.has(entry)) {
      out.add(entry)
      continue
    }
    unknown.push(raw)
  }
  return { names: [...out], unknown }
}

/**
 * Apply a `PluginConfig` to `ALL_TOOLS` and return the filtered tool map.
 * Never throws — unknown names are silently dropped (with a warning logged
 * by the caller via `SelectionResult.unknown`).
 */
export function selectTools(cfg: PluginConfig): SelectionResult {
  if (cfg.enabled === false) {
    return { tools: {}, unknown: [] }
  }

  let selected: string[]
  let unknown: string[]

  if (cfg.tools !== undefined) {
    // Explicit allowlist — empty array means "no tools".
    const r = resolveNames(cfg.tools)
    selected = r.names
    unknown = r.unknown
  } else {
    // No allowlist → start with everything.
    selected = Object.keys(ALL_TOOLS)
    unknown = []
  }

  if (cfg.excludedTools && cfg.excludedTools.length > 0) {
    const r = resolveNames(cfg.excludedTools)
    unknown = [...unknown, ...r.unknown]
    const exclude = new Set(r.names)
    selected = selected.filter((n) => !exclude.has(n))
  }

  const tools: Record<string, ToolDefinition> = {}
  for (const name of selected) {
    const t = ALL_TOOLS[name]
    if (t) tools[name] = t
  }
  return { tools, unknown }
}
