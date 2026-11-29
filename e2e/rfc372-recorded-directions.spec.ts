// Completed daily AW tasks 01M4SZ1T6KTD54544KPDVVT7NX and
// 01M4TB2FRHBMGTXJZVMSPF9NMK are the real-model sources.
// This reproduces accepted model responses; it never mocks application APIs.
//
// RFC-634: split with `e2e/rfc372-recorded-hierarchy.spec.ts` so both recorded
// daemons run in parallel across Playwright workers.
import directionsRecording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-directions.json' with { type: 'json' }
import { defineRfc372RecordedSuite } from './helpers/rfc372Recorded'

defineRfc372RecordedSuite(directionsRecording)
