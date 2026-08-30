/**
 * GitHub repository exploration tools (3) — backed by Z.AI's ZRead MCP
 * endpoint. The plugin speaks MCP-over-HTTP directly (see `mcp.ts`); no
 * subprocess, no UTCP.
 *
 * Ported from zai-cli/packages/zai-cli/src/commands/repo.ts (the tree-depth
 * expansion and ASCII-tree parser are kept verbatim — they parse the
 * `<structure>…</structure>` block returned by `get_repo_structure`).
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin"

import { McpError, TimeoutError, ValidationError } from "./errors.js"
import { titledOutput } from "./format.js"
import {
  githubCodeSearch,
  githubListTree,
  githubReadFile,
  hasGithubTokenAsync,
  renderAsciiTree,
  shouldFallbackToGithub,
} from "./github.js"
import { getMcpClient, type McpHttpClient } from "./mcp.js"
import { posix as posixPath } from "node:path"

// --- Validation ------------------------------------------------------------

const REPO_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/

function validateRepo(repo: string): void {
  if (!REPO_REGEX.test(repo)) {
    throw new ValidationError(
      `Invalid repository format: "${repo}". Use "owner/repo" (e.g. "facebook/react"). Only alphanumeric, ".", "_" and "-" are allowed.`,
    )
  }
}

export function normalizeDirPath(value?: string): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed === "/" || trimmed === ".") return undefined
  const stripped = trimmed
    .replace(/^\.\/+/, "") // leading ./
    .replace(/^\/+/, "") // leading /
    .replace(/\/+$/, "") // trailing /
  if (!stripped || stripped === ".") return undefined
  return stripped
}

// --- ASCII tree parsing (ported from zai-cli/commands/repo.ts) -------------

export interface TreeSnapshot {
  path: string
  structure: string
}

/** Test/mocks can pass a minimal client shape. */
export interface RepoMcpClientLike {
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<string>
}

export function extractStructureBlock(structure: string): string[] {
  // Tolerate either LF or CRLF around the <structure> tags.
  const match = structure.match(/<structure>\r?\n([\s\S]*?)\r?\n<\/structure>/)
  const block = match ? match[1] : structure
  return block
    .split("\n")
    .map((line) => line.replace(/\r/g, ""))
    .filter(Boolean)
}

export function extractImmediateDirectories(structure: string, basePath: string): string[] {
  const lines = extractStructureBlock(structure)
  const directories: string[] = []

  for (const line of lines) {
    const match = line.match(/^([│\s]*)(├──|└──)\s(.+)$/)
    if (!match) continue
    const prefix = match[1] || ""
    const name = (match[3] || "").trim()
    const normalizedPrefix = prefix.replace(/│/g, " ")
    const level = Math.floor(normalizedPrefix.length / 4)

    if (level !== 0) continue
    if (!name.endsWith("/")) continue

    const dirName = name.slice(0, -1)
    const fullPath = basePath ? posixPath.join(basePath, dirName) : dirName
    directories.push(fullPath)
  }
  return directories
}

export async function collectTreeSnapshots(
  client: RepoMcpClientLike,
  repo: string,
  basePath: string | undefined,
  depth: number,
  signal: AbortSignal,
): Promise<TreeSnapshot[]> {
  const snapshots: TreeSnapshot[] = []
  const seen = new Set<string>()
  const queue: Array<{ path: string; level: number }> = [
    { path: basePath || "", level: 1 },
  ]

  while (queue.length > 0) {
    if (signal.aborted) throw new TimeoutError(0)
    const current = queue.shift()!
    const key = current.path
    if (seen.has(key)) continue
    seen.add(key)

    const structure = await client.callTool(
      "get_repo_structure",
      current.path
        ? { repo_name: repo, dir_path: current.path }
        : { repo_name: repo },
      { signal },
    )
    snapshots.push({ path: current.path || "/", structure })

    if (current.level >= depth) continue

    const children = extractImmediateDirectories(structure, current.path)
    for (const child of children) {
      queue.push({ path: child, level: current.level + 1 })
    }
  }
  return snapshots
}

// --- 3 tool definitions ---------------------------------------------------

export const repoTools: Record<string, ToolDefinition> = {
  zai_repo_search: tool({
    description:
      "Semantic search of a public GitHub repository's code and docs using Z.AI ZRead. Use for: finding usage examples, locating an API in a codebase, exploring an unfamiliar repo. Repository must be public, in 'owner/repo' format (e.g. 'facebook/react'). If ZRead hasn't indexed the repo, falls back to GitHub code search when GITHUB_TOKEN is set (GitHub code search always requires a token); otherwise returns guidance on alternatives.",
    args: {
      repo: tool.schema
        .string()
        .describe("Repository in 'owner/repo' format (e.g. 'facebook/react')"),
      query: tool.schema.string().describe("Natural-language search query"),
      language: tool.schema
        .enum(["en", "zh"])
        .optional()
        .describe("Result language: en (default) or zh"),
    },
    async execute(args, context) {
      validateRepo(args.repo)
      const client = getMcpClient()
      const language = args.language ?? "en"
      try {
        const result = await client.callTool(
          "search_doc",
          { repo_name: args.repo, query: args.query, language },
          { signal: context.abort },
        )
        return titledOutput(`Repo search — ${args.repo}`, result)
      } catch (error) {
        if (!shouldFallbackToGithub(error)) throw error
        // ZRead hasn't crawled this repo. GitHub code search is the best
        // fallback for "search", but it requires auth — either a
        // GITHUB_TOKEN/GH_TOKEN env var or a logged-in `gh` CLI.
        if (!(await hasGithubTokenAsync())) {
          throw new McpError(
            [
              `Repository "${args.repo}" is not indexed by Z.AI ZRead, and GitHub code search requires a token.`,
              "Options:",
              "(1) run `gh auth login` (or set GITHUB_TOKEN) to enable the GitHub code-search fallback;",
              `(2) use zai_repo_tree / zai_repo_read_file on this repo (they fall back to GitHub with no token);`,
              `(3) browse it directly at https://github.com/${args.repo}.`,
            ].join("\n"),
            1001,
          )
        }
        const { matches, total } = await githubCodeSearch(args.repo, args.query, context.abort)
        if (matches.length === 0) {
          return titledOutput(
            `Repo search — ${args.repo} (via GitHub)`,
            `No code matches for "${args.query}".`,
          )
        }
        const header = `GitHub code search — ${matches.length} of ${total} match${
          total === 1 ? "" : "es"
        } for "${args.query}".\n\n`
        const lines = matches.map(
          (m, i) => `${i + 1}. ${m.path}\n   ${m.url}`,
        )
        return titledOutput(`Repo search — ${args.repo} (via GitHub)`, header + lines.join("\n\n"))
      }
    },
  }),

  zai_repo_tree: tool({
    description:
      "Get the directory structure of a public GitHub repository using Z.AI ZRead. Returns an ASCII tree. With depth>1, recursively expands immediate subdirectories. Use for: orienting in an unfamiliar repo, finding where code lives. Repository must be public, 'owner/repo' format. If ZRead hasn't indexed the repo, falls back to the GitHub git-trees API (no token required) and renders the tree locally.",
    args: {
      repo: tool.schema.string().describe("Repository in 'owner/repo' format"),
      path: tool.schema
        .string()
        .optional()
        .describe("Subdirectory to inspect (default: repo root)"),
      depth: tool.schema
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("Tree expansion depth (default 1; >1 makes sequential calls)"),
    },
    async execute(args, context) {
      validateRepo(args.repo)
      const client = getMcpClient()
      const depth = Math.max(1, Math.floor(args.depth ?? 1))
      const dirPath = normalizeDirPath(args.path)

      try {
        if (depth === 1) {
          const structure = await client.callTool(
            "get_repo_structure",
            dirPath ? { repo_name: args.repo, dir_path: dirPath } : { repo_name: args.repo },
            { signal: context.abort },
          )
          return titledOutput(`Repo tree — ${args.repo}`, structure)
        }

        const snapshots = await collectTreeSnapshots(
          client,
          args.repo,
          dirPath,
          depth,
          context.abort,
        )
        const rendered = snapshots.map((s) => `# ${s.path}\n\n${s.structure}`).join("\n\n")
        return titledOutput(`Repo tree — ${args.repo} (depth ${depth})`, rendered)
      } catch (error) {
        if (!shouldFallbackToGithub(error)) throw error
        // ZRead hasn't crawled this repo — fetch the full recursive tree from
        // GitHub in a single call and prune to the requested depth locally.
        const { entries, truncated } = await githubListTree(args.repo, context.abort)
        const tree = renderAsciiTree(entries, dirPath ?? "", depth)
        const note = truncated
          ? "\n\n(Note: GitHub truncated this tree at 100k entries; some deep paths may be missing.)"
          : ""
        const scope = dirPath ? ` — ${dirPath}` : ""
        return titledOutput(
          `Repo tree — ${args.repo}${scope} (via GitHub, depth ${depth})`,
          (tree || "(empty tree)") + note,
        )
      }
    },
  }),

  zai_repo_read_file: tool({
    description:
      "Read a single file from a public GitHub repository using Z.AI ZRead. Returns the file's contents. Use for: inspecting source without cloning. Repository must be public, 'owner/repo' format; path is relative to repo root. If ZRead hasn't indexed the repo, falls back to the GitHub raw-content endpoint (no token required).",
    args: {
      repo: tool.schema.string().describe("Repository in 'owner/repo' format"),
      path: tool.schema.string().describe("File path relative to repository root"),
    },
    async execute(args, context) {
      validateRepo(args.repo)
      if (!args.path || args.path.trim() === "") {
        throw new ValidationError("File path is required")
      }
      const client = getMcpClient()
      try {
        const content = await client.callTool(
          "read_file",
          { repo_name: args.repo, file_path: args.path },
          { signal: context.abort },
        )
        return titledOutput(`${args.repo}/${args.path}`, content)
      } catch (error) {
        if (!shouldFallbackToGithub(error)) throw error
        // ZRead hasn't crawled this repo — fetch the raw file from GitHub.
        const content = await githubReadFile(args.repo, args.path, context.abort)
        return titledOutput(`${args.repo}/${args.path} (via GitHub)`, content)
      }
    },
  }),
}
