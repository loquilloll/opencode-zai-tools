/**
 * Output formatting helpers for the zai tools.
 *
 * Tools return either a string (most vision and repo results) or a structured
 * `{title, output, metadata}` for results that have both a human-readable
 * summary and structured data (search). The helpers here keep the formatting
 * consistent and cap very large outputs so the LLM context isn't blown out.
 */

import type { ToolResult } from "@opencode-ai/plugin"

/** Hard cap on any string we hand back to the LLM. Truncated with a marker. */
const MAX_OUTPUT_CHARS = 64 * 1024

export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text
  // Keep the head; the tail is usually references/footer noise.
  return `${text.slice(0, max)}\n\n…[truncated ${text.length - max} chars]`
}

export interface WebSearchEntry {
  title: string
  url: string
  summary: string
  source?: string
  date?: string
}

/**
 * Format a ranked search-result list as markdown; also returns structured
 * metadata for downstream consumers.
 */
export function formatSearchResults(results: WebSearchEntry[]): ToolResult {
  if (results.length === 0) {
    return {
      title: "Web search",
      output: "No results found.",
      metadata: { count: 0, results: [] },
    }
  }
  const lines = results.map((r, i) => {
    const head = `### ${i + 1}. ${r.title}`
    const meta = [r.source, r.date].filter(Boolean).join(" · ")
    return `${head}\n${r.url}${meta ? `\n_${meta}_` : ""}\n\n${r.summary.trim()}`
  })
  return {
    title: `Web search — ${results.length} result${results.length === 1 ? "" : "s"}`,
    output: truncate(lines.join("\n\n---\n\n")),
    metadata: { count: results.length, results },
  }
}

/** Wrap a free-form string output with an optional title and truncation. */
export function titledOutput(title: string, output: string): ToolResult {
  return { title, output: truncate(output) }
}
