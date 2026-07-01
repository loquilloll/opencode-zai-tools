/**
 * End-to-end smoke test — hits the real Z.AI API. Gated by Z_AI_API_KEY.
 *
 * Run with: `npm run test:smoke` (after exporting Z_AI_API_KEY).
 * Exercises one tool per transport: search (REST), reader (REST),
 * vision (REST multimodal), repo tree (MCP-over-HTTP).
 *
 * NOTE: The vision sub-test uses a public test image URL. If it 404s,
 * replace IMAGE_URL with a stable alternative.
 */

import { loadConfig } from "../src/config.js"
import { readerTool } from "../src/reader.js"
import { repoTools } from "../src/repo.js"
import { searchTool } from "../src/search.js"
import { visionTools } from "../src/vision.js"
import { makeToolContext, runTests } from "./harness.js"

const IMAGE_URL =
  "https://raw.githubusercontent.com/openai/clip/main/CLIP.png"

// Smoke timeout: 60s per call.
const makeContext = () => makeToolContext(60_000)

function summarize(result: unknown): string {
  if (typeof result === "string") {
    return result.slice(0, 120).replace(/\s+/g, " ")
  }
  if (result && typeof result === "object") {
    const obj = result as { output?: string }
    return (obj.output ?? "(no output)").slice(0, 120).replace(/\s+/g, " ")
  }
  return String(result)
}

await runTests("smoke (live API)", {
  search: async () => {
    const result = await searchTool.execute(
      { query: "opencode plugin docs", count: 2 },
      makeContext(),
    )
    const out = summarize(result)
    if (!out || out === "(no output)") throw new Error("empty search result")
    console.log(`    → ${out}`)
  },

  reader: async () => {
    const result = await readerTool.execute(
      { url: "https://opencode.ai/docs/plugins/" },
      makeContext(),
    )
    const out = summarize(result)
    if (!out.includes("opencode")) throw new Error("reader did not return expected content")
    console.log(`    → ${out}`)
  },

  "repo tree (MCP-over-HTTP)": async () => {
    const result = await repoTools.zai_repo_tree.execute(
      { repo: "sst/opencode", depth: 1 },
      makeContext(),
    )
    const out = summarize(result)
    if (!out) throw new Error("empty tree")
    console.log(`    → ${out}`)
  },

  "vision (REST multimodal)": async () => {
    const cfg = loadConfig()
    console.log(`    (using model: ${cfg.visionModel}, mode: ${cfg.mode})`)
    const result = await visionTools.zai_vision_analyze_image.execute(
      { image_source: IMAGE_URL, prompt: "What does this image show in one sentence?" },
      makeContext(),
    )
    const out = summarize(result)
    if (!out) throw new Error("empty vision result")
    console.log(`    → ${out}`)
  },
})
