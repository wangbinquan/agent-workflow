// RFC-294 pre-refactor compatibility oracle (`claude-code` protocol).
// Split from `e2e/rfc294-webhook-runtime-failures.spec.ts` (RFC-632 Track A3) so both
// protocols execute in parallel across Playwright workers/shards with zero assertion reduction.
// RFC-635 Track A4: wave-parallel prefetch in beforeAll (wave 1: 4 non-timeout scenarios;
// wave 2: timeout isolated from load).
import { test } from '@playwright/test'
import { createWebhookRuntimeFailureHarness } from './helpers/rfc294WebhookRuntimeFailures'
import { runWithConcurrency } from './helpers/workflowMatrix'

test.setTimeout(180_000)

const suite = createWebhookRuntimeFailureHarness('claude-code')
type Settled = { ok: true } | { ok: false; error: unknown }
const results = new Map<string, Settled>()

async function settle(key: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    results.set(key, { ok: true })
  } catch (error) {
    results.set(key, { ok: false, error })
  }
}

function assertSettled(key: string): void {
  const entry = results.get(key)
  if (!entry) throw new Error(`missing prefetched webhook-runtime-failures-claude result: ${key}`)
  if (!entry.ok) throw entry.error
}

const SCENARIO_CONCURRENCY = process.platform === 'darwin' ? 3 : 5

test.beforeAll(async () => {
  test.setTimeout(300_000)
  await suite.setup()
  await runWithConcurrency(SCENARIO_CONCURRENCY, [
    () => settle('timeout', () => suite.runTimeout()),
    () => settle('crash', () => suite.runCrashDedupAndRetry()),
    () => settle('terminal', () => suite.runTerminalResultError()),
    () => settle('empty', () => suite.runEmptyOutput()),
    () => settle('wrongNonce', () => suite.runWrongNonce()),
  ])
})
test.afterAll(() => suite.teardown())

test.describe('webhook runtime failure lineage: claude-code', () => {
  test('concurrent duplicate delivery launches one crashing task; manual retry proves driver/process release', () =>
    assertSettled('crash'))

  test('runtime timeout kills every attempt, records node-timeout and suppresses late output', () =>
    assertSettled('timeout'))

  test('structured runtime terminal error is permanent and does not burn the retry budget', () =>
    assertSettled('terminal'))

  test('stderr-only clean runtime exit retries fresh and never creates a ghost value', () =>
    assertSettled('empty'))

  test('well-formed output carrying the wrong nonce is rejected and never becomes a durable port', () =>
    assertSettled('wrongNonce'))
})
