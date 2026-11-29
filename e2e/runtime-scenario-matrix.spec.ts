// Runtime parity E2E with no real model/provider dependency (`opencode` protocol).
// Companion `claude-code` parity runs in parallel in `e2e/runtime-scenario-matrix-claude.spec.ts`.
import { test } from '@playwright/test'
import { createRuntimeScenarioMatrixHarness } from './helpers/runtimeScenarioMatrix'

test.setTimeout(180_000)

const suite = createRuntimeScenarioMatrixHarness('opencode')

test.beforeAll(() => suite.setup())
test.afterAll(() => suite.teardown())

test.describe('deterministic runtime parity: opencode', () => {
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
