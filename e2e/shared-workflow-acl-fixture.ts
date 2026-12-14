// RFC-704 T2d: worker-scoped shared RFC-319 workflow list & ACL daemon fixture for
// `e2e/rfc319-workflow-acl-matrix.spec.ts` and `e2e/rfc319-workflow-list-and-acl.spec.ts`.
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global), boots with
// `slowHold: true` (matching `rfc319-workflow-list-and-acl.spec.ts` WF-50 while leaving
// `rfc319-workflow-acl-matrix.spec.ts` unaffected), cleans up any publicised workflows, and
// flushes route hits after every test.

import { test as base, expect } from '@playwright/test'
import { createRfc319WorkflowListHarness } from './helpers/rfc319WorkflowList'
import { captureRouteHits } from './route-journal'

export { expect }
export type Rfc319WorkflowListHarness = ReturnType<typeof createRfc319WorkflowListHarness>

export function createWorkflowAclHarnessRef(): {
  bind: (harness: Rfc319WorkflowListHarness) => void
  ctx: Rfc319WorkflowListHarness
} {
  let current: Rfc319WorkflowListHarness | undefined
  const active = (): Rfc319WorkflowListHarness => {
    if (current === undefined) {
      throw new Error('workflowAclHarness not bound yet; call bind() in test.beforeAll')
    }
    return current
  }
  const ctx: Rfc319WorkflowListHarness = {
    get daemon() {
      return active().daemon
    },
    get holdFile() {
      return active().holdFile
    },
    raw: (...args) => active().raw(...args),
    json: (...args) => active().json(...args),
    newMutationId: (...args) => active().newMutationId(...args),
    nextTag: (...args) => active().nextTag(...args),
    seedUser: (...args) => active().seedUser(...args),
    definitionWithInputs: (...args) => active().definitionWithInputs(...args),
    seedWorkflow: (...args) => active().seedWorkflow(...args),
    getWorkflow: (...args) => active().getWorkflow(...args),
    listWorkflows: (...args) => active().listWorkflows(...args),
    saveWorkflow: (...args) => active().saveWorkflow(...args),
    deleteWorkflowRequest: (...args) => active().deleteWorkflowRequest(...args),
    putAcl: (...args) => active().putAcl(...args),
    makePublicForThisTest: (...args) => active().makePublicForThisTest(...args),
    workflowsOwnedBy: (...args) => active().workflowsOwnedBy(...args),
    openAs: (...args) => active().openAs(...args),
    metaChips: (...args) => active().metaChips(...args),
    badgeChips: (...args) => active().badgeChips(...args),
    cardOrder: (...args) => active().cardOrder(...args),
    openWorkflowActions: (...args) => active().openWorkflowActions(...args),
    openWorkflowAcl: (...args) => active().openWorkflowAcl(...args),
    setup: (...args) => active().setup(...args),
    cleanupPublicised: (...args) => active().cleanupPublicised(...args),
    teardown: (...args) => active().teardown(...args),
  }
  return {
    bind(harness: Rfc319WorkflowListHarness) {
      current = harness
    },
    ctx,
  }
}

export const sharedWorkflowAclTest = base.extend<
  { _routeJournalFlush: void },
  { workflowAclHarness: Rfc319WorkflowListHarness }
>({
  workflowAclHarness: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const harness = createRfc319WorkflowListHarness({ slowHold: true })
      await harness.setup()
      try {
        await use(harness)
      } finally {
        await harness.teardown()
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  _routeJournalFlush: [
    async ({ workflowAclHarness }, use) => {
      try {
        await use()
      } finally {
        await workflowAclHarness.cleanupPublicised()
        captureRouteHits(workflowAclHarness.daemon.home)
      }
    },
    { auto: true },
  ],
})
