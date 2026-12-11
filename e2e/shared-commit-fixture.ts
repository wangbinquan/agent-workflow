// RFC-691 T2c: worker-scoped shared `stubMode: 'commit'` daemon fixture for
// state-isolated commit&push E2E specs (`commit-push.spec.ts`, `commit-push-rejection.spec.ts`).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global, no
// `e2e/fixtures/*` imports) and flushes route hits via an auto test-scoped fixture.

import { test as base, expect } from '@playwright/test'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedCommitTest = base.extend<{ _routeJournalFlush: void }, { daemon: DaemonHandle }>(
  {
    daemon: [
      // Playwright requires destructured first param for fixtures.
      // eslint-disable-next-line no-empty-pattern
      async ({}, use) => {
        const daemon = await startDaemon({ stubMode: 'commit' })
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
  },
)
