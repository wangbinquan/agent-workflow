// RFC-704 T2d: worker-scoped shared workflow-matrix daemon fixture for
// `e2e/workflow-matrix.spec.ts`, `e2e/workflow-matrix-part2.spec.ts`, and
// `e2e/workflow-matrix-advanced.spec.ts` (excluding `e2e/rfc354-nested-frames-ui.spec.ts`
// to avoid `'matrix-nested-worker'` agent-name 409 conflicts).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global) and flushes
// route hits via an auto test-scoped fixture after every test.

import { test as base, expect } from '@playwright/test'
import {
  WORKFLOW_MATRIX_CATALOG_FILES,
  createWorkflowMatrixHarness,
} from './helpers/workflowMatrix'
import { captureRouteHits } from './route-journal'

export { expect }
export type WorkflowMatrixHarness = ReturnType<typeof createWorkflowMatrixHarness>

export const sharedWorkflowMatrixTest = base.extend<
  { _routeJournalFlush: void },
  { workflowMatrix: WorkflowMatrixHarness }
>({
  workflowMatrix: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const harness = createWorkflowMatrixHarness(WORKFLOW_MATRIX_CATALOG_FILES)
      await harness.setup()
      try {
        await use(harness)
      } finally {
        await harness.teardown()
      }
    },
    { scope: 'worker', timeout: 300_000 },
  ],
  _routeJournalFlush: [
    async ({ workflowMatrix }, use) => {
      await use()
      captureRouteHits(workflowMatrix.daemonHome)
    },
    { auto: true },
  ],
})
