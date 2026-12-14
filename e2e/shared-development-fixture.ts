// RFC-704 T2d: worker-scoped shared `stubMode: 'development'` daemon fixture for
// Digital Employee OS E2E specs (`e2e/rfc310-digital-employee-journey.spec.ts`,
// `e2e/rfc319-digital-employee-p1.spec.ts`, `e2e/rfc310-zero-config-onboarding.spec.ts`,
// `e2e/rfc319-de-authoring-and-scope.spec.ts`).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global) and flushes
// route hits via an auto test-scoped fixture after every test.

import { test as base, expect } from '@playwright/test'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedDevelopmentTest = base.extend<
  { _routeJournalFlush: void },
  { daemon: DaemonHandle }
>({
  daemon: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const daemon = await startDaemon({
        stubMode: 'development',
        extraEnv: {
          AW_E2E_OBSERVER_POLL_CAP_MS: process.platform === 'win32' ? '500' : '250',
          AW_E2E_OS_CADENCE_MS: '100',
          AW_E2E_LEASE_MS: '1000',
          AW_E2E_RETRY_BACKOFF_CAP_MS: '300',
        },
      })
      try {
        await use(daemon)
      } finally {
        await daemon.stop()
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  _routeJournalFlush: [
    async ({ daemon }, use) => {
      await use()
      captureRouteHits(daemon.home)
    },
    { auto: true },
  ],
})
