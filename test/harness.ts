/**
 * Tiny test harness — no external deps. Each test file imports `runTests`
 * and `assert` and runs as a standalone tsx script (per package.json:test).
 */

import assert from "node:assert/strict"

export { assert }

export type TestFn = () => Promise<void> | void

export interface FetchCall {
  url: string
  init: RequestInit
}

/**
 * Install a fetch mock that records calls and returns canned responses.
 * Returns a controller to queue responses and restore the original fetch.
 */
export function mockFetch(responses: Array<Response | (() => Response)>): {
  calls: FetchCall[]
  restore: () => void
  push: (response: Response | (() => Response)) => void
} {
  const original = globalThis.fetch
  const calls: FetchCall[] = []
  const queue = [...responses]
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init: init ?? ({} as RequestInit) })
    const next = queue.shift()
    if (next === undefined) {
      throw new Error(`mockFetch: no queued response left for ${url}`)
    }
    return typeof next === "function" ? next() : next
  }
  globalThis.fetch = handler as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    },
    push: (response) => queue.push(response),
  }
}

/** Build a `Response` from a JSON-serializable body. */
export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  })
}

/** Build a `Response` with a raw string body. */
export function textResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? {},
  })
}

export interface TestResult {
  name: string
  passed: boolean
  error?: string
}

export async function runTests(name: string, tests: Record<string, TestFn>): Promise<void> {
  const results: TestResult[] = []
  for (const [testName, fn] of Object.entries(tests)) {
    try {
      await fn()
      results.push({ name: testName, passed: true })
      console.log(`  ✓ ${testName}`)
    } catch (error) {
      const msg = error instanceof Error ? error.stack ?? error.message : String(error)
      results.push({ name: testName, passed: false, error: msg })
      console.log(`  ✗ ${testName}`)
      console.log(msg)
    }
  }
  const passed = results.filter((r) => r.passed).length
  const total = results.length
  console.log(`\n${name}: ${passed}/${total} passed`)
  if (passed < total) {
    process.exitCode = 1
  }
}

/** Set env vars for one test, restoring the originals afterward. */
export async function withEnv<T>(
  env: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/**
 * Build a stub ToolContext for invoking tool `.execute()` directly in tests.
 * Provides a non-aborted AbortSignal and no-op metadata/ask hooks.
 *
 * `overrides.ask` replaces the default permission hook (which silently
 * allows everything); `overrides.worktree` replaces process.cwd() as both
 * directory and worktree.
 */
export function makeToolContext(
  timeoutMs?: number,
  overrides?: {
    ask?: (input: unknown) => Promise<void>
    worktree?: string
  },
): {
  sessionID: string
  messageID: string
  agent: string
  directory: string
  worktree: string
  abort: AbortSignal
  metadata: (input: { title?: string; metadata?: Record<string, unknown> }) => void
  ask: (input: unknown) => Promise<void>
} {
  const ctrl = new AbortController()
  if (timeoutMs) {
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    t.unref?.()
  }
  const worktree = overrides?.worktree ?? process.cwd()
  return {
    sessionID: "test-session",
    messageID: "test-message",
    agent: "test",
    directory: worktree,
    worktree,
    abort: ctrl.signal,
    metadata: () => {},
    ask: overrides?.ask ?? (async () => {}),
  }
}
