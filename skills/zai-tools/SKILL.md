---
name: zai-tools
description: |
  5 native opencode tools backed by Z.AI's HTTP APIs:
  - Search: real-time web search with domain/recency filters (WebSearchPrime)
  - Reader: web page → clean markdown extraction
  - Repo (3): semantic search, directory tree, file read of public GitHub repos (ZRead)
  Use for web search, page reading, or GitHub exploration. Requires Z_AI_API_KEY. Part of the opencode-zai-tools plugin; the 8 vision tools live in the separate zai-vision skill.
---

# ZAI Tools

Native opencode plugin registering 5 non-vision tools that call [Z.AI](https://z.ai)'s
HTTP APIs directly via `fetch` (search/reader) and MCP-over-HTTP (repo). The 8
vision tools are documented in the separate `zai-vision` skill. Auto-discovered
from `.opencode/plugins/zai.ts`; also publishable as `opencode-zai-tools`
(`"plugin": ["opencode-zai-tools"]`).

## Setup

Requires `Z_AI_API_KEY` (read lazily on first tool call — a missing key errors
only when a `zai_*` tool runs, not at opencode startup). Get a key at
<https://z.ai/manage-apikey/apikey-list>.

```powershell
$env:Z_AI_API_KEY = "<your-key>"     # PowerShell
```
```bash
export Z_AI_API_KEY="<your-key>"     # bash
```

## Tools (5)

| Tool | What it does |
|---|---|
| `zai_search_web` | Real-time web search (WebSearchPrime) |
| `zai_read_page` | Fetch a URL → clean markdown/text |
| `zai_repo_search` | Semantic search of a public GitHub repo (ZRead) |
| `zai_repo_tree` | Directory structure of a public GitHub repo |
| `zai_repo_read_file` | Read a single file from a public GitHub repo |

(The plugin also registers 8 `zai_vision_*` tools — see the `zai-vision` skill.)

## Quick Start

Web search / reader:

```
zai_search_web   query="React 19" count=5
zai_search_web   query="opencode release notes" recency_filter="oneMonth" domain_filter="opencode.ai"
zai_read_page    url="https://docs.example.com/api"
zai_read_page    url="https://docs.example.com/api" return_format="text" with_links_summary=true
```

Explore a remote GitHub repo (`owner/repo`, public only):

```
zai_repo_tree       repo="openai/codex" depth=2
zai_repo_search     repo="facebook/react" query="server components"
zai_repo_search     repo="openai/codex" query="config" language="en"
zai_repo_read_file  repo="opencode-ai/opencode" path="README.md"
```

**Repos ZRead hasn't indexed:** ZRead only knows repos it has crawled. If a
repo isn't indexed, `zai_repo_tree` and `zai_repo_read_file` automatically
fall back to GitHub's public APIs (raw content + git-trees) and still work —
**no token required**. `zai_repo_search` falls back to GitHub code search,
which needs auth — the plugin resolves a token from `GITHUB_TOKEN` →
`GH_TOKEN` → **the `gh` CLI** (`gh auth token`), so `gh auth login` is
usually all it takes. Without any token it returns guidance pointing at
tree/read_file. A token also lifts the unauthenticated 60 req/hr GitHub limit
to 5000/hr.

## Arguments

Search: `recency_filter` ∈ `oneDay | oneWeek | oneMonth | oneYear | noLimit`;
`count` 1–50; `domain_filter` e.g. `github.com`. Repo search `language` ∈
`en | zh`. Repo tree `depth` 1–5 (`>1` makes sequential ZRead calls, expanding
immediate subdirectories). Reader `return_format` ∈ `markdown | text`;
`retain_images`, `with_links_summary`, `no_cache` booleans; `timeout` (seconds).

## Tool selection (config file)

You don't have to install all 13 tools. Drop a `zai-tools.json` (or `.jsonc`)
in `.opencode/` (project) and/or `~/.config/opencode/` (global). Project
overrides global; `excludedTools` concat across both. Schema:

```jsonc
{
  "enabled": true,                              // false disables ALL. Default true.
  "tools": ["vision", "search"],                // allowlist: alias or exact name. Omit = all 13.
  "excludedTools": ["zai_vision_analyze_video"] // denylist, applied after `tools`.
}
```

**Category aliases** (case-insensitive): `vision` (8 tools — see zai-vision
skill), `search`, `reader`, `repo` (3 tools). Exact tool names (e.g.
`"zai_repo_tree"`) work everywhere. JSONC comments (`//`, `/* */`) supported.
Bad config never fails the plugin — it warns on stderr and falls back to
defaults.

## Output

Each tool returns a `{ title, output }` pair (rendered as a titled markdown
block): a header line (`# Web search — 5 results`, `# Read — <title>`,
`# Repo tree — openai/codex`, …) followed by the endpoint content. Search also
returns structured `metadata: { count, results }`. Any output over 64KB is
truncated with a `…[truncated N chars]` marker.

## Error behavior

- Missing `Z_AI_API_KEY` or 401/403 → `AuthError` with the key-management URL.
- 429/5xx/network → retried with exponential backoff + jitter
  (`ZAI_MCP_RETRY_*` env vars).
- Invalid `repo`/`path` → `ValidationError` with a hint.
- Empty reader response → `ApiError`.
- Repo not indexed by ZRead (code 1001, or empty/garbled response) →
  `zai_repo_tree` / `zai_repo_read_file` fall back to GitHub automatically;
  `zai_repo_search` falls back to GitHub code search using a token from
  `GITHUB_TOKEN` / `GH_TOKEN` / `gh` CLI, else returns guidance.

Full env-var reference, retry/backoff tuning, and architecture: see
`references/advanced.md`. Vision-specific behavior (local-file security, the
1301 quirk, model params) is in the `zai-vision` skill.
