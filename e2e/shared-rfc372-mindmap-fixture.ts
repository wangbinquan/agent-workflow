// RFC-700 T2c: worker-scoped shared RFC-372/490/636 mindmap clarify daemon fixtures.
//
// - `sharedRfc372HierarchyTest`: shares `recorded-live-hierarchy` daemon between
//   `e2e/rfc372-recorded-hierarchy.spec.ts` and `e2e/rfc636-mindmap-workspace-density.spec.ts`.
// - `sharedClarifyMindmapTest`: shares `CLARIFY_STUB_MINDMAP=1` daemon (with `AW_STUB_PROMPT_OUT`
//   and `memoryDistillerEnabled: false`) between `e2e/rfc372-mindmap.spec.ts` and
//   `e2e/rfc490-mindmap-guided-journey.spec.ts` (distinct agent names prevent stub state collision).
//
// Runs strictly under Playwright's Node runner (no `bun:*`, no `Bun` global).
import { test as base, expect } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import hierarchyRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-hierarchy.json' with { type: 'json' }
import { startDaemon, type DaemonHandle } from './harness'
import {
  startRfc372RecordedContext,
  stopRfc372RecordedContext,
  type Rfc372RecordedContext,
} from './helpers/rfc372Recorded'
import { captureRouteHits } from './route-journal'

export { expect }
export type { DaemonHandle, Rfc372RecordedContext }

export interface SharedClarifyMindmapContext {
  readonly daemon: DaemonHandle
  readonly stateDir: string
  readonly promptOut: string
}

export const sharedRfc372HierarchyTest = base.extend<
  { _routeJournalFlush: void },
  { rfc372HierarchyContext: Rfc372RecordedContext }
>({
  rfc372HierarchyContext: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const context = await startRfc372RecordedContext(hierarchyRecording)
      try {
        await use(context)
      } finally {
        await stopRfc372RecordedContext(context)
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  _routeJournalFlush: [
    async ({ rfc372HierarchyContext }, use) => {
      await use()
      captureRouteHits(rfc372HierarchyContext.daemon.home)
    },
    { auto: true },
  ],
})

export const sharedClarifyMindmapTest = base.extend<
  { _routeJournalFlush: void },
  { clarifyMindmapContext: SharedClarifyMindmapContext }
>({
  clarifyMindmapContext: [
    // Playwright requires destructured first param for fixtures.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const stateDir = mkdtempSync(join(tmpdir(), 'aw-shared-clarify-mindmap-'))
      const promptOut = join(stateDir, 'last-prompt.txt')
      const daemon = await startDaemon({
        stubMode: 'clarify',
        extraEnv: {
          CLARIFY_STUB_STATE: join(stateDir, 'rounds'),
          CLARIFY_STUB_MINDMAP: '1',
          AW_STUB_PROMPT_OUT: promptOut,
        },
        configOverrides: { memoryDistillerEnabled: false },
      })
      try {
        await use({ daemon, stateDir, promptOut })
      } finally {
        await daemon.stop()
        rmSync(stateDir, { recursive: true, force: true })
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  _routeJournalFlush: [
    async ({ clarifyMindmapContext }, use) => {
      await use()
      captureRouteHits(clarifyMindmapContext.daemon.home)
    },
    { auto: true },
  ],
})
