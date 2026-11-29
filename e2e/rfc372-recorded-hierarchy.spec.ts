// RFC-634: companion spec split from `e2e/rfc372-recorded-directions.spec.ts` so
// the nested preset hierarchy recording runs in parallel with the original recording.
import hierarchyRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-hierarchy.json' with { type: 'json' }
import { defineRfc372RecordedSuite } from './helpers/rfc372Recorded'

defineRfc372RecordedSuite(hierarchyRecording)
