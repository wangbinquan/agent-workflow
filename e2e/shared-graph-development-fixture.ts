// RFC-700 T2c: worker-scoped shared `stubMode: 'graph-development'` daemon fixture
// for non-restarting RFC-396 graph-development E2E specs (`rfc396-graph-development.spec.ts`,
// `rfc396-graph-development-recovery.spec.ts`, `rfc396-graph-development-diagrams.spec.ts`).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global).
import { test as base, expect } from '@playwright/test'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedGraphDevelopmentTest = base.extend<
  { _routeJournalFlush: void },
  { graphDevelopmentDaemon: DaemonHandle }
>({
  graphDevelopmentDaemon: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const daemon = await startDaemon({
        stubMode: 'graph-development',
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
    async ({ graphDevelopmentDaemon }, use) => {
      await use()
      captureRouteHits(graphDevelopmentDaemon.home)
    },
    { auto: true },
  ],
})
