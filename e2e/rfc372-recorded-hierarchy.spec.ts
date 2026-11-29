// RFC-634: companion spec split from `e2e/rfc372-recorded-directions.spec.ts` so
// the nested preset hierarchy recording runs in parallel with the original recording.
import { test } from '@playwright/test'
import hierarchyRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-hierarchy.json' with { type: 'json' }
import {
  runRfc372RecordedScenario,
  startRfc372RecordedContext,
  stopRfc372RecordedContext,
  type Rfc372RecordedContext,
} from './helpers/rfc372Recorded'

test.describe('nested preset categories with built-in guidance', () => {
  test.setTimeout(180_000)
  let context: Rfc372RecordedContext

  test.beforeAll(async () => {
    context = await startRfc372RecordedContext(hierarchyRecording)
  })
  test.afterAll(async () => {
    await stopRfc372RecordedContext(context)
  })

  test('real recorded directions: category peers, question child, root category, panel recovery and final document', async ({
    page,
  }, testInfo) => {
    await runRfc372RecordedScenario(hierarchyRecording, context, page, testInfo)
  })
})
