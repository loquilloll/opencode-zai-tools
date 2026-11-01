// Test runner: invokes every test/*.ts file via tsx, captures the exit code,
// and aggregates results. Unlike `&&` chaining, a failure in one file does
// NOT prevent the remaining files from running — you see the full picture
// in CI output. The script exits non-zero if any file failed.

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, "..")

// Resolve the tsx CLI once. Spawning `process.execPath` (node) with the tsx
// entrypoint avoids the `shell: true` + array-args combo that triggers
// Node's DEP0190 deprecation on Windows.
const tsxEntry = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs")

const FILES = [
  "test/config.ts",
  "test/plugin-config.ts",
  "test/http.ts",
  "test/vision.ts",
  "test/search.ts",
  "test/reader.ts",
  "test/github.ts",
  "test/repo.ts",
  "test/mcp.ts",
  "test/shim.ts",
  "test/v2-setup.ts",
]

const results = []
for (const file of FILES) {
  const abs = join(repoRoot, file)
  if (!existsSync(abs)) {
    console.log(`SKIP ${file} (not found)`)
    results.push({ file, ok: true, skipped: true })
    continue
  }
  console.log(`\n=== ${file} ===`)
  const res = spawnSync(process.execPath, [tsxEntry, file], {
    cwd: repoRoot,
    stdio: "inherit",
  })
  const ok = res.status === 0
  results.push({ file, ok })
  if (!ok) console.log(`FAIL ${file} (exit ${res.status})`)
}

const failed = results.filter((r) => !r.ok && !r.skipped)
console.log("\n=== summary ===")
for (const r of results) {
  console.log(`  ${r.ok ? (r.skipped ? "SKIP" : "PASS") : "FAIL"}  ${r.file}`)
}
if (failed.length > 0) {
  console.log(`\n${failed.length} file(s) failed`)
  process.exit(1)
}
console.log("\nAll test files passed.")
