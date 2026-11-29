// RFC-294 pre-refactor compatibility oracle (`opencode` protocol).
// Companion `claude-code` webhook runtime failure lineage runs in parallel in
// `e2e/rfc294-webhook-runtime-failures-claude.spec.ts` (RFC-632 Track A3).
import { test } from '@playwright/test'
import { createWebhookRuntimeFailureHarness } from './helpers/rfc294WebhookRuntimeFailures'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const suite = createWebhookRuntimeFailureHarness('opencode')

test.beforeAll(() => suite.setup())
test.afterAll(() => suite.teardown())

test.describe('webhook runtime failure lineage: opencode', () => {
  test('concurrent duplicate delivery launches one crashing task; manual retry proves driver/process release', () =>
    suite.runCrashDedupAndRetry())

  test('runtime timeout kills every attempt, records node-timeout and suppresses late output', () =>
    suite.runTimeout())

  test('stderr-only clean runtime exit retries fresh and never creates a ghost value', () =>
    suite.runEmptyOutput())

  test('well-formed output carrying the wrong nonce is rejected and never becomes a durable port', () =>
    suite.runWrongNonce())
})
