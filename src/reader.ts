/**
 * Web reader tool — backed by `POST /reader`.
 *
 * Fetches a URL and returns its content as markdown (default) or plain text.
 * Mirrors the legacy `ZaiApiClient.webRead()` in zai-cli/packages/zai-cli/src/lib/api-client.ts.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin"

import { ApiError } from "./errors.js"
import { titledOutput } from "./format.js"
import { ZaiHttpClient } from "./http.js"

interface ReaderRequestBody {
  url: string
  timeout?: number
  no_cache?: boolean
  return_format?: "markdown" | "text"
  retain_images?: boolean
  no_gfm?: boolean
  with_images_summary?: boolean
  with_links_summary?: boolean
}

interface ReaderResponse {
  id?: string
  created?: number
  reader_result?: {
    content: string
    description?: string
    title?: string
    url?: string
    metadata?: Record<string, string>
  }
}

export const readerTool: ToolDefinition = tool({
  description:
    "Fetch a web page via Z.AI's reader service and extract its content as clean markdown (default) or plain text. Strips navigation/ads. Use for: reading documentation, blog posts, articles — much cleaner than raw HTML scraping.",
  args: {
    url: tool.schema.string().url().describe("Fully-qualified http(s) URL to read"),
    return_format: tool.schema
      .enum(["markdown", "text"])
      .optional()
      .describe("Output format: markdown (default) or text"),
    retain_images: tool.schema
      .boolean()
      .optional()
      .describe("Whether to keep image markdown in output (default true)"),
    with_links_summary: tool.schema
      .boolean()
      .optional()
      .describe("Append a links summary section"),
    timeout: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .describe("Per-request timeout in seconds"),
    no_cache: tool.schema.boolean().optional().describe("Bypass the reader cache"),
  },
  async execute(args, context) {
    const client = new ZaiHttpClient()
    const body: ReaderRequestBody = {
      url: args.url,
      return_format: args.return_format ?? "markdown",
      retain_images: args.retain_images ?? true,
      with_links_summary: args.with_links_summary ?? false,
    }
    if (args.timeout) body.timeout = args.timeout
    if (args.no_cache) body.no_cache = true

    const data = await client.post<ReaderResponse>("/reader", body, { signal: context.abort })
    const result = data.reader_result
    if (!result || typeof result.content !== "string" || result.content.length === 0) {
      throw new ApiError("Reader returned no content", 200)
    }
    const title = result.title ?? args.url
    return titledOutput(`Read — ${title}`, result.content)
  },
})
