// RFC-700 T2c: worker-scoped shared `stubMode: 'clarify'` daemon fixture for non-restarting,
// non-empty-inbox-badge clarify E2E specs (1 PR-full + 16 `@nightly` specs).
//
// Each spec must use distinct agent names so `${CLARIFY_STUB_STATE}/${agent}.${shard}` round-1
// markers never collide across specs sharing a Playwright worker.
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global).
import { test as base, expect } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon, type DaemonHandle } from './harness'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle }

export const sharedClarifyTest = base.extend<
  { _routeJournalFlush: void },
  { clarifyDaemon: DaemonHandle; clarifyStubStateDir: string }
>({
  clarifyStubStateDir: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const dir = mkdtempSync(join(tmpdir(), 'aw-shared-clarify-stub-'))
      try {
        await use(dir)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    { scope: 'worker' },
  ],
  clarifyDaemon: [
    async ({ clarifyStubStateDir }, use) => {
      const daemon = await startDaemon({
        stubMode: 'clarify',
        extraEnv: { CLARIFY_STUB_STATE: clarifyStubStateDir },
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
    async ({ clarifyDaemon }, use) => {
      await use()
      captureRouteHits(clarifyDaemon.home)
    },
    { auto: true },
  ],
})
