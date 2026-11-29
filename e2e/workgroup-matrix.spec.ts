// End-to-end workgroup capability matrix (opencode).
//
// RFC-634: split with `e2e/workgroup-matrix-claude.spec.ts` so opencode and
// claude-code protocol legs run concurrently across Playwright workers.

import { test } from '@playwright/test'
import { createWorkgroupMatrixHarness } from './helpers/workgroupMatrix'

test.setTimeout(180_000)

test.describe('workgroup capability matrix: opencode', () => {
  const harness = createWorkgroupMatrixHarness('opencode')

  test.beforeAll(() => harness.setup())
  test.afterAll(() => harness.teardown())

  test('leader-worker: clarify → same-member fan-out → protocol retry → gate reject/revise/approve', () =>
    harness.runLeaderWorker())

  test('free-collab: parallel planning, normalized dedup, dual message/task tracks, batch merge and gate', () =>
    harness.runFreeCollab())

  test('dynamic-workflow: reject generated graph, regenerate a two-agent DAG, then preserve literal downstream input', () =>
    harness.runDynamicWorkflow())
})
