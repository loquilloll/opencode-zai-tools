# opencode-zai-tools

A native [opencode](https://opencode.ai) plugin that registers 13 custom tools
backed by [Z.AI](https://z.ai)'s HTTP APIs — **vision, web search, web reader,
and GitHub repo exploration**. No `zai-cli` subprocess, no UTCP SDK, no MCP
stdio server: every tool calls Z.AI's REST endpoints directly via `fetch`
(except the repo tools, which speak MCP-over-HTTP JSON-RPC to ZRead).

## Tools

| Tool | What it does |
|---|---|
| `zai_vision_analyze_image` | General image analysis via GLM-4.6V |
| `zai_vision_ui_to_code` | Convert a UI screenshot to code |
| `zai_vision_extract_text` | OCR for code, terminals, documents |
| `zai_vision_diagnose_error` | Diagnose an error from a screenshot |
| `zai_vision_explain_diagram` | Interpret a technical diagram |
| `zai_vision_analyze_chart` | Analyze a data visualization |
| `zai_vision_diff_images` | Compare two UI screenshots |
| `zai_vision_analyze_video` | Analyze video content |
| `zai_search_web` | Real-time web search (WebSearchPrime) |
| `zai_read_page` | Fetch a URL → clean markdown/text |
| `zai_repo_search` | Semantic search of a public GitHub repo (ZRead) |
| `zai_repo_tree` | Directory structure of a public GitHub repo |
| `zai_repo_read_file` | Read a single file from a public GitHub repo |

## Install

### Option A — local plugin (this repo)

Clone, install, and run `opencode` from the repo root. The shim at
`.opencode/plugins/zai.ts` is auto-discovered:

```bash
git clone <this-repo> opencode-zai-tools
cd opencode-zai-tools
npm install
opencode   # plugin auto-loads; tools appear in the agent tool list
```

### Option B — published package

After `npm run build` emits `dist/`, reference the package in your project's
`opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-zai-tools"]
}
```

## Tool selection (config file)

You don't have to install all 13 tools. Drop a `zai-tools.json` file in:

- `.opencode/zai-tools.json` (project-scoped), and/or
- `~/.config/opencode/zai-tools.json` (global)

Project config overrides global; both can be present. Schema:

```jsonc
{
  // Master switch. false disables ALL tools. Default: true.
  "enabled": true,

  // Allowlist. Each entry is a category alias or an exact tool name.
  // If omitted, all 13 tools are registered.
  // Empty array [] registers nothing.
  "tools": ["vision", "search"],

  // Denylist (applied after `tools`). Same entry format.
  // Concatenated across project + global configs.
  "excludedTools": ["zai_vision_analyze_video"]
}
```

**Category aliases** (case-insensitive, whitespace-trimmed):

| Alias   | Expands to                                          |
|---------|-----------------------------------------------------|
| `vision` | all 8 `zai_vision_*` tools                         |
| `search` | `zai_search_web`                                    |
| `reader` | `zai_read_page`                                     |
| `repo`   | all 3 `zai_repo_*` tools                           |

Exact tool names (e.g. `"zai_repo_tree"`) work everywhere aliases do.

**Examples:**

```jsonc
// Just vision + search
{ "tools": ["vision", "search"] }

// Everything except video and the 3 repo tools
{ "excludedTools": ["zai_vision_analyze_video", "repo"] }

// Disable the plugin entirely
{ "enabled": false }

// Pin a single tool
{ "tools": ["zai_read_page"] }
```

JSONC (line `//` and block `/* */` comments) is supported. Unknown keys,
malformed JSON, and unrecognized tool names produce a stderr warning and are
ignored — the plugin never fails to load on a bad config.

## Configuration

All configuration is via environment variables (no `opencode.json` tuple). The
plugin loads lazily — it registers tools at startup but only reads env vars on
first invocation, so a missing API key produces a helpful error when a tool
runs rather than blocking opencode startup.

| Variable | Default | Purpose |
|---|---|---|
| `Z_AI_API_KEY` (or `ZAI_API_KEY`) | — | **Required.** Bearer token. Get one at <https://z.ai/manage-apikey/apikey-list> |
| `Z_AI_MODE` (or `PLATFORM_MODE`) | `ZAI` | `ZAI` or `ZHIPU` (changes base URL) |
| `Z_AI_BASE_URL` | derived from mode | Override REST base. The default `ZAI` mode uses the Coding Plan endpoint (`https://api.z.ai/api/coding/paas/v4`). To use per-call billing via the palette endpoint instead, set to `https://api.z.ai/api/palette/v1`. |
| `Z_AI_TIMEOUT` | `300000` | Per-request timeout (ms) |
| `Z_AI_VISION_MODEL` | `glm-4.6v` | Vision model id |
| `Z_AI_TEMPERATURE` | `0.8` | Vision temperature |
| `Z_AI_TOP_P` | `0.6` | Vision top_p |
| `Z_AI_MAX_TOKENS` | `32768` | Vision max_tokens |
| `ZAI_MCP_RETRY_COUNT` | `2` | Retries on 429/5xx/network |
| `ZAI_MCP_RETRY_BASE_MS` | `500` | Backoff base |
| `ZAI_MCP_RETRY_MAX_MS` | `8000` | Backoff cap |
| `ZAI_MCP_RETRY_JITTER_MS` | `250` | Backoff jitter |
| `GITHUB_TOKEN` (or `GH_TOKEN`) | — | Optional. Authenticates the repo-tool GitHub fallback (raises the rate limit 60→5000/hr and enables `zai_repo_search` code search). If unset, the plugin falls back to the `gh` CLI (`gh auth token`), so `gh auth login` is usually enough. |
| `ZAI_GITHUB_TIMEOUT_MS` | `30000` | Per-request timeout for the GitHub fallback |

PowerShell:

```powershell
$env:Z_AI_API_KEY = "<your-key>"
opencode
```

Bash:

```bash
export Z_AI_API_KEY="<your-key>"
opencode
```

## Architecture

```
src/
├── plugin.ts    ← opencode plugin entry; registers all 13 tools
├── config.ts    ← env-driven config, lazy-loaded, cached
├── http.ts      ← ZaiHttpClient: REST POST with retry/backoff/abort
├── mcp.ts       ← McpHttpClient: JSON-RPC over HTTP (Streamable HTTP transport)
├── vision.ts    ← 8 vision tools + callVision helper
├── search.ts    ← zai_search_web
├── reader.ts    ← zai_read_page
├── repo.ts      ← 3 repo tools (ZRead via McpHttpClient, with GitHub fallback)
├── github.ts    ← GitHub raw/git-trees/code-search fallback for the repo tools
├── image.ts     ← local file → base64 data URL; URL passthrough
├── format.ts    ← search-result markdown formatter, truncation
└── errors.ts    ← AuthError, ApiError, TimeoutError, NetworkError, ValidationError, McpError
```

**Why this isn't a wrapper around zai-cli.** The legacy `zai-cli` routed
everything through UTCP's MCP client (and a stdio `@z_ai/mcp-server`
subprocess for vision). The underlying Z.AI APIs are plain REST, so this
plugin calls them directly with `fetch`. The repo tools have no REST
equivalent — they speak MCP-over-HTTP (JSON-RPC 2.0 with the Streamable HTTP
transport) directly to `https://api.z.ai/api/mcp/zread/mcp`.

**Repo-tool GitHub fallback.** ZRead only knows repos it has crawled; for any
other public repo it returns `code 1001 "repo not found"` (or, occasionally,
an empty/garbled body). When that happens, the repo tools transparently
re-serve the request from GitHub's public APIs (`raw.githubusercontent.com`
for `read_file`, `git/trees?recursive=1` for `tree`, rendered to the same
ASCII-tree format) — **no token required**. `zai_repo_search` can't fall back
tokenless (GitHub code search needs auth), so it authenticates via a token
resolved from `GITHUB_TOKEN` → `GH_TOKEN` → **the `gh` CLI (`gh auth token`)**
— if any of those is available it runs GitHub code search, otherwise it
returns guidance pointing at `zai_repo_tree`/`zai_repo_read_file`. A token
(again, env var or `gh`) also lifts the unauthenticated 60 req/hr limit to
5000/hr for all three tools.

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit
npm test              # 60+ unit tests (no API key needed; mocks fetch)
npm run test:smoke    # 4 live API calls (requires Z_AI_API_KEY)
npm run build         # emit dist/ for publishing
```

## License

MIT
