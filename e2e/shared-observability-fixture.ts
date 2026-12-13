// RFC-700 T2c: worker-scoped shared RFC-630/633 observability daemon fixture
// (`includeHinted: false`) for read-compatible observability E2E specs
// (`e2e/rfc630-observability-aspects.spec.ts`, `e2e/rfc633-observability-jobs.spec.ts`).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global).
// Worker timeout is 300_000 ms to match the measured macOS/Windows task+projection setup budget.
import { test as base, expect } from '@playwright/test'
import { startRfc630ObservabilityHarness, type Rfc630Harness } from './helpers/rfc630Observability'
import { captureRouteHits } from './route-journal'

export { expect }
export type { Rfc630Harness }

export const sharedObservabilityTest = base.extend<
  { _routeJournalFlush: void },
  { observabilityHarness: Rfc630Harness }
>({
  observabilityHarness: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const harness = await startRfc630ObservabilityHarness({ includeHinted: false })
      try {
        await use(harness)
      } finally {
        await harness.stop()
      }
    },
    { scope: 'worker', timeout: 300_000 },
  ],
  _routeJournalFlush: [
    async ({ observabilityHarness }, use) => {
      await use()
      captureRouteHits(observabilityHarness.daemon.home)
    },
    { auto: true },
  ],
})
