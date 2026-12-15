// Runtime parity E2E with no real model/provider dependency (`opencode` protocol).
// Companion `claude-code` parity runs in parallel in `e2e/runtime-scenario-matrix-claude.spec.ts`.
// RFC-635 Track A4: wave-parallel prefetch in beforeAll (wave 1: 6 non-timing scenarios at
// concurrency 4; wave 2: timeout + cancel isolated from heavy load) preserves every test title.
import { test } from '@playwright/test'
import { createRuntimeScenarioMatrixHarness } from './helpers/runtimeScenarioMatrix'
import { runWithConcurrency } from './helpers/workflowMatrix'

test.setTimeout(180_000)

const suite = createRuntimeScenarioMatrixHarness('opencode')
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
  if (!entry) throw new Error(`missing prefetched runtime-scenario result: ${key}`)
  if (!entry.ok) throw entry.error
}

const SCENARIO_CONCURRENCY = process.platform === 'darwin' ? 3 : 5

test.beforeAll(async () => {
  test.setTimeout(300_000)
  await suite.setup()
  await runWithConcurrency(SCENARIO_CONCURRENCY, [
    () => settle('timeout', () => suite.runTimeout()),
    () => settle('cancel', () => suite.runCancel()),
    () => settle('success', () => suite.runSuccess()),
    () => settle('memory', () => suite.runMemoryInjection()),
    () => settle('retry', () => suite.runRetry()),
    () => settle('envelope', () => suite.runEnvelope()),
    () => settle('clarify', () => suite.runClarify()),
    () => settle('sessionMissing', () => suite.runSessionMissing()),
  ])
})
test.afterAll(() => suite.teardown())

test.describe('deterministic runtime parity: opencode', () => {
  test('success: runtime parser, accounting, session, output and worktree mutation', () =>
    assertSettled('success'))

  test('approved memory reaches the actual native runtime prompt; candidates stay behind approval', () =>
    assertSettled('memory'))

  test('process crash retries in a fresh runtime process and recovers', () =>
    assertSettled('retry'))

  test('missing envelope gets protocol feedback, retries and recovers', () =>
    assertSettled('envelope'))

  test('inline clarify pauses, accepts a human answer and resumes the native session', () =>
    assertSettled('clarify'))

  test('missing inline session warns and falls back to a fresh native session', () =>
    assertSettled('sessionMissing'))

  test('timeout applies to every retry and never projects a late output', () =>
    assertSettled('timeout'))

  test('cancel terminates the in-flight runtime and never projects output', () =>
    assertSettled('cancel'))
})
