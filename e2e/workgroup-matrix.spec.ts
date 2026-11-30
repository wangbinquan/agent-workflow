// End-to-end workgroup capability matrix (opencode).
//
// RFC-634: split with `e2e/workgroup-matrix-claude.spec.ts` so opencode and
// claude-code protocol legs run concurrently across Playwright workers.
// RFC-635 Track A4: all 3 independent workgroups run concurrently in beforeAll.

import { test } from '@playwright/test'
import { createWorkgroupMatrixHarness } from './helpers/workgroupMatrix'

test.setTimeout(180_000)

test.describe('workgroup capability matrix: opencode', () => {
  const harness = createWorkgroupMatrixHarness('opencode')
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
    if (!entry) throw new Error(`missing prefetched workgroup-matrix result: ${key}`)
    if (!entry.ok) throw entry.error
  }

  test.beforeAll(async () => {
    test.setTimeout(300_000)
    await harness.setup()
    await Promise.all([
      settle('leaderWorker', () => harness.runLeaderWorker()),
      settle('freeCollab', () => harness.runFreeCollab()),
      settle('dynamicWorkflow', () => harness.runDynamicWorkflow()),
    ])
  })
  test.afterAll(() => harness.teardown())

  test('leader-worker: clarify → same-member fan-out → protocol retry → gate reject/revise/approve', () =>
    assertSettled('leaderWorker'))

  test('free-collab: parallel planning, normalized dedup, dual message/task tracks, batch merge and gate', () =>
    assertSettled('freeCollab'))

  test('dynamic-workflow: reject generated graph, regenerate a two-agent DAG, then preserve literal downstream input', () =>
    assertSettled('dynamicWorkflow'))
})
