/**
 * GitHub public-API fallback for the `zai_repo_*` tools.
 *
 * Z.AI's ZRead MCP endpoint only knows about repos it has crawled. For any
 * other public repo it returns `{"code":1001,"msg":"target not found, error:
 * repo not found"}` (surfaced as an `McpError`), even though the repo clearly
 * exists on GitHub. Rather than fail hard, the repo tools catch that specific
 * signal and re-serve the request straight from GitHub's public REST/raw APIs
 * — no auth required for public repos (set `GITHUB_TOKEN` to lift the 60/hr
 * unauthenticated rate limit to 5000/hr and to enable code-search fallback).
 *
 * Three operations back the three repo tools:
 *   - `githubReadFile`   → `raw.githubusercontent.com/{owner}/{repo}/HEAD/{path}`
 *   - `githubListTree`   → `api.github.com/repos/.../git/trees/HEAD?recursive=1`
 *   - `githubCodeSearch` → `api.github.com/search/code?q=...+repo:...` (token-gated)
 *
 * `renderAsciiTree` turns the flat recursive tree list into the same
 * box-drawing tree ZRead emits, scoped to a subdirectory and pruned to a depth.
 */

import { ApiError, McpError, McpTransportError, NetworkError, TimeoutError } from "./errors.js"
import { existsSync } from "node:fs"
import { spawn } from "node:child_process"

const GITHUB_API = "https://api.github.com"
const GITHUB_RAW = "https://raw.githubusercontent.com"
const USER_AGENT = "opencode-zai-tools (zai_repo_* GitHub fallback)"
const DEFAULT_TIMEOUT_MS = 30_000
const GH_TOKEN_TIMEOUT_MS = 6_000

// --- config ----------------------------------------------------------------

function parseEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Resolve a GitHub auth token. Resolution order:
 *   1. `GITHUB_TOKEN` / `GH_TOKEN` env vars (read fresh each call)
 *   2. The `gh` CLI: `gh auth token` (spawned at most once, then cached)
 *
 * `gh` is the path of least resistance for most users — if they're logged in
 * to `gh`, the repo tools get authenticated GitHub access (5000/hr instead of
 * 60/hr, and code-search fallback for `zai_repo_search`) with zero setup.
 * Returns undefined if neither source yields a token (unauthenticated mode).
 */
export async function getGithubTokenAsync(): Promise<string | undefined> {
  const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (env) return env
  return resolveGhCliToken()
}

/** True if any GitHub token is available (env var OR `gh` CLI). */
export async function hasGithubTokenAsync(): Promise<boolean> {
  return !!(await getGithubTokenAsync())
}

// `gh` CLI result cache. `undefined` = not yet probed; once probed we remember
// the answer (including "no token") for the process lifetime so we don't shell
// out on every request. Env-var changes are picked up because they're checked
// before this cache.
let ghCliTokenCache: { token: string | undefined } | undefined
let ghCliResolving: Promise<string | undefined> | undefined

async function resolveGhCliToken(): Promise<string | undefined> {
  if (ghCliTokenCache) return ghCliTokenCache.token
  if (!ghCliResolving) {
    ghCliResolving = ghTokenProvider().then((token) => {
      ghCliTokenCache = { token }
      ghCliResolving = undefined
      return token
    })
  }
  return ghCliResolving
}

/**
 * Default `gh` token provider: locate the `gh` binary and run
 * `gh auth token`. Returns undefined if `gh` is absent, not authenticated, or
 * times out. Overridable via `_setGhTokenProviderForTests`.
 */
async function ghCliTokenProvider(): Promise<string | undefined> {
  const gh = findGhBinary()
  if (!gh) return undefined
  const r = await runSpawn(gh, ["auth", "token"], GH_TOKEN_TIMEOUT_MS)
  if (r.timedOut || r.code !== 0) return undefined
  const token = r.stdout.trim()
  return token || undefined
}

// Injectable seam so unit tests can stub the `gh` subprocess without spawning.
let ghTokenProvider: () => Promise<string | undefined> = ghCliTokenProvider

/** @internal Reset the cache + provider (tests only). */
export function _setGhTokenProviderForTests(
  provider?: () => Promise<string | undefined>,
): void {
  ghTokenProvider = provider ?? ghCliTokenProvider
  ghCliTokenCache = undefined
  ghCliResolving = undefined
}

/**
 * Locate the `gh` binary. On Windows the installer sometimes doesn't add `gh`
 * to PATH, so probe the default install locations first; elsewhere rely on
 * PATH (`runSpawn` errors gracefully if `gh` isn't found).
 */
function findGhBinary(): string | undefined {
  if (process.platform === "win32") {
    for (const c of [
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
    ]) {
      if (existsSync(c)) return c
    }
  }
  return "gh"
}

interface SpawnResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Spawn a process, capture stdout/stderr, enforce a timeout. Never throws. */
function runSpawn(cmd: string, args: string[], timeoutMs: number): Promise<SpawnResult> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let done = false
    const finish = (r: Partial<SpawnResult>) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({
        code: r.code ?? null,
        signal: r.signal ?? null,
        stdout,
        stderr,
        timedOut: !!r.timedOut,
      })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch {
      resolve({ code: -1, signal: null, stdout, stderr, timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        /* ignore */
      }
      finish({ timedOut: true })
    }, timeoutMs)
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString()
    })
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString()
    })
    child.on("error", () => finish({ code: -1 })) // ENOENT, etc.
    child.on("close", (code, signal) => finish({ code, signal }))
  })
}

// --- HTTP core -------------------------------------------------------------

/**
 * GET `url` with the GitHub-required User-Agent header and an optional bearer
 * token. Composes a timeout AbortController with the outer opencode signal so
 * either firing aborts the request. Returns the raw `Response` WITHOUT
 * checking `ok` — callers decide how to map non-2xx (text vs JSON).
 */
async function coreFetch(url: string, signal?: AbortSignal): Promise<Response> {
  const timeoutMs = parseEnvInt("ZAI_GITHUB_TIMEOUT_MS", DEFAULT_TIMEOUT_MS)
  const timeoutCtrl = new AbortController()
  const timeoutId = setTimeout(() => timeoutCtrl.abort(), timeoutMs)
  const onOuterAbort = () => timeoutCtrl.abort()

  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId)
      throw new TimeoutError(0)
    }
    signal.addEventListener("abort", onOuterAbort, { once: true })
  }

  try {
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: "application/vnd.github+json",
    }
    const token = await getGithubTokenAsync()
    if (token) headers.Authorization = `Bearer ${token}`

    try {
      return await fetch(url, { method: "GET", headers, signal: timeoutCtrl.signal })
    } catch (error) {
      // Outer cancellation always wins over our own timeout for clarity.
      if (signal?.aborted) throw new TimeoutError(0)
      if (timeoutCtrl.signal.aborted) throw new TimeoutError(timeoutMs)
      const msg = error instanceof Error ? error.message : String(error)
      throw new NetworkError(`GitHub fetch failed: ${msg}`)
    }
  } finally {
    clearTimeout(timeoutId)
    if (signal) signal.removeEventListener("abort", onOuterAbort)
  }
}

/** Parse a GitHub error body into a readable message (the API speaks JSON). */
function parseGithubMessage(body: string): string {
  if (!body) return ""
  try {
    const j = JSON.parse(body) as unknown
    if (j && typeof j === "object" && typeof (j as { message?: unknown }).message === "string") {
      return (j as { message: string }).message
    }
  } catch {
    /* not JSON — fall through to raw */
  }
  return body.slice(0, 500)
}

/** Map a non-2xx GitHub response onto a typed error with helpful wording. */
async function buildGithubError(body: string, status: number, headers: Headers): Promise<Error> {
  const detail = parseGithubMessage(body)
  if (status === 404) {
    return new ApiError(`GitHub: not found (404). ${detail}`.trim(), 404)
  }
  if (status === 401) {
    return new ApiError(
      `GitHub: authentication required (401). ${detail} Set GITHUB_TOKEN or run \`gh auth login\`.`.trim(),
      401,
    )
  }
  if (status === 403 || status === 429) {
    // Distinguish rate-limit from other 403s (e.g. token lacking scope).
    if (headers.get("X-RateLimit-Remaining") === "0") {
      const hasToken = await hasGithubTokenAsync()
      return new ApiError(
        hasToken
          ? "GitHub rate limit exceeded for the configured token."
          : "GitHub unauthenticated rate limit exceeded (60/hour). Set GITHUB_TOKEN or run `gh auth login` to raise it to 5000/hour.",
        status,
      )
    }
    return new ApiError(`GitHub ${status}: ${detail}`.trim(), status)
  }
  return new ApiError(`GitHub error (${status}): ${detail}`.trim(), status)
}

async function githubFetchText(url: string, signal?: AbortSignal): Promise<string> {
  const resp = await coreFetch(url, signal)
  const text = await resp.text()
  if (!resp.ok) throw await buildGithubError(text, resp.status, resp.headers)
  return text
}

async function githubFetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const resp = await coreFetch(url, signal)
  const text = await resp.text()
  if (!resp.ok) throw await buildGithubError(text, resp.status, resp.headers)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ApiError(`GitHub returned non-JSON (HTTP ${resp.status}): ${text.slice(0, 200)}`, resp.status)
  }
}

/** Split a path into segments and percent-encode each (keeps `/` separators). */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")
}

// --- operations ------------------------------------------------------------

/**
 * Read a single file from the default branch (`HEAD`) of a public repo via
 * the raw content CDN. Throws `ApiError(404)` if the file (or repo) is absent.
 */
export async function githubReadFile(repo: string, path: string, signal?: AbortSignal): Promise<string> {
  const url = `${GITHUB_RAW}/${repo}/HEAD/${encodePath(path)}`
  return githubFetchText(url, signal)
}

export interface GithubTreeEntry {
  path: string
  type: "blob" | "tree" | string
}
export interface GithubTree {
  entries: GithubTreeEntry[]
  /** True when the repo has >100k entries and the API truncated the list. */
  truncated: boolean
}

/**
 * Fetch the full recursive file tree of a repo's default branch in one call.
 * Returns every path (files as `blob`, directories as `tree`). Honors the
 * `truncated` flag for very large repos.
 */
export async function githubListTree(repo: string, signal?: AbortSignal): Promise<GithubTree> {
  const url = `${GITHUB_API}/repos/${repo}/git/trees/HEAD?recursive=1`
  const body = await githubFetchJson<{ tree?: GithubTreeEntry[]; truncated?: boolean }>(url, signal)
  return { entries: body.tree ?? [], truncated: !!body.truncated }
}

export interface GithubCodeMatch {
  path: string
  url: string
  score?: number
}

/**
 * Search a repo's code via GitHub's code-search API. **Requires a token** —
 * GitHub returns 401 for unauthenticated code search even on public repos.
 * Callers must check `hasGithubTokenAsync()` before calling (the token may
 * come from `GITHUB_TOKEN`/`GH_TOKEN` or the `gh` CLI).
 *
 * Returns up to `per_page` (default 20) matches ranked by relevance plus the
 * GitHub-reported total. Use `zai_repo_read_file` to read the matched files.
 */
export async function githubCodeSearch(
  repo: string,
  query: string,
  signal?: AbortSignal,
): Promise<{ matches: GithubCodeMatch[]; total: number }> {
  if (!(await hasGithubTokenAsync())) {
    throw new Error("githubCodeSearch requires a GitHub token (GITHUB_TOKEN or `gh auth login`)")
  }
  const q = encodeURIComponent(`${query} repo:${repo}`)
  const url = `${GITHUB_API}/search/code?q=${q}&per_page=20`
  const body = await githubFetchJson<{
    total_count?: number
    items?: Array<{ path?: string; html_url?: string; score?: number }>
  }>(url, signal)
  const matches: GithubCodeMatch[] = (body.items ?? []).map((it) => ({
    path: it.path ?? "",
    url: it.html_url ?? "",
    score: typeof it.score === "number" ? it.score : undefined,
  }))
  return { matches, total: body.total_count ?? matches.length }
}

// --- ASCII tree rendering --------------------------------------------------

interface TreeNode {
  name: string
  dir: boolean
  children: Map<string, TreeNode>
}

function makeNode(name: string, dir: boolean): TreeNode {
  return { name, dir, children: new Map() }
}

/** Directories first, then files; case-insensitive alphabetical within each. */
function compareNodes(a: TreeNode, b: TreeNode): number {
  if (a.dir !== b.dir) return a.dir ? -1 : 1
  return a.name.localeCompare(b.name, "en", { sensitivity: "base" })
}

/** Insert a slash-separated path into the tree, marking the leaf as dir/file. */
function insertNode(root: TreeNode, segments: string[], isDir: boolean): void {
  let node = root
  for (let i = 0; i < segments.length; i++) {
    const name = segments[i]
    if (!name) continue
    const isLeaf = i === segments.length - 1
    let child = node.children.get(name)
    if (!child) {
      child = makeNode(name, isLeaf ? isDir : true)
      node.children.set(name, child)
    } else if (isLeaf && isDir) {
      // A file/dir name collision favors "directory".
      child.dir = true
    }
    node = child
  }
}

function renderNode(node: TreeNode, prefix: string, lines: string[]): void {
  const entries = [...node.children.values()].sort(compareNodes)
  entries.forEach((child, i) => {
    const last = i === entries.length - 1
    const branch = last ? "└── " : "├── "
    const suffix = child.dir ? "/" : ""
    lines.push(`${prefix}${branch}${child.name}${suffix}`)
    if (child.children.size > 0) {
      renderNode(child, prefix + (last ? "    " : "│   "), lines)
    }
  })
}

/**
 * Render `entries` (the flat list from `githubListTree`) as a box-drawing
 * ASCII tree, scoped to `basePath` and pruned to `depth` levels (level 1 =
 * immediate children of the base). Output mirrors ZRead's tree format.
 *
 * Entries deeper than `depth` are not dropped outright — their ancestor at
 * the depth boundary is still inserted as a collapsed directory, so a pruned
 * subtree shows up as e.g. `├── src/` even if the only evidence is a deeply
 * nested file. (The git-trees API also emits explicit `tree` entries for
 * every directory, but this keeps rendering correct even if some are absent.)
 */
export function renderAsciiTree(entries: GithubTreeEntry[], basePath: string, depth: number): string {
  const base = basePath.replace(/^\/+|\/+$/g, "")
  const root = makeNode("", true)

  for (const entry of entries) {
    let rel: string
    if (base) {
      if (entry.path === base) continue // the base dir itself
      if (!entry.path.startsWith(`${base}/`)) continue
      rel = entry.path.slice(base.length + 1)
    } else {
      rel = entry.path
    }
    if (!rel) continue
    const segments = rel.split("/")
    if (segments.length > depth) {
      // Pruned: surface only the ancestor path at the depth boundary, which
      // is necessarily a directory (it has the descendant we're truncating).
      insertNode(root, segments.slice(0, depth), true)
    } else {
      insertNode(root, segments, entry.type === "tree")
    }
  }

  const lines: string[] = []
  renderNode(root, "", lines)
  return lines.join("\n")
}

// --- error detection -------------------------------------------------------

/**
 * True when an error is ZRead's "I haven't crawled this repo" signal
 * (`code 1001`). Detects both the JSON body ZRead embeds in the MCP tool
 * result text and a free-text fallback, so we don't over-trigger on unrelated
 * failures (auth, network, genuine file-not-found within an indexed repo).
 */
export function isRepoNotIndexedError(error: unknown): boolean {
  if (!(error instanceof McpError)) return false
  const msg = error.message
  try {
    const j = JSON.parse(msg) as unknown
    if (j && typeof j === "object" && (j as { code?: unknown }).code === 1001) return true
  } catch {
    /* not JSON — try the text patterns below */
  }
  return /repo(?:sitory)? not found|target not found|repo(?:sitory)? (?:is )?not indexed/i.test(msg)
}

/**
 * True when the repo tools should fall back to GitHub. Two cases:
 *   - ZRead explicitly says the repo isn't indexed (`code 1001` / "repo not
 *     found"), OR
 *   - the MCP transport gave us nothing usable (`McpTransportError`: empty or
 *     non-JSON-RPC body). ZRead occasionally returns a garbled/empty response
 *     for unindexed repos instead of the clean 1001 result — and the body, now
 *     surfaced in the error, often still contains the not-found signal.
 *
 * Auth/validation/timeout errors are NOT fallback triggers — those need user
 * action, not a GitHub detour.
 */
export function shouldFallbackToGithub(error: unknown): boolean {
  return isRepoNotIndexedError(error) || error instanceof McpTransportError
}
