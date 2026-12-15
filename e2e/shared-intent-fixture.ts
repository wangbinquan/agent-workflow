// RFC-705 T2e: worker-scoped shared `stubMode: 'intent'` daemon fixture for E2E specs that
// do not mutate daemon-global configuration or hold/fail files and keep committed resource names
// isolated (or clean up fixed stub names after committing).
//
// Per-session stub variants (`workflow`, `update`, `questions`), layout fixtures (`overlap`,
// `nested-cycle`), and mount requests are selected via optional HTML comment markers in the
// prompt / `INTENT.md` (`<!-- stub-variant:... -->`, `<!-- stub-layout:... -->`,
// `<!-- stub-mount-requests:1 -->`) handled by `packages/system-mocks/src/runtime/mode-intent.ts`.
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global).
import { test as base, expect } from '@playwright/test'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedIntentTest = base.extend<
  { _routeJournalFlush: void },
  { intentDaemon: DaemonHandle }
>({
  intentDaemon: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const daemon = await startDaemon({ stubMode: 'intent' })
      try {
        await use(daemon)
      } finally {
        await daemon.stop()
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  _routeJournalFlush: [
    async ({ intentDaemon }, use) => {
      await use()
      captureRouteHits(intentDaemon.home)
    },
    { auto: true },
  ],
})
