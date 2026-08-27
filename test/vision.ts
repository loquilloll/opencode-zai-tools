/**
 * Vision tool tests — verifies multimodal message construction and the
 * prompt-folding behaviour of the 8 vision tools. Mocks fetch; does NOT
 * hit Z.AI. Tests image.ts (base64 encoding) along the way.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** Create a temp dir INSIDE the current worktree (so the boundary check
 *  passes), write a tiny PNG with valid magic bytes, return its path. */
function withTempPng(): { file: string; cleanup: () => void } {
  // Place under process.cwd() so the worktree-boundary check in image.ts passes.
  const dir = mkdtempSync(join(process.cwd(), "tmp-vision-"))
  const file = join(dir, "img.png")
  // PNG signature (8 bytes) — passes magic-byte validation in image.ts.
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

import { _resetConfigCacheForTests } from "../src/config.js"
import { ValidationError } from "../src/errors.js"
import { resolveImageSource } from "../src/image.js"
import { visionTools } from "../src/vision.js"
import { assert, jsonResponse, makeToolContext, mockFetch, runTests, withEnv } from "./harness.js"

const TEST_ENV = {
  Z_AI_API_KEY: "test-key",
  Z_AI_TIMEOUT: "30000",
  ZAI_MCP_RETRY_COUNT: "0",
}

interface ContentBlock {
  type: string
  text?: string
  image_url?: { url: string }
  video_url?: { url: string }
}

/** Extract the user-content blocks from the body of the first POST. */
function blocksFromCall(mock: ReturnType<typeof mockFetch>): ContentBlock[] {
  const body = mock.calls[0]?.init?.body
  assert.equal(typeof body, "string", "expected string body")
  const parsed = JSON.parse(body as string) as {
    messages: Array<{ role: string; content: ContentBlock[] }>
  }
  return parsed.messages[0].content
}

/** Parse the full POST body sent to /chat/completions (asserts on shape). */
function parsedBody(mock: ReturnType<typeof mockFetch>): Record<string, unknown> {
  const body = mock.calls[0]?.init?.body
  assert.equal(typeof body, "string", "expected string body")
  return JSON.parse(body as string) as Record<string, unknown>
}

/** Build a ToolContext stub with an active (non-aborted) AbortSignal. */
const makeContext = () => makeToolContext()

let tmpDir: string

await runTests("vision", {
  "URL image is passed through verbatim to image_url.url": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([
        jsonResponse({
          choices: [{ message: { content: "described" } }],
        }),
      ])
      try {
        await visionTools.zai_vision_analyze_image.execute(
          { image_source: "https://example.com/a.png", prompt: "what is this" },
          makeContext(),
        )
        const blocks = blocksFromCall(mock)
        const imageBlock = blocks.find((b) => b.type === "image_url")
        assert.equal(imageBlock?.image_url?.url, "https://example.com/a.png")
        const textBlock = blocks.find((b) => b.type === "text")
        assert.equal(textBlock?.text, "what is this")
      } finally {
        mock.restore()
      }
    })
  },

  "Local image file is encoded as a data URL": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const { file, cleanup } = withTempPng()
      try {
        const mock = mockFetch([
          jsonResponse({ choices: [{ message: { content: "x" } }] }),
        ])
        try {
          await visionTools.zai_vision_analyze_image.execute(
            { image_source: file },
            makeContext(),
          )
          const blocks = blocksFromCall(mock)
          const url = blocks.find((b) => b.type === "image_url")?.image_url?.url ?? ""
          assert.ok(url.startsWith("data:image/png;base64,"), `got: ${url.slice(0, 40)}…`)
        } finally {
          mock.restore()
        }
      } finally {
        cleanup()
      }
    })
  },

  "Default prompt applied when none provided": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_analyze_image.execute(
          { image_source: "https://e.com/x.png" },
          makeContext(),
        )
        const blocks = blocksFromCall(mock)
        const text = blocks.find((b) => b.type === "text")?.text
        assert.equal(text, "Describe this image in detail.")
      } finally {
        mock.restore()
      }
    })
  },

  "ui_to_code folds output_type into prompt as a bracketed prefix": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_ui_to_code.execute(
          {
            image_source: "https://e.com/ui.png",
            output_type: "code",
            prompt: "Use tailwind.",
          },
          makeContext(),
        )
        const text = blocksFromCall(mock).find((b) => b.type === "text")?.text ?? ""
        assert.match(text, /^\[Output type: code\]/)
        assert.ok(text.includes("Use tailwind."))
      } finally {
        mock.restore()
      }
    })
  },

  "extract_text folds language into prompt": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_extract_text.execute(
          { image_source: "https://e.com/c.png", programming_language: "python" },
          makeContext(),
        )
        const text = blocksFromCall(mock).find((b) => b.type === "text")?.text ?? ""
        assert.match(text, /\[Language: python\]/)
      } finally {
        mock.restore()
      }
    })
  },

  "diagnose_error folds context into prompt": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_diagnose_error.execute(
          { image_source: "https://e.com/e.png", context: "during npm install" },
          makeContext(),
        )
        const text = blocksFromCall(mock).find((b) => b.type === "text")?.text ?? ""
        assert.match(text, /\[Context: during npm install\]/)
      } finally {
        mock.restore()
      }
    })
  },

  "diff sends TWO image_url blocks": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_diff_images.execute(
          {
            expected_image_source: "https://e.com/exp.png",
            actual_image_source: "https://e.com/act.png",
          },
          makeContext(),
        )
        const blocks = blocksFromCall(mock)
        const imageBlocks = blocks.filter((b) => b.type === "image_url")
        assert.equal(imageBlocks.length, 2)
        assert.equal(imageBlocks[0]?.image_url?.url, "https://e.com/exp.png")
        assert.equal(imageBlocks[1]?.image_url?.url, "https://e.com/act.png")
      } finally {
        mock.restore()
      }
    })
  },

  "video tool sends a video_url block (URL passthrough)": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_analyze_video.execute(
          { video_source: "https://e.com/clip.mp4" },
          makeContext(),
        )
        const blocks = blocksFromCall(mock)
        const video = blocks.find((b) => b.type === "video_url")
        assert.equal(video?.video_url?.url, "https://e.com/clip.mp4")
      } finally {
        mock.restore()
      }
    })
  },

  "empty content from model throws": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: {} }] })])
      try {
        await assert.rejects(
          () =>
            visionTools.zai_vision_analyze_image.execute(
              { image_source: "https://e.com/a.png" },
              makeContext(),
            ),
          (err: unknown) => err instanceof Error && /no content/.test(err.message),
        )
      } finally {
        mock.restore()
      }
    })
  },

  "POST body has model=glm-4.6v, thinking enabled, and config-derived params": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
      try {
        await visionTools.zai_vision_analyze_image.execute(
          { image_source: "https://e.com/a.png" },
          makeContext(),
        )
        const body = parsedBody(mock)
        assert.equal(body.model, "glm-4.6v")
        assert.deepEqual(body.thinking, { type: "enabled" })
        assert.equal(body.stream, false)
        assert.equal(body.temperature, 0.8)
        assert.equal(body.top_p, 0.6)
        assert.equal(body.max_tokens, 32768)
        // Endpoint is /chat/completions
        assert.match(mock.calls[0]?.url ?? "", /\/chat\/completions$/)
      } finally {
        mock.restore()
      }
    })
  },

  "Z_AI_VISION_MODEL override is honored in the request body": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      { ...TEST_ENV, Z_AI_VISION_MODEL: "glm-custom-v" },
      async () => {
        const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
        try {
          await visionTools.zai_vision_analyze_image.execute(
            { image_source: "https://e.com/a.png" },
            makeContext(),
          )
          const body = parsedBody(mock)
          assert.equal(body.model, "glm-custom-v")
        } finally {
          mock.restore()
        }
      },
    )
  },

  "path outside the worktree is rejected when the permission ask is denied": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      // Create a valid PNG file OUTSIDE process.cwd() (the test worktree)
      // so we exercise the boundary check rather than the extension check.
      const outsideDir = mkdtempSync(join(tmpdir(), "zai-outside-"))
      const outsideFile = join(outsideDir, "img.png")
      writeFileSync(
        outsideFile,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      )
      try {
        await assert.rejects(
          () =>
            visionTools.zai_vision_analyze_image.execute(
              { image_source: outsideFile },
              makeToolContext(undefined, {
                // Simulate the permission system denying the external dir.
                ask: async () => {
                  throw new Error("request rejected")
                },
              }),
            ),
          (err: unknown) => {
            if (!(err instanceof ValidationError)) return false
            return /outside the project worktree/i.test(err.message) && /permission denied/i.test(err.message)
          },
        )
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    })
  },

  "path outside the worktree is rejected when no permission hook exists": async () => {
    // A context with a worktree but no `ask` hook (e.g. programmatic callers)
    // keeps the old hard-reject behavior. Tested directly against the
    // resolver since a real ToolContext always provides `ask`.
    const outsideDir = mkdtempSync(join(tmpdir(), "zai-outside-"))
    const outsideFile = join(outsideDir, "img.png")
    writeFileSync(
      outsideFile,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    try {
      await assert.rejects(
        () => resolveImageSource(outsideFile, { worktree: process.cwd() }),
        (err: unknown) => {
          if (!(err instanceof ValidationError)) return false
          return /outside the project worktree/i.test(err.message)
        },
      )
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  },

  "external file permitted by the permission ask is read and encoded": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), "zai-outside-"))
      const outsideFile = join(outsideDir, "img.png")
      writeFileSync(
        outsideFile,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      )
      const asks: Array<Record<string, unknown>> = []
      try {
        const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
        try {
          await visionTools.zai_vision_analyze_image.execute(
            { image_source: outsideFile },
            makeToolContext(undefined, {
              // Simulate opencode's permission system allowing the external
              // dir (e.g. a "Temp/**": "allow" rule in opencode config).
              ask: async (input) => {
                asks.push(input as Record<string, unknown>)
              },
            }),
          )
          const url = blocksFromCall(mock).find((b) => b.type === "image_url")?.image_url?.url ?? ""
          assert.ok(url.startsWith("data:image/png;base64,"), `got: ${url.slice(0, 40)}…`)
        } finally {
          mock.restore()
        }
        // The ask must target the external_directory permission with a
        // "<realParentDir>/*" pattern (forward slashes), like opencode's read tool.
        assert.equal(asks.length, 1)
        const ask = asks[0]
        assert.equal(ask.permission, "external_directory")
        assert.deepEqual(ask.always, ask.patterns)
        const pattern = (ask.patterns as string[])[0]
        assert.ok(!pattern.includes("\\"), `pattern must use forward slashes, got: ${pattern}`)
        // Compare against the same realpath-based derivation the impl uses
        // (native realpath on Windows expands 8.3 names / fixes casing).
        const realFile = realpathSync.native(outsideFile)
        const expectedGlob = dirname(realFile).split("\\").join("/") + "/*"
        assert.equal(pattern.toLowerCase(), expectedGlob.toLowerCase())
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    })
  },

  "external file rejected by permission ask is NOT sent to the API": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), "zai-outside-"))
      const outsideFile = join(outsideDir, "img.png")
      writeFileSync(
        outsideFile,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      )
      let fetchCalled = false
      const original = globalThis.fetch
      globalThis.fetch = (async () => {
        fetchCalled = true
        throw new Error("should not reach the API")
      }) as typeof fetch
      try {
        await assert.rejects(
          () =>
            visionTools.zai_vision_analyze_image.execute(
              { image_source: outsideFile },
              makeToolContext(undefined, {
                ask: async () => {
                  throw new Error("denied")
                },
              }),
            ),
          (err: unknown) => err instanceof ValidationError,
        )
        assert.equal(fetchCalled, false, "no HTTP call may happen when permission is denied")
      } finally {
        globalThis.fetch = original
        rmSync(outsideDir, { recursive: true, force: true })
      }
    })
  },

  "file inside the worktree does not trigger a permission ask": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      const { file, cleanup } = withTempPng()
      try {
        const mock = mockFetch([jsonResponse({ choices: [{ message: { content: "x" } }] })])
        try {
          await visionTools.zai_vision_analyze_image.execute(
            { image_source: file },
            makeToolContext(undefined, {
              ask: async () => {
                throw new Error("ask must not be called for in-worktree files")
              },
            }),
          )
          assert.ok(true)
        } finally {
          mock.restore()
        }
      } finally {
        cleanup()
      }
    })
  },

  "file with wrong magic bytes is rejected": async () => {
    _resetConfigCacheForTests()
    await withEnv(TEST_ENV, async () => {
      // Write a file with text content but a .png extension, inside the worktree.
      const dir = mkdtempSync(join(process.cwd(), "tmp-vision-"))
      const file = join(dir, "fake.png")
      // "not a png" — fails the PNG magic-byte check.
      writeFileSync(file, "not a png file at all")
      try {
        await assert.rejects(
          () =>
            visionTools.zai_vision_analyze_image.execute(
              { image_source: file },
              makeContext(),
            ),
          (err: unknown) => {
            if (!(err instanceof ValidationError)) return false
            return /magic byte/i.test(err.message)
          },
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  },
})
