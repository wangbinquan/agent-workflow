// RFC-690 P0-5: worker-scoped shared default (`stubMode: 'basic'`) daemon fixture
// for state-isolated E2E specs.
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global, no
// `e2e/fixtures/*` imports). Specs opt in via:
//   `import { sharedBasicTest as test } from './shared-basic-fixture'`
// preserving `test(...)` identifiers and `daemon` fixture names while eliminating
// repeated cold daemon boots across specs sharing the same Playwright worker.
//
// `captureRouteHits(daemon.home)` is flushed after every test via an auto
// test-scoped fixture so nightly `AW_E2E_ROUTE_JOURNAL` captures route hits
// incrementally even if a later spec in the worker fails or times out.

import { test as base, expect } from '@playwright/test'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedBasicTest = base.extend<{ _routeJournalFlush: void }, { daemon: DaemonHandle }>({
  daemon: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const daemon = await startDaemon()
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
