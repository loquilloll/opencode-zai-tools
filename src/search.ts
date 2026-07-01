/**
 * Web search tool — backed by `POST /web_search` (search-prime engine).
 *
 * Mirrors the legacy `ZaiApiClient.webSearch()` in zai-cli/packages/zai-cli/src/lib/api-client.ts.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin"

import { formatSearchResults, type WebSearchEntry } from "./format.js"
import { ZaiHttpClient } from "./http.js"

type Recency = "oneDay" | "oneWeek" | "oneMonth" | "oneYear" | "noLimit"

interface SearchRequestBody {
  search_engine: "search-prime"
  search_query: string
  count?: number
  search_domain_filter?: string
  search_recency_filter?: Recency
}

interface SearchResponse {
  id?: string
  created?: number
  search_result?: Array<{
    title: string
    content: string
    link: string
    media?: string
    icon?: string
    refer?: string
    publish_date?: string
  }>
}

export const searchTool: ToolDefinition = tool({
  description:
    "Real-time web search using Z.AI's WebSearchPrime engine. Returns ranked results with title, URL, summary, source, and publish date. Use for: current events, recent library docs, fact lookups. Filter by domain, recency, or limit count.",
  args: {
    query: tool.schema.string().min(1).describe("Search query string"),
    count: tool.schema
      .number()
      .int()
      .positive()
      .max(50)
      .optional()
      .describe("Maximum number of results to return (1-50)"),
    domain_filter: tool.schema
      .string()
      .optional()
      .describe("Restrict to a domain (e.g. 'github.com', 'nodejs.org')"),
    recency_filter: tool.schema
      .enum(["oneDay", "oneWeek", "oneMonth", "oneYear", "noLimit"])
      .optional()
      .describe("Time filter: oneDay, oneWeek, oneMonth, oneYear, noLimit"),
  },
  async execute(args, context) {
    const client = new ZaiHttpClient()
    const body: SearchRequestBody = {
      search_engine: "search-prime",
      search_query: args.query,
    }
    if (args.count) body.count = args.count
    if (args.domain_filter) body.search_domain_filter = args.domain_filter
    if (args.recency_filter) body.search_recency_filter = args.recency_filter

    const data = await client.post<SearchResponse>("/web_search", body, { signal: context.abort })
    const raw = data.search_result ?? []
    const entries: WebSearchEntry[] = raw.map((r) => ({
      title: r.title,
      url: r.link,
      summary: r.content,
      source: r.media || undefined,
      date: r.publish_date || undefined,
    }))
    const sliced = args.count ? entries.slice(0, args.count) : entries
    return formatSearchResults(sliced)
  },
})
