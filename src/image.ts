/**
 * Image / video source resolution for the vision tools.
 *
 * The Z.AI `/chat/completions` endpoint accepts either:
 *   - a public http(s):// URL — passed through verbatim
 *   - a `data:<mime>;base64,<...>` data URL — for local files
 *
 * Local files are validated for:
 *   - **path boundary** — must be inside the opencode worktree, to prevent
 *     an LLM-controlled path from exfiltrating arbitrary user files
 *     (e.g. `~/.aws/credentials` renamed to `.png`). Files outside the
 *     worktree are gated through opencode's permission system via
 *     `context.ask({ permission: "external_directory", ... })` — the same
 *     mechanism the built-in `read` tool uses — so paths covered by an
 *     `"allow"` rule in the `permission.external_directory` section of the
 *     opencode config are read silently, `"ask"` rules prompt the user,
 *     and everything else is rejected.
 *   - **symlink escape** — the realpath must also be inside the allowed
 *     roots (worktree, or an ask-approved external directory).
 *   - **size** — images ≤5MB, videos ≤8MB.
 *   - **extension** — limited allowlist.
 *   - **magic bytes** — file contents must match the declared type, so a
 *     renamed sensitive file is rejected even if extension is allowed.
 */

import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, extname, join, resolve, sep } from "node:path"
import { ValidationError } from "./errors.js"

const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png"] as const
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".m4v"] as const
const MAX_IMAGE_BYTES = 5 * 1024 * 1024 // 5 MB
const MAX_VIDEO_BYTES = 8 * 1024 * 1024 // 8 MB

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
}

// Leading magic bytes for each accepted type. We only need enough bytes to
// distinguish one signature from another; a mismatch rejects the file.
const MAGIC_BYTES: Record<string, number[]> = {
  ".jpg": [0xff, 0xd8, 0xff],
  ".jpeg": [0xff, 0xd8, 0xff],
  ".png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  // ISO BMFF container (mp4/mov/m4v): bytes 4-7 are the ASCII "ftyp".
  ".mp4": [0x66, 0x74, 0x79, 0x70],
  ".mov": [0x66, 0x74, 0x79, 0x70],
  ".m4v": [0x66, 0x74, 0x79, 0x70],
}
const VIDEO_MAGIC_OFFSET = 4 // ftyp appears at offset 4 for ISO BMFF

export function isUrl(source: string): boolean {
  return source.startsWith("http://") || source.startsWith("https://")
}

// ---------------------------------------------------------------------------
// Permission context — the subset of opencode's ToolContext we need.
// ---------------------------------------------------------------------------

/** Mirrors opencode's `AskInput` (not exported by @opencode-ai/plugin). */
export interface AskInput {
  permission: string
  patterns: string[]
  always: string[]
  metadata: Record<string, unknown>
}

export type AskFn = (input: AskInput) => Promise<void>

/**
 * What the resolvers need from the tool context:
 *   - `worktree` — files inside it need no permission check
 *   - `ask` — opencode's permission hook; evaluates the session ruleset,
 *     which includes `permission.external_directory` config rules
 */
export interface SourceContext {
  worktree?: string
  ask?: AskFn
}

/**
 * Resolve an image source to a value usable inside an `image_url` block:
 * a URL (passed through) or a base64 data URL (for local files).
 *
 * @param source URL or local file path
 * @param context Opencode tool context (or legacy worktree string). When
 *   `worktree` is provided, local file paths must resolve inside it or be
 *   granted external-directory access via `ask`.
 */
export async function resolveImageSource(
  source: string,
  context?: SourceContext | string,
): Promise<string> {
  if (isUrl(source)) return source
  const { ext, mime, buffer } = await loadAndValidate(
    source,
    MAX_IMAGE_BYTES,
    IMAGE_EXTENSIONS,
    "image",
    context,
  )
  validateMagicBytes(buffer, ext, source)
  return `data:${mime};base64,${buffer.toString("base64")}`
}

/**
 * Resolve a video source to a value usable inside a `video_url` block.
 */
export async function resolveVideoSource(
  source: string,
  context?: SourceContext | string,
): Promise<string> {
  if (isUrl(source)) return source
  const { ext, mime, buffer } = await loadAndValidate(
    source,
    MAX_VIDEO_BYTES,
    VIDEO_EXTENSIONS,
    "video",
    context,
  )
  validateMagicBytes(buffer, ext, source)
  return `data:${mime};base64,${buffer.toString("base64")}`
}

/** Accept the new context-object form and the legacy worktree-string form. */
function toSourceContext(context?: SourceContext | string): SourceContext {
  if (typeof context === "string") return { worktree: context }
  return context ?? {}
}

interface LoadedFile {
  ext: string
  mime: string
  buffer: Buffer
}

/**
 * Run all path/size/boundary checks and read the file exactly once into a
 * Buffer. The Buffer is returned so callers can run magic-byte validation
 * and base64 encoding without re-reading.
 */
async function loadAndValidate(
  source: string,
  maxBytes: number,
  allowedExts: readonly string[],
  kind: "image" | "video",
  context?: SourceContext | string,
): Promise<LoadedFile> {
  const { worktree, ask } = toSourceContext(context)
  const resolved = resolve(source)

  // 1. Existence + type check.
  let stats
  try {
    stats = statSync(resolved)
  } catch {
    throw new ValidationError(`File not found: ${source}`)
  }
  if (!stats.isFile()) {
    throw new ValidationError(`Not a regular file: ${source}`)
  }

  // 2. Extension allowlist (cheap reject before expensive realpath).
  const ext = extname(resolved).toLowerCase()
  if (!allowedExts.includes(ext as never)) {
    throw new ValidationError(
      `Unsupported ${kind} format: ${ext || "(none)"}. Supported: ${allowedExts.join(", ")}`,
    )
  }

  // 3. Size check.
  if (stats.size > maxBytes) {
    throw new ValidationError(
      `${kind} exceeds ${(maxBytes / 1024 / 1024).toFixed(0)}MB limit (${(stats.size / 1024 / 1024).toFixed(2)}MB)`,
    )
  }

  // 4. Worktree boundary check — block path-traversal exfiltration.
  //    realpathSync also rejects symlink escapes (a symlink pointing outside
  //    the worktree resolves to a path that fails the prefix check).
  //    Files outside the worktree are gated through opencode's
  //    external_directory permission (same as the built-in read tool), so
  //    user-configured allow rules (e.g. a temp dir) are honored.
  if (worktree) {
    const realResolved = realpathSafe(resolved, source)
    const realWorktree = realpathSafe(worktree, worktree)
    if (realResolved !== realWorktree && !realResolved.startsWith(realWorktree + sep)) {
      await assertExternalDirectory({ resolved, realResolved, ask })
    }
  }

  // 5. Read once — used by both magic-byte validation and base64 encoding.
  const mime = MIME_BY_EXT[ext] ?? "application/octet-stream"
  let buffer: Buffer
  try {
    buffer = readFileSync(resolved)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new ValidationError(`Failed to read file: ${msg}`)
  }
  return { ext, mime, buffer }
}

/**
 * Gate an out-of-worktree file through opencode's permission system,
 * mirroring `assertExternalDirectory` in opencode's own tool/external-directory.ts:
 * ask with `permission: "external_directory"` and a `<parentDir>/*` pattern.
 * The ask evaluates the `permission.external_directory` rules from the
 * opencode config — "allow" resolves silently, "ask" prompts the user,
 * "deny" (or a user rejection) throws.
 */
async function assertExternalDirectory(args: {
  resolved: string
  realResolved: string
  ask: AskFn | undefined
}): Promise<void> {
  const { resolved, realResolved, ask } = args
  const hint = `Allow it by adding the directory to "permission.external_directory" ("allow") in your opencode config.`
  if (!ask) {
    throw new ValidationError(
      `Path "${resolved}" is outside the project worktree. The vision tools can only read files inside the project or in external directories permitted by opencode's external_directory permission. ${hint}`,
    )
  }
  const parentDir = dirname(realResolved)
  // Forward-slash glob matches opencode's pattern convention (its wildcard
  // matcher treats "*" as crossing "/" and normalizes "\\" to "/").
  const glob = join(parentDir, "*").split(sep).join("/")
  try {
    await ask({
      permission: "external_directory",
      patterns: [glob],
      always: [glob],
      metadata: { filepath: realResolved, parentDir },
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new ValidationError(
      `Permission denied: "${resolved}" is outside the project worktree and external-directory access was not granted (${msg}). ${hint}`,
    )
  }
}

function realpathSafe(p: string, original: string): string {
  // Prefer realpathSync.native — on Windows it resolves 8.3 short names and
  // on-disk casing, so generated permission patterns match config globs.
  try {
    return realpathSync.native(p)
  } catch {
    // fall through to the JS implementation
  }
  try {
    return realpathSync(p)
  } catch {
    throw new ValidationError(`Cannot resolve path: ${original}`)
  }
}

function validateMagicBytes(buffer: Buffer, ext: string, original: string): void {
  const expected = MAGIC_BYTES[ext]
  if (!expected) return // unknown ext already rejected above
  const offset = ext === ".mp4" || ext === ".mov" || ext === ".m4v" ? VIDEO_MAGIC_OFFSET : 0
  for (let i = 0; i < expected.length; i++) {
    if (buffer[offset + i] !== expected[i]) {
      throw new ValidationError(
        `File "${original}" does not appear to be a valid ${ext} file (magic byte mismatch).`,
      )
    }
  }
}
