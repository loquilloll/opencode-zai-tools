# Advanced Usage

Configuration, tuning, and architecture for the `opencode-zai-tools` plugin.
Verified against the source in `src/` (config.ts, http.ts, mcp.ts,
plugin-config.ts). Vision-specific internals (call format, local-file security,
the 1301 quirk) live in the `zai-vision` skill's `references/advanced.md`.

## Environment variables

All config is env-driven (no `opencode.json` tuple). Loaded lazily on first
tool call and cached for the process — restart opencode to pick up changes.

| Variable | Default | Purpose |
|---|---|---|
| `Z_AI_API_KEY` (or `ZAI_API_KEY`) | — | **Required.** Bearer token. Get one at <https://z.ai/manage-apikey/apikey-list> |
| `Z_AI_MODE` (or `PLATFORM_MODE`) | `ZAI` | `ZAI` or `ZHIPU` (changes base URL) |
| `Z_AI_BASE_URL` | derived from mode | Override REST base. Default `ZAI` mode uses the Coding Plan endpoint (`https://api.z.ai/api/coding/paas/v4`). To use per-call billing via the palette endpoint instead, set to `https://api.z.ai/api/palette/v1`. |
| `Z_AI_TIMEOUT` | `300000` | Per-request timeout (ms) |
| `Z_AI_VISION_MODEL` | `glm-4.6v` | Vision model id (see zai-vision skill) |
| `Z_AI_TEMPERATURE` | `0.8` | Vision temperature (see zai-vision skill) |
| `Z_AI_TOP_P` | `0.6` | Vision top_p (see zai-vision skill) |
| `Z_AI_MAX_TOKENS` | `32768` | Vision max_tokens (see zai-vision skill) |
| `ZAI_MCP_RETRY_COUNT` | `2` | Retries on 429/5xx/network |
| `ZAI_MCP_RETRY_BASE_MS` | `500` | Backoff base |
| `ZAI_MCP_RETRY_MAX_MS` | `8000` | Backoff cap |
| `ZAI_MCP_RETRY_JITTER_MS` | `250` | Backoff jitter |
| `ZAI_PLUGIN_CONFIG` | — | Test-only: point the loader at a custom config file |

The `ZHIPU` mode targets `https://open.bigmodel.cn/api/paas/v4` (the China
mainland endpoint); `ZAI` targets the international Coding Plan endpoint.

## Retry / backoff

`withRetry` (src/http.ts) runs exponential backoff: `delay = min(maxMs, baseMs
* 2**attempt) + rand(0..jitterMs)`. Retried failures: network errors, timeouts,
HTTP 429, and 5xx. Non-retriable (throw immediately): `AuthError`,
`ValidationError`, and any HTTP 4xx other than 429.

The outer opencode `AbortSignal` is composed with the per-request timeout
controller, so cancelling a tool call aborts the in-flight `fetch` promptly.

## Tool selection config

`src/plugin-config.ts` is the single source of truth. `ALL_TOOLS` (13 entries)
and `CATEGORIES` (`vision`, `search`, `reader`, `repo`) are the canonical
registries — a tool that isn't in `ALL_TOOLS` cannot be selected.

Resolution (`resolveNames`):

1. Each entry is lowercased and trimmed. Empty strings are skipped.
2. If it matches a category alias, expand to that category's tool names.
3. Else if it matches an exact tool name, add it.
4. Else collect it in `unknown` (caller logs a stderr warning, then ignores it).

Selection (`selectTools`):

- `enabled: false` → `{}` (zero tools), short-circuit.
- `tools` omitted → start from all 13. `tools: []` → zero tools (explicit).
- `tools` set → only the resolved names.
- `excludedTools` applied last, subtracted from the selected set.
- Project config overrides global per-field, **except** `excludedTools` which
  **concatenates** across both layers (defense-in-depth).

Config files: `.jsonc` is preferred over `.json` when both exist (matches
opencode's `opencode.jsonc` convention). The loader strips `//` line comments,
`/* */` block comments, and trailing commas, so plain `.json` files may also
use them. Malformed JSON / unknown keys / non-array `tools` produce a stderr
warning and fall back to defaults — the plugin never fails to load on bad
config.

## Architecture

```
src/
├── plugin.ts         ← opencode plugin entry; registers the configured subset
├── plugin-config.ts  ← zai-tools.json loader + selectTools (ALL_TOOLS, CATEGORIES)
├── config.ts         ← env-driven config, lazy-loaded, cached
├── http.ts           ← ZaiHttpClient: REST POST with retry/backoff/abort
├── mcp.ts            ← McpHttpClient: JSON-RPC over HTTP (Streamable HTTP transport)
├── vision.ts         ← 8 vision tools + callVision helper (POST /chat/completions)
├── search.ts         ← zai_search_web (POST /web_search)
├── reader.ts         ← zai_read_page (POST /reader)
├── repo.ts           ← 3 repo tools (McpHttpClient → zread/mcp)
├── image.ts          ← local file → base64 data URL; URL passthrough; security checks
├── format.ts         ← search-result markdown formatter, 64KB truncation
└── errors.ts         ← AuthError, ApiError, TimeoutError, NetworkError, ValidationError, McpError
```

**Why this isn't a wrapper around zai-cli.** The legacy `zai-cli` routed
everything through UTCP's MCP client (and a stdio `@z_ai/mcp-server` subprocess
for vision). The underlying Z.AI APIs are plain REST, so this plugin calls them
directly with `fetch`. The repo tools have no REST equivalent — they speak
MCP-over-HTTP (JSON-RPC 2.0 with the Streamable HTTP transport) directly to
`https://api.z.ai/api/mcp/zread/mcp`. No subprocess, no UTCP, no stdio MCP
server.

**Gateway wrapped errors.** Some Z.AI gateway paths return HTTP 200 with an
error body (`{success: false, code, msg}`) — e.g. when the inner service 404s
or the resource isn't provisioned on the account. `ZaiHttpClient` detects this
shape and throws an `ApiError` so callers see a useful message instead of a
silent "no content" failure.

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit
npm test              # unit tests (no API key needed; mocks fetch)
npm run test:smoke    # live API calls (requires Z_AI_API_KEY)
npm run build         # emit dist/ for publishing
```

The plugin shim at `.opencode/plugins/zai.ts` re-exports `src/plugin.ts` so
opencode's `.opencode/plugins/*.ts` auto-discovery picks it up during
development. For a published build, consumers reference `dist/plugin.js` via
`"plugin": ["opencode-zai-tools"]` in their `opencode.json`.
