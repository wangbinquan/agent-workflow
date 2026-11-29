// Runtime parity E2E with no real model/provider dependency (`claude-code` protocol).
// Split from `e2e/runtime-scenario-matrix.spec.ts` (RFC-632 Track A3) so both protocols
// run concurrently in separate Playwright workers and shards with zero assertion reduction.
import { test } from '@playwright/test'
import { createRuntimeScenarioMatrixHarness } from './helpers/runtimeScenarioMatrix'

test.setTimeout(180_000)

const suite = createRuntimeScenarioMatrixHarness('claude-code')

test.beforeAll(() => suite.setup())
test.afterAll(() => suite.teardown())

test.describe('deterministic runtime parity: claude-code', () => {
  test('success: runtime parser, accounting, session, output and worktree mutation', () =>
    suite.runSuccess())

  test('approved memory reaches the actual native runtime prompt; candidates stay behind approval', () =>
    suite.runMemoryInjection())

  test('process crash retries in a fresh runtime process and recovers', () => suite.runRetry())

  test('missing envelope gets protocol feedback, retries and recovers', () => suite.runEnvelope())

  test('inline clarify pauses, accepts a human answer and resumes the native session', () =>
    suite.runClarify())

  test('missing inline session warns and falls back to a fresh native session', () =>
    suite.runSessionMissing())

  test('timeout applies to every retry and never projects a late output', () => suite.runTimeout())

  test('cancel terminates the in-flight runtime and never projects output', () => suite.runCancel())
})
