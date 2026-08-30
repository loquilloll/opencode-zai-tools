<!-- ast-grep-map report · generated 2026-08-27T20:38:47.135Z · all relationships EXTRACTED via AST (no INFERRED mass; the multi-definer list below is the only ambiguity signal). -->

# Repo briefing — `C:\Users\alvins\Documents\git\opencode-zai-tools`

_Auto-generated from the PageRank graph at `.ast-grep/graph.json`. 25 files, 184 edges._

## God nodes / hubs

Files with the highest PageRank (entry points and central modules).

| File | PageRank | Distinct referencers | Top symbol |
|---|---:|---:|---|
| `src\errors.ts` | 0.4707 | 11 | `ApiError` (rank 81.63‰) |
| `src\plugin-config.ts` | 0.0756 | 1 | `PluginConfig` (rank 61.55‰) |
| `src\format.ts` | 0.0409 | 0 | `truncate` (rank 10.23‰) |
| `test\harness.ts` | 0.0409 | 0 | `TestFn` (rank 4.55‰) |
| `test\search.ts` | 0.0409 | 0 | `webSearchCallResponse` (rank 13.64‰) |
| `test\smoke-all.ts` | 0.0409 | 0 | `makeContext` (rank 13.64‰) |
| `test\smoke.ts` | 0.0409 | 0 | `summarize` (rank 40.91‰) |
| `test\vision.ts` | 0.0409 | 0 | `withTempPng` (rank 10.23‰) |
| `src\http.ts` | 0.0283 | 4 | `ZaiHttpClient` (rank 15.39‰) |
| `src\mcp.ts` | 0.0233 | 2 | `McpHttpClient` (rank 8.93‰) |

## Surprising cross-module connections

High-weight edges between files in different top-level directories — non-obvious coupling ranked by `weight × ln(1 + module-pair edge count)`.

| Score | Src | → Dst | Ident | Weight |
|---:|---|---|---|---:|
| 93.22 | `test\mcp.ts` | `src\mcp.ts` | `McpHttpClient` | 42.43 |
| 76.11 | `test\http.ts` | `src\http.ts` | `ZaiHttpClient` | 34.64 |
| 69.48 | `test\github.ts` | `src\errors.ts` | `McpError` | 31.62 |
| 53.82 | `test\repo.ts` | `src\repo.ts` | `RepoMcpClientLike` | 24.49 |
| 31.07 | `test\github.ts` | `src\errors.ts` | `ApiError` | 14.14 |
| 31.07 | `test\github.ts` | `src\errors.ts` | `McpTransportError` | 14.14 |
| 21.97 | `test\http.ts` | `src\errors.ts` | `AuthError` | 10.00 |
| 21.97 | `test\plugin-config.ts` | `src\plugin-config.ts` | `PluginConfig` | 10.00 |

## Module dependency graph

Top-level directory coupling, summed edge weights.

```mermaid
graph LR
  src["src"]
  test["test"]
  test -->|w=181.5| src
```

## Orphan / under-referenced definitions

Files whose defined symbols have no incoming references (only canonical self-edges). Candidates for dead code or entry-point-only modules.

| File | Defs | Sample identifiers |
|---|---:|---|
| `test\harness.ts` | 9 | `FetchCall`, `TestFn`, `TestResult`, `jsonResponse`, `makeToolContext` |
| `test\repo.ts` | 7 | `callTool`, `mcpNotIndexedResponses` |
| `src\format.ts` | 4 | `WebSearchEntry`, `formatSearchResults`, `titledOutput`, `truncate` |
| `test\mcp.ts` | 4 | `CapturedRequest`, `parseRequests`, `sseMultiResponse`, `sseResponse` |
| `test\vision.ts` | 4 | `ContentBlock`, `blocksFromCall`, `parsedBody`, `withTempPng` |
| `test\search.ts` | 3 | `mockMcpSearch`, `readToolCall`, `webSearchCallResponse` |
| `test\smoke-all.ts` | 3 | `ToolCase`, `classify`, `makeContext` |
| `test\plugin-config.ts` | 2 | `noGlobal`, `withWorktree` |
| `test\smoke.ts` | 1 | `summarize` |

## Multi-definer ambiguity

Identifiers defined in more than one file — symbol resolution is ambiguous without disambiguation.

| Ident | Definers | Files |
|---|---:|---|
| `execute` | 4 | `src\reader.ts`, `src\repo.ts`, `src\search.ts`, `src\vision.ts` |
| `callTool` | 3 | `src\mcp.ts`, `src\repo.ts`, `test\repo.ts` |
| `constructor` | 3 | `src\errors.ts`, `src\http.ts`, `src\mcp.ts` |
| `ContentBlock` | 2 | `src\vision.ts`, `test\vision.ts` |
| `parseEnvInt` | 2 | `src\config.ts`, `src\github.ts` |

---

_To force regeneration: delete `.ast-grep/graph.json` and restart opencode, or call `ast_grep_map` with `refresh: "always"`._