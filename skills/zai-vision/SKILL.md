---
name: zai-vision
description: |
  8 native opencode vision tools backed by Z.AI's GLM-4.6V multimodal model:
  - Image analysis, OCR / text extraction, UI-screenshot-to-code
  - Error diagnosis from screenshots, technical diagram interpretation, chart/graph analysis
  - Two-screenshot visual diff, video content analysis
  Accepts image URLs (http/https) or local file paths (jpg/jpeg/png ≤5MB; mp4/mov/m4v ≤8MB). Part of the opencode-zai-tools plugin; requires Z_AI_API_KEY. Use for visual content analysis, OCR, screenshot diagnosis, or design-to-code.
---

# ZAI Vision

8 native opencode tools that call Z.AI's `POST /chat/completions` endpoint with
the OpenAI-compatible multimodal message format and `model: "glm-4.6v"`. Part of
the `opencode-zai-tools` plugin (auto-discovered from `.opencode/plugins/zai.ts`).
The plugin's 5 non-vision tools (search, reader, repo) are documented in the
separate `zai-tools` skill.

## Setup

Requires `Z_AI_API_KEY` (read lazily on first tool call — a missing key errors
only when a `zai_vision_*` tool runs, not at opencode startup). Get a key at
<https://z.ai/manage-apikey/apikey-list>.

```powershell
$env:Z_AI_API_KEY = "<your-key>"     # PowerShell
```
```bash
export Z_AI_API_KEY="<your-key>"     # bash
```

## Tools (8)

| Tool | What it does |
|---|---|
| `zai_vision_analyze_image` | General image analysis via GLM-4.6V |
| `zai_vision_ui_to_code` | Convert a UI screenshot to code |
| `zai_vision_extract_text` | OCR for code, terminals, documents |
| `zai_vision_diagnose_error` | Diagnose an error from a screenshot |
| `zai_vision_explain_diagram` | Interpret a technical diagram |
| `zai_vision_analyze_chart` | Analyze a data visualization |
| `zai_vision_diff_images` | Compare two UI screenshots |
| `zai_vision_analyze_video` | Analyze video content |

## Quick Start

Images ≤5MB (jpg/jpeg/png), video ≤8MB (mp4/mov/m4v). Accept http(s) URLs **or**
local file paths (relative paths resolve against the worktree root; local files
must stay inside the worktree — or in a directory allowed by opencode's
`permission.external_directory` config, which is consulted automatically — see
references/advanced.md):

```
zai_vision_analyze_image     image_source="./screenshot.png" prompt="What errors do you see?"
zai_vision_ui_to_code        image_source="./design.png" output_type="code"
zai_vision_extract_text      image_source="./code.png" programming_language="python"
zai_vision_diagnose_error    image_source="./error.png" context="during npm install"
zai_vision_explain_diagram   image_source="./arch.png" diagram_type="architecture"
zai_vision_analyze_chart     image_source="./dashboard.png" analysis_focus="trends"
zai_vision_diff_images       expected_image_source="./expected.png" actual_image_source="./actual.png"
zai_vision_analyze_video     video_source="./demo.mp4" prompt="Summarize the key steps"
```

URLs (`http://` / `https://`) skip all local-file checks — pass a URL directly
for any `image_source` / `video_source`.

## Hint fields

All tools fold optional hint fields into the GLM-4.6V prompt; every tool also
takes an optional `prompt` for ad-hoc instructions (an explicit `prompt`
overrides the default). `output_type` ∈ `code | prompt | spec | description`.

| Tool | Hint fields |
|------|-------------|
| `zai_vision_analyze_image` | `prompt` |
| `zai_vision_ui_to_code` | `output_type`, `prompt` |
| `zai_vision_extract_text` | `programming_language`, `prompt` |
| `zai_vision_diagnose_error` | `context`, `prompt` |
| `zai_vision_explain_diagram` | `diagram_type`, `prompt` |
| `zai_vision_analyze_chart` | `analysis_focus`, `prompt` |
| `zai_vision_diff_images` | `prompt` (takes `expected_image_source` + `actual_image_source`) |
| `zai_vision_analyze_video` | `prompt` (takes `video_source`) |

## Output

Each tool returns `{ title, output }` — a header line (`# Vision — analyze
image`, `# Vision — diff images`, …) followed by the GLM-4.6V response. Output
over 64KB is truncated with a `…[truncated N chars]` marker.

## Vision-specific errors

- Missing `Z_AI_API_KEY` or 401/403 → `AuthError`.
- Local file: not found, wrong extension, oversize, outside worktree, or
  magic-byte mismatch → `ValidationError` with a hint.
- External (out-of-worktree) path not covered by an
  `external_directory` "allow" rule → permission ask; if denied/rejected →
  `ValidationError` explaining how to allow the directory in opencode config.
- Empty model response → `ApiError`.
- Z.AI Coding Plan out of balance surfaces as a misleading "contentFilter
  1301" 400 — the error message appends a fix (switch to the palette endpoint
  via `Z_AI_BASE_URL=https://api.z.ai/api/palette/v1`).
- 429/5xx/network → retried with exponential backoff + jitter.

## Vision env vars

| Variable | Default | Purpose |
|---|---|---|
| `Z_AI_VISION_MODEL` | `glm-4.6v` | Vision model id |
| `Z_AI_TEMPERATURE` | `0.8` | Vision temperature |
| `Z_AI_TOP_P` | `0.6` | Vision top_p |
| `Z_AI_MAX_TOKENS` | `32768` | Vision max_tokens |

Local-file security model (worktree confinement, magic-byte validation), the
1301 quirk, call internals, and default prompts: see `references/advanced.md`.
Shared plugin config (base URL, retries, tool selection) is documented in the
`zai-tools` skill's `references/advanced.md`.
