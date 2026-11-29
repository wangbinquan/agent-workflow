// RFC-294 pre-refactor compatibility oracle (`claude-code` protocol).
// Split from `e2e/rfc294-webhook-runtime-failures.spec.ts` (RFC-632 Track A3) so both
// protocols execute in parallel across Playwright workers/shards with zero assertion reduction.
import { test } from '@playwright/test'
import { createWebhookRuntimeFailureHarness } from './helpers/rfc294WebhookRuntimeFailures'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const suite = createWebhookRuntimeFailureHarness('claude-code')

test.beforeAll(() => suite.setup())
test.afterAll(() => suite.teardown())

test.describe('webhook runtime failure lineage: claude-code', () => {
  test('concurrent duplicate delivery launches one crashing task; manual retry proves driver/process release', () =>
    suite.runCrashDedupAndRetry())

  test('runtime timeout kills every attempt, records node-timeout and suppresses late output', () =>
    suite.runTimeout())

  test('structured runtime terminal error is permanent and does not burn the retry budget', () =>
    suite.runTerminalResultError())

  test('stderr-only clean runtime exit retries fresh and never creates a ghost value', () =>
    suite.runEmptyOutput())

  test('well-formed output carrying the wrong nonce is rejected and never becomes a durable port', () =>
    suite.runWrongNonce())
})
