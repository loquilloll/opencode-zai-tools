/**
 * Web search tool — backed by the `web_search_prime` MCP tool (Z.AI's
 * WebSearchPrime engine), reached over MCP-over-HTTP at
 * `https://api.z.ai/api/mcp/web_search_prime/mcp`.
 *
 * Why MCP and not REST? Web search shares the GLM Coding Plan's combined
 * web-search/web-reader quota (the same pool `zai_read_page` draws from).
 * The REST `POST /web_search` path on the coding base URL is a separately
 * metered surface that returns HTTP 429 / code 1113 ("no resource package")
 * even when the Coding Plan quota is active. Going through the MCP endpoint
 * bills against the correct (active) quota.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin"

import { MCP_ENDPOINTS } from "./config.js"
import { ApiError } from "./errors.js"
import { formatSearchResults, type WebSearchEntry } from "./format.js"
import { getMcpClient } from "./mcp.js"

type Recency = "oneDay" | "oneWeek" | "oneMonth" | "oneYear" | "noLimit"

/** One entry in the array the `web_search_prime` tool returns. */
interface WebSearchResult {
  title: string
  content: string
  link: string
  media?: string
  icon?: string
  refer?: string
  publish_date?: string
}

/**
 * The MCP tool returns its result as `content[0].text` — a string that is
 * JSON-encoded (and, in practice, double-wrapped). Parse repeatedly until we
 * reach an array, then hand back the entries.
 */
function parseSearchResults(text: string): WebSearchResult[] {
  let parsed: unknown = text
  for (let depth = 0; depth < 2 && !Array.isArray(parsed); depth++) {
    if (typeof parsed !== "string") break
    try {
      parsed = JSON.parse(parsed)
    } catch {
      break
    }
  }
  if (!Array.isArray(parsed)) {
    throw new ApiError(`Web search returned an unparseable response: ${text.slice(0, 200)}`, 200)
  }
  return parsed as WebSearchResult[]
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
      .describe("Maximum number of results to return (1-50). Applied client-side after the search."),
    domain_filter: tool.schema
      .string()
      .optional()
      .describe("Restrict to a domain (e.g. 'github.com', 'nodejs.org')"),
    recency_filter: tool.schema
      .enum(["oneDay", "oneWeek", "oneMonth", "oneYear", "noLimit"])
      .optional()
      .describe("Time filter: oneDay, oneWeek, oneMonth, oneYear, noLimit"),
    content_size: tool.schema
      .enum(["medium", "high"])
      .optional()
      .describe(
        "Summary detail: 'medium' (default, balanced, ~400-600 words) or 'high' (more comprehensive, ~2500 words, higher quota cost).",
      ),
    location: tool.schema
      .enum(["cn", "us"])
      .optional()
      .describe("Region guess for results: 'cn' (Chinese region, default) or 'us' (non-Chinese region)."),
  },
  async execute(args, context) {
    const client = getMcpClient(MCP_ENDPOINTS.WEB_SEARCH)
    const mcpArgs: Record<string, unknown> = { search_query: args.query }
    if (args.domain_filter) mcpArgs.search_domain_filter = args.domain_filter
    if (args.recency_filter) mcpArgs.search_recency_filter = args.recency_filter
    if (args.content_size) mcpArgs.content_size = args.content_size
    if (args.location) mcpArgs.location = args.location

    const text = await client.callTool("web_search_prime", mcpArgs, { signal: context.abort })
    const raw = parseSearchResults(text)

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
