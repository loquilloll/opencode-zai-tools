// Standalone sanity check: load the plugin shim the way opencode would and
// confirm it returns a Hooks object with 13 tools registered. Run with tsx.

import plugin from "../src/plugin.ts"

const hooks = await plugin({
  client: undefined as never,
  project: {} as never,
  directory: ".",
  worktree: ".",
  experimental_workspace: {} as never,
  serverUrl: new URL("http://localhost"),
  $: undefined as never,
}, {})

const tools = Object.keys(hooks.tool ?? {}).sort()
console.log(`OK: plugin loaded, ${tools.length} tools registered:`)
for (const t of tools) console.log(`  - ${t}`)

const expected = [
  "zai_read_page",
  "zai_repo_read_file",
  "zai_repo_search",
  "zai_repo_tree",
  "zai_search_web",
  "zai_vision_analyze_chart",
  "zai_vision_analyze_image",
  "zai_vision_analyze_video",
  "zai_vision_diagnose_error",
  "zai_vision_diff_images",
  "zai_vision_explain_diagram",
  "zai_vision_extract_text",
  "zai_vision_ui_to_code",
]
const missing = expected.filter((t) => !tools.includes(t))
const extra = tools.filter((t) => !expected.includes(t))
if (missing.length) {
  console.error(`MISSING: ${missing.join(", ")}`)
  process.exit(1)
}
if (extra.length) {
  console.error(`UNEXPECTED: ${extra.join(", ")}`)
  process.exit(1)
}
console.log("All 13 expected tools present, no extras.")
