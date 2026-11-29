// End-to-end workgroup capability matrix (claude-code).
//
// RFC-634: companion spec split from `e2e/workgroup-matrix.spec.ts` so both
// protocol legs run in parallel across Playwright workers.

import { test } from '@playwright/test'
import { createWorkgroupMatrixHarness } from './helpers/workgroupMatrix'

test.setTimeout(180_000)

test.describe('workgroup capability matrix: claude-code', () => {
  const harness = createWorkgroupMatrixHarness('claude-code')

  test.beforeAll(() => harness.setup())
  test.afterAll(() => harness.teardown())

  test('leader-worker: clarify → same-member fan-out → protocol retry → gate reject/revise/approve', () =>
    harness.runLeaderWorker())

  test('free-collab: parallel planning, normalized dedup, dual message/task tracks, batch merge and gate', () =>
    harness.runFreeCollab())

  test('dynamic-workflow: reject generated graph, regenerate a two-agent DAG, then preserve literal downstream input', () =>
    harness.runDynamicWorkflow())
})
