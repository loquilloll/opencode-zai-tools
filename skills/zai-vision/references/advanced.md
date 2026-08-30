# Vision Advanced Usage

Call internals, local-file security model, and tuning for the 8 `zai_vision_*`
tools. Source of truth: `src/vision.ts`, `src/image.ts`, `src/config.ts`,
`src/http.ts`.

## How vision calls work

All 8 tools share one helper — `callVision(blocks, signal)` in `src/vision.ts`.
It POSTs to `{baseUrl}/chat/completions` with:

```json
{
  "model": "glm-4.6v",
  "messages": [{ "role": "user", "content": [<text block>, <image|video block>] }],
  "thinking": { "type": "enabled" },
  "stream": false,
  "temperature": 0.8,
  "top_p": 0.6,
  "max_tokens": 32768
}
```

The 8 tools differ only in their **default prompt** and **which optional hint
fields** they accept. Each hint is folded into the text block as a bracketed
prefix (`[Output type: code]\n\n<default prompt>`), exactly the way the legacy
zai-cli MCP server did internally. An explicit `prompt` argument overrides the
default.

Default prompts (verbatim from `src/vision.ts`):

| Tool | Default prompt |
|------|----------------|
| `analyze_image` | "Describe this image in detail." |
| `ui_to_code` | "Convert this UI to production-ready code." |
| `extract_text` | "Extract all text from this image." |
| `diagnose_error` | "Diagnose this error and suggest fixes." |
| `explain_diagram` | "Explain this technical diagram." |
| `analyze_chart` | "Analyze this data visualization." |
| `diff_images` | "Compare these two UI screenshots and identify differences." |
| `analyze_video` | "Analyze this video content." |

`diff_images` sends **two** `image_url` blocks (expected then actual); every
other tool sends one image/video block. Vision responses may include
GLM-4.6V's `reasoning_content` alongside `content`.

## Local file security model

`src/image.ts` resolves `image_source` / `video_source` to either a URL
(passed through) or a `data:<mime>;base64,...` data URL (for local files).
Local files are validated in this order:

1. **Existence + regular file** — `statSync` must succeed and report a file.
2. **Extension allowlist** — images: `.jpg .jpeg .png`; videos: `.mp4 .mov .m4v`.
3. **Size** — images ≤5MB, videos ≤8MB.
4. **Worktree boundary / external-directory permission** — when
   `context.worktree` is set, the realpath of the file must be inside the
   realpath of the worktree. This blocks path-traversal exfiltration (e.g. an
   LLM pointing at `~/.aws/credentials` renamed to `.png`) **and** symlink
   escapes (a symlink whose target resolves outside the worktree is
   rejected). Files outside the worktree are gated through opencode's
   permission system — `context.ask({ permission: "external_directory",
   patterns: ["<parentDir>/*"] })`, exactly like the built-in `read` tool:
   an `"allow"` rule in the `permission.external_directory` section of the
   opencode config lets the file through silently, `"ask"` rules prompt the
   user, and everything else is rejected with a `ValidationError` (the file
   is never read or sent to the API in that case).
5. **Magic bytes** — the file's leading bytes must match the declared type, so
   a renamed sensitive file is rejected even if the extension is allowed.
   Images use a fixed-offset signature; ISO BMFF videos (mp4/mov/m4v) are
   checked at offset 4 for the ASCII `ftyp` box.

Relative paths resolve against the worktree root, so `./screenshot.png` works
from any cwd. URLs (`http://` / `https://`) skip all local checks.

## The 1301 "contentFilter" quirk

The default `ZAI` mode targets the Coding Plan endpoint
(`https://api.z.ai/api/coding/paas/v4`). When that plan is out of balance,
vision calls return HTTP 400 with `error.code === "1301"` and a
`contentFilter` array — misleadingly worded as "unsafe content". `src/http.ts`
detects this exact shape and appends a fix to the error message: switch to the
per-call palette endpoint via
`Z_AI_BASE_URL=https://api.z.ai/api/palette/v1`, or top up at
<https://z.ai/manage-apikey/apikey-list>.

## Vision env vars

| Variable | Default | Purpose |
|---|---|---|
| `Z_AI_VISION_MODEL` | `glm-4.6v` | Vision model id |
| `Z_AI_TEMPERATURE` | `0.8` | Vision temperature |
| `Z_AI_TOP_P` | `0.6` | Vision top_p |
| `Z_AI_MAX_TOKENS` | `32768` | Vision max_tokens |
| `Z_AI_TIMEOUT` | `300000` | Per-request timeout (ms) — shared with search/reader |
| `ZAI_MCP_RETRY_COUNT` | `2` | Retries on 429/5xx/network — shared |

`withRetry` (src/http.ts) runs exponential backoff: `delay = min(maxMs, baseMs
* 2**attempt) + rand(0..jitterMs)`. Retried: network errors, timeouts, HTTP
429, 5xx. Non-retriable: `AuthError`, `ValidationError`, any 4xx other than
429. The full env-var table and retry/backoff tuning live in the `zai-tools`
skill's `references/advanced.md`.
