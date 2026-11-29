// Completed daily AW tasks 01M4SZ1T6KTD54544KPDVVT7NX and
// 01M4TB2FRHBMGTXJZVMSPF9NMK are the real-model sources.
// This reproduces accepted model responses; it never mocks application APIs.
//
// RFC-634: split with `e2e/rfc372-recorded-hierarchy.spec.ts` so both recorded
// daemons run in parallel across Playwright workers.
import { test } from '@playwright/test'
import directionsRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-directions.json' with { type: 'json' }
import {
  runRfc372RecordedScenario,
  startRfc372RecordedContext,
  stopRfc372RecordedContext,
  type Rfc372RecordedContext,
} from './helpers/rfc372Recorded'

test.describe('original category guidance', () => {
  test.setTimeout(180_000)
  let context: Rfc372RecordedContext

  test.beforeAll(async () => {
    context = await startRfc372RecordedContext(directionsRecording)
  })
  test.afterAll(async () => {
    await stopRfc372RecordedContext(context)
  })

  // WebKit nightly 40991904663 (Ubuntu): a follow-up was accepted (202) but its question did not
  // land within 30 s, then the retry passed. Open in docs/audit-backlog.md (2026-10-30).
  test('real recorded directions: category peers, question child, root category, panel recovery and final document', async ({
    page,
  }, testInfo) => {
    await runRfc372RecordedScenario(directionsRecording, context, page, testInfo)
  })
})
