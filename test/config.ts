/**
 * Config tests — env var parsing, defaults, ZAI vs ZHIPU base URL,
 * missing-key error message.
 */

import { _resetConfigCacheForTests, loadConfig } from "../src/config.js"
import { AuthError } from "../src/errors.js"
import { assert, runTests, withEnv } from "./harness.js"

await runTests("config", {
  "defaults when only API key is set": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      {
        Z_AI_API_KEY: "k1",
        Z_AI_MODE: undefined,
        PLATFORM_MODE: undefined,
        Z_AI_BASE_URL: undefined,
        Z_AI_TIMEOUT: undefined,
        Z_AI_VISION_MODEL: undefined,
      },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.apiKey, "k1")
        assert.equal(cfg.mode, "ZAI")
        assert.equal(cfg.baseUrl, "https://api.z.ai/api/coding/paas/v4")
        assert.equal(cfg.timeoutMs, 300_000)
        assert.equal(cfg.visionModel, "glm-4.6v")
        assert.equal(cfg.temperature, 0.8)
        assert.equal(cfg.topP, 0.6)
        assert.equal(cfg.maxTokens, 32_768)
        assert.equal(cfg.retryCount, 2)
      },
    )
  },

  "ZHIPU mode selects the bigmodel base URL": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      { Z_AI_API_KEY: "k2", Z_AI_MODE: "zhipu", Z_AI_BASE_URL: undefined },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.mode, "ZHIPU")
        assert.equal(cfg.baseUrl, "https://open.bigmodel.cn/api/paas/v4")
      },
    )
  },

  "Z_AI_BASE_URL overrides the mode-derived default": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      {
        Z_AI_API_KEY: "k3",
        Z_AI_BASE_URL: "https://example.test/v4",
      },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.baseUrl, "https://example.test/v4")
      },
    )
  },

  "ZAI_API_KEY works as a fallback": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      { Z_AI_API_KEY: undefined, ZAI_API_KEY: "fallback-key" },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.apiKey, "fallback-key")
      },
    )
  },

  "PLATFORM_MODE is honored as a fallback for Z_AI_MODE": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      { Z_AI_API_KEY: "k", Z_AI_MODE: undefined, PLATFORM_MODE: "zhipu" },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.mode, "ZHIPU")
      },
    )
  },

  "missing key throws AuthError with help URL": async () => {
    _resetConfigCacheForTests()
    await withEnv({ Z_AI_API_KEY: undefined, ZAI_API_KEY: undefined }, () => {
      assert.throws(
        () => loadConfig(),
        (err: unknown) => {
          if (!(err instanceof AuthError)) return false
          return err.message.includes("https://z.ai/manage-apikey/apikey-list")
        },
      )
    })
  },

  "config is cached across calls": async () => {
    _resetConfigCacheForTests()
    await withEnv({ Z_AI_API_KEY: "stable" }, () => {
      const a = loadConfig()
      const b = loadConfig()
      assert.equal(a, b, "expected same instance")
    })
  },

  "retry env vars are parsed": async () => {
    _resetConfigCacheForTests()
    await withEnv(
      {
        Z_AI_API_KEY: "k",
        ZAI_MCP_RETRY_COUNT: "5",
        ZAI_MCP_RETRY_BASE_MS: "100",
        ZAI_MCP_RETRY_MAX_MS: "10000",
        ZAI_MCP_RETRY_JITTER_MS: "50",
      },
      () => {
        const cfg = loadConfig()
        assert.equal(cfg.retryCount, 5)
        assert.equal(cfg.retryBaseMs, 100)
        assert.equal(cfg.retryMaxMs, 10_000)
        assert.equal(cfg.retryJitterMs, 50)
      },
    )
  },
})
