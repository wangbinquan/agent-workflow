// RFC-634: companion spec split from `e2e/rfc372-recorded-directions.spec.ts` so
// the nested preset hierarchy recording runs in parallel with the original recording.
import { sharedRfc372HierarchyTest as test } from './shared-rfc372-mindmap-fixture'
import hierarchyRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-hierarchy.json' with { type: 'json' }
import { runRfc372RecordedScenario, type Rfc372RecordedContext } from './helpers/rfc372Recorded'

test.describe('nested preset categories with built-in guidance', () => {
  test.setTimeout(180_000)
  let context: Rfc372RecordedContext

  test.beforeAll(async ({ rfc372HierarchyContext }) => {
    context = rfc372HierarchyContext
  })

  test('real recorded directions: category peers, question child, root category, panel recovery and final document', async ({
    page,
  }, testInfo) => {
    await runRfc372RecordedScenario(hierarchyRecording, context, page, testInfo)
  })
})
