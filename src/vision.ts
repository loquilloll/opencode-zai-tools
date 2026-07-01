/**
 * Vision tools (8) — all backed by `POST /chat/completions` with the
 * OpenAI-compatible multimodal message format and `model: "glm-4.6v"`.
 *
 * The 8 sub-tools differ only in:
 *   - default prompt
 *   - which optional hint fields they accept (outputType, language, ...)
 *
 * Each tool folds its hints into the text portion of the user message,
 * exactly the way the zai-cli MCP server does internally.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin"

import { loadConfig } from "./config.js"
import { ApiError } from "./errors.js"
import { ZaiHttpClient } from "./http.js"
import { resolveImageSource, resolveVideoSource } from "./image.js"
import { titledOutput } from "./format.js"

// --- Multimodal message types (OpenAI-compatible chat format) -------------

interface ImageUrlBlock {
  type: "image_url"
  image_url: { url: string }
}
interface VideoUrlBlock {
  type: "video_url"
  video_url: { url: string }
}
interface TextBlock {
  type: "text"
  text: string
}
type ContentBlock = ImageUrlBlock | VideoUrlBlock | TextBlock

interface ChatResponse {
  choices?: Array<{
    message?: { content?: string; reasoning_content?: string }
    finish_reason?: string
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

// --- Default prompts (verbatim from zai-cli/commands/vision.ts) -----------

const DEFAULT_PROMPTS = {
  analyze: "Describe this image in detail.",
  uiToCode: "Convert this UI to production-ready code.",
  extractText: "Extract all text from this image.",
  diagnoseError: "Diagnose this error and suggest fixes.",
  diagram: "Explain this technical diagram.",
  chart: "Analyze this data visualization.",
  diff: "Compare these two UI screenshots and identify differences.",
  video: "Analyze this video content.",
} as const

// --- Core call ------------------------------------------------------------

/**
 * Send a multimodal chat completion request to glm-4.6v and return the
 * text content of the first choice.
 */
export async function callVision(
  blocks: ContentBlock[],
  signal: AbortSignal,
): Promise<string> {
  const config = loadConfig()
  const client = new ZaiHttpClient(config)
  const body = {
    model: config.visionModel,
    messages: [{ role: "user", content: blocks }],
    thinking: { type: "enabled" },
    stream: false,
    temperature: config.temperature,
    top_p: config.topP,
    max_tokens: config.maxTokens,
  }
  const response = await client.post<ChatResponse>("/chat/completions", body, { signal })
  const content = response.choices?.[0]?.message?.content
  if (typeof content !== "string" || content.length === 0) {
    throw new ApiError("Vision model returned no content", 200)
  }
  return content
}

/** Build a text block with optional bracketed hint prefixes. */
function buildTextBlock(prompt: string, hints: Record<string, string | undefined>): TextBlock {
  const entries = Object.entries(hints).filter(([, v]) => v && v.trim() !== "")
  const prefix = entries.map(([k, v]) => `[${k}: ${v}]`).join("\n")
  const text = prefix ? `${prefix}\n\n${prompt}` : prompt
  return { type: "text", text }
}

// --- 8 tool definitions ---------------------------------------------------

export const visionTools: Record<string, ToolDefinition> = {
  zai_vision_analyze_image: tool({
    description:
      "Analyze an image using Z.AI's GLM-4.6V vision model and return a detailed description. Use for: image content understanding, scene/object identification, general visual Q&A. Accepts image URLs (http/https) or local file paths (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema
        .string()
        .describe("Image URL (http/https) or absolute/relative local file path"),
      prompt: tool.schema
        .string()
        .optional()
        .describe("Optional question or instruction about the image"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.analyze
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [buildTextBlock(prompt, {}), { type: "image_url", image_url: { url } }],
        context.abort,
      )
      return titledOutput("Vision — analyze image", content)
    },
  }),

  zai_vision_ui_to_code: tool({
    description:
      "Convert a UI screenshot to production-ready code (HTML/CSS/JSX/etc.) using GLM-4.6V. Useful for: design-to-code workflows, replicating a layout. Accepts image URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema.string().describe("UI screenshot URL or local file path"),
      output_type: tool.schema
        .enum(["code", "prompt", "spec", "description"])
        .optional()
        .describe("What to produce: code, prompt, spec, or description"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.uiToCode
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, { "Output type": args.output_type }),
          { type: "image_url", image_url: { url } },
        ],
        context.abort,
      )
      return titledOutput("Vision — UI to code", content)
    },
  }),

  zai_vision_extract_text: tool({
    description:
      "Extract text from an image (OCR) using GLM-4.6V. Ideal for code screenshots, terminal output, scanned documents. Returns the extracted text. Accepts image URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema.string().describe("Image URL or local file path"),
      programming_language: tool.schema
        .string()
        .optional()
        .describe("Hint for code screenshots (e.g. python, typescript)"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.extractText
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, {
            Language: args.programming_language,
          }),
          { type: "image_url", image_url: { url } },
        ],
        context.abort,
      )
      return titledOutput("Vision — extract text", content)
    },
  }),

  zai_vision_diagnose_error: tool({
    description:
      "Diagnose an error from a screenshot using GLM-4.6V. Use on screenshots of stack traces, build failures, terminal errors. Returns diagnosis + suggested fixes. Accepts image URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema.string().describe("Error screenshot URL or local file path"),
      context: tool.schema
        .string()
        .optional()
        .describe("Additional context (e.g. 'during npm install')"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.diagnoseError
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, { Context: args.context }),
          { type: "image_url", image_url: { url } },
        ],
        context.abort,
      )
      return titledOutput("Vision — diagnose error", content)
    },
  }),

  zai_vision_explain_diagram: tool({
    description:
      "Interpret a technical diagram (architecture, flowchart, UML, etc.) using GLM-4.6V. Returns an explanation of the components and their relationships. Accepts image URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema.string().describe("Diagram image URL or local file path"),
      diagram_type: tool.schema
        .string()
        .optional()
        .describe("Hint (e.g. architecture, sequence, state-machine)"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.diagram
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, { "Diagram type": args.diagram_type }),
          { type: "image_url", image_url: { url } },
        ],
        context.abort,
      )
      return titledOutput("Vision — explain diagram", content)
    },
  }),

  zai_vision_analyze_chart: tool({
    description:
      "Analyze a data visualization (chart, graph, plot) using GLM-4.6V. Returns a description of the data, trends, and notable features. Accepts image URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      image_source: tool.schema.string().describe("Chart image URL or local file path"),
      analysis_focus: tool.schema
        .string()
        .optional()
        .describe("What to focus on (e.g. 'trend over time', 'outliers')"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.chart
      const url = resolveImageSource(args.image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, { Focus: args.analysis_focus }),
          { type: "image_url", image_url: { url } },
        ],
        context.abort,
      )
      return titledOutput("Vision — analyze chart", content)
    },
  }),

  zai_vision_diff_images: tool({
    description:
      "Compare two UI screenshots using GLM-4.6V and identify the differences. Use for: visual regression checks, before/after comparisons. Both sources can be URLs or local files (jpg/jpeg/png, max 5MB).",
    args: {
      expected_image_source: tool.schema.string().describe("Expected/baseline image URL or path"),
      actual_image_source: tool.schema.string().describe("Actual/current image URL or path"),
      prompt: tool.schema.string().optional().describe("Additional instructions"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.diff
      const expectedUrl = resolveImageSource(args.expected_image_source, context.worktree)
      const actualUrl = resolveImageSource(args.actual_image_source, context.worktree)
      const content = await callVision(
        [
          buildTextBlock(prompt, {}),
          { type: "image_url", image_url: { url: expectedUrl } },
          { type: "image_url", image_url: { url: actualUrl } },
        ],
        context.abort,
      )
      return titledOutput("Vision — diff images", content)
    },
  }),

  zai_vision_analyze_video: tool({
    description:
      "Analyze video content using GLM-4.6V. Returns a description/summary of the video. Accepts video URLs (http/https) or local file paths (mp4/mov/m4v, max 8MB).",
    args: {
      video_source: tool.schema.string().describe("Video URL or local file path"),
      prompt: tool.schema.string().optional().describe("Question or instruction about the video"),
    },
    async execute(args, context) {
      const prompt = args.prompt?.trim() || DEFAULT_PROMPTS.video
      const url = resolveVideoSource(args.video_source, context.worktree)
      const content = await callVision(
        [buildTextBlock(prompt, {}), { type: "video_url", video_url: { url } }],
        context.abort,
      )
      return titledOutput("Vision — analyze video", content)
    },
  }),
}
