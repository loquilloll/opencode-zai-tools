// Comprehensive smoke test: invokes all 13 tools against the live Z.AI API.
// Run with: npm run test:smoke:all
//
// For each tool we capture: PASS / FAIL + the failure category:
//   - api_error:   HTTP error from Z.AI (429, 404, etc.) — not a plugin bug
//   - plugin_bug:  crash, wrong endpoint, bad request body, parse failure
//   - success:     tool returned a non-empty result
//
// Usage: $env:Z_AI_API_KEY="<key>"; npm run test:smoke:all

import { loadConfig } from "../src/config.js"
import { readerTool } from "../src/reader.js"
import { repoTools } from "../src/repo.js"
import { searchTool } from "../src/search.js"
import { visionTools } from "../src/vision.js"
import type { ToolDefinition } from "@opencode-ai/plugin"

// A small, stable, public-domain test image (PNG).
const TEST_IMAGE_URL =
  "https://raw.githubusercontent.com/openai/clip/main/CLIP.png"
// A short sample video (small mp4) — using a tiny public sample.
const TEST_VIDEO_URL =
  "https://www.w3schools.com/html/mov_bbb.mp4"
const TEST_PAGE_URL = "https://opencode.ai/docs/plugins/"
const TEST_REPO = "sst/opencode"

function makeContext(timeoutMs = 90_000) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  t.unref?.()
  return {
    sessionID: "smoke",
    messageID: "smoke",
    agent: "smoke",
    directory: process.cwd(),
    worktree: process.cwd(),
    abort: ctrl.signal,
    metadata: () => {},
    ask: async () => {},
  }
}

interface ToolCase {
  name: string
  tool: ToolDefinition
  args: Record<string, unknown>
  /** Validates the result; returns null if OK, or an error message. */
  validate?: (result: unknown) => string | null
}

const cases: ToolCase[] = [
  {
    name: "zai_search_web",
    tool: searchTool,
    args: { query: "opencode plugin docs", count: 2 },
    validate: (r) => {
      const obj = r as { output?: string; metadata?: { count?: number } }
      if (obj.metadata?.count && obj.metadata.count > 0) return null
      return "expected >=1 search result"
    },
  },
  {
    name: "zai_read_page",
    tool: readerTool,
    args: { url: TEST_PAGE_URL },
    validate: (r) => {
      const out = (r as { output?: string }).output ?? ""
      return out.length > 100 && /opencode/i.test(out) ? null : "expected markdown mentioning opencode"
    },
  },
  // --- 8 vision tools ---
  {
    name: "zai_vision_analyze_image",
    tool: visionTools.zai_vision_analyze_image,
    args: { image_source: TEST_IMAGE_URL, prompt: "Describe in one sentence." },
    validate: (r) => (((r as { output?: string }).output ?? "").length > 5 ? null : "empty vision output"),
  },
  {
    name: "zai_vision_ui_to_code",
    tool: visionTools.zai_vision_ui_to_code,
    args: { image_source: TEST_IMAGE_URL, output_type: "description" },
  },
  {
    name: "zai_vision_extract_text",
    tool: visionTools.zai_vision_extract_text,
    args: { image_source: TEST_IMAGE_URL },
  },
  {
    name: "zai_vision_diagnose_error",
    tool: visionTools.zai_vision_diagnose_error,
    args: { image_source: TEST_IMAGE_URL, context: "smoke test" },
  },
  {
    name: "zai_vision_explain_diagram",
    tool: visionTools.zai_vision_explain_diagram,
    args: { image_source: TEST_IMAGE_URL, diagram_type: "architecture" },
  },
  {
    name: "zai_vision_analyze_chart",
    tool: visionTools.zai_vision_analyze_chart,
    args: { image_source: TEST_IMAGE_URL, analysis_focus: "trends" },
  },
  {
    name: "zai_vision_diff_images",
    tool: visionTools.zai_vision_diff_images,
    args: {
      expected_image_source: TEST_IMAGE_URL,
      actual_image_source: TEST_IMAGE_URL,
      prompt: "Compare (same image, should report no differences).",
    },
  },
  {
    name: "zai_vision_analyze_video",
    tool: visionTools.zai_vision_analyze_video,
    args: { video_source: TEST_VIDEO_URL, prompt: "Describe in one sentence." },
  },
  // --- 3 repo tools (MCP-over-HTTP transport) ---
  {
    name: "zai_repo_search",
    tool: repoTools.zai_repo_search,
    args: { repo: TEST_REPO, query: "plugin tools register" },
    validate: (r) => (((r as { output?: string }).output ?? "").length > 10 ? null : "empty repo search"),
  },
  {
    name: "zai_repo_tree",
    tool: repoTools.zai_repo_tree,
    args: { repo: TEST_REPO, depth: 1 },
    validate: (r) => (((r as { output?: string }).output ?? "").length > 10 ? null : "empty repo tree"),
  },
  {
    name: "zai_repo_read_file",
    tool: repoTools.zai_repo_read_file,
    args: { repo: TEST_REPO, path: "README.md" },
    validate: (r) => {
      const out = (r as { output?: string }).output ?? ""
      return out.length > 50 ? null : "expected README content"
    },
  },
]

function classify(name: string, error: unknown): "api_error" | "plugin_bug" {
  const msg = error instanceof Error ? error.message : String(error)
  // 4xx/5xx HTTP errors with a clear status are server-side.
  if (/\b(4\d\d|5\d\d)\b/.test(msg)) return "api_error"
  if (/rate.?limit|insufficient balance|quota|timeout|timed out/i.test(msg)) return "api_error"
  // If we crashed without ever reaching the API, that's our bug.
  if (/ValidationError|File not found|magic byte|outside the project worktree/i.test(msg)) return "plugin_bug"
  if (/MCP response|JSON-RPC|fetch failed|empty|unparseable/i.test(msg)) {
    console.error(`    [${name}] possible plugin bug — investigate: ${msg.slice(0, 200)}`)
    return "plugin_bug"
  }
  return "api_error"
}

const results: Array<{ name: string; status: string; detail: string }> = []
const cfg = loadConfig()
console.log(`\nZ.AI mode: ${cfg.mode}, base: ${cfg.baseUrl}, model: ${cfg.visionModel}\n`)

for (const c of cases) {
  process.stdout.write(`• ${c.name}... `)
  try {
    const result = await c.tool.execute(c.args as never, makeContext() as never)
    const validationError = c.validate?.(result)
    if (validationError) {
      results.push({ name: c.name, status: "FAIL_VALIDATE", detail: validationError })
      console.log(`FAIL_VALIDATE (${validationError})`)
    } else {
      const preview =
        typeof result === "string"
          ? result.slice(0, 80).replace(/\s+/g, " ")
          : ((result as { output?: string }).output ?? "").slice(0, 80).replace(/\s+/g, " ")
      results.push({ name: c.name, status: "PASS", detail: preview })
      console.log(`PASS — ${preview}…`)
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const category = classify(c.name, error)
    results.push({ name: c.name, status: `FAIL_${category}`, detail: msg.slice(0, 200) })
    console.log(`FAIL_${category} — ${msg.slice(0, 200).replace(/\s+/g, " ")}`)
  }
}

console.log(`\n=== summary ===`)
const pass = results.filter((r) => r.status === "PASS").length
const apiFail = results.filter((r) => r.status === "FAIL_api_error").length
const pluginFail = results.filter((r) => r.status === "FAIL_plugin_bug").length
const validateFail = results.filter((r) => r.status === "FAIL_VALIDATE").length
console.log(
  `  ${pass} PASS, ${apiFail} API-side failures, ${pluginFail} plugin bugs, ${validateFail} validation failures (of ${results.length})`,
)

if (pluginFail > 0) {
  console.log(`\n!!! PLUGIN BUGS (need fixing) !!!`)
  for (const r of results.filter((r) => r.status === "FAIL_plugin_bug")) {
    console.log(`  - ${r.name}: ${r.detail}`)
  }
  process.exit(1)
}
if (validateFail > 0) {
  console.log(`\n!!! VALIDATION FAILURES (tool ran but returned unexpected output) !!!`)
  for (const r of results.filter((r) => r.status === "FAIL_VALIDATE")) {
    console.log(`  - ${r.name}: ${r.detail}`)
  }
}
process.exit(0)
