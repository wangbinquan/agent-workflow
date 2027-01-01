// RFC-693 (RFC-294 S15 batch 11) — the clarify remainder keeps HEAD fccd590's behaviour on both engines.
//
// Why this file exists: RFC-693 moved the quick decision's replay and preparation (`infrastructure/clarifyDecision.ts`),
// the terminal gate sweep, the draft save with its admission, the follow-up store's decisions and the workgroup ask gate's
// rule out of collaboration's infrastructure (application use cases over read ports, transaction-scoped sessions and
// runners; the decision participant opens its session on the answer seal's transaction). The behaviour suites assert
// responses and rows, not statement streams, handles or the position of a participant call, so this file replays the
// goldens recorded at HEAD (`tests/helpers/clarifyRemainderGoldens.ts` describes what each call keeps) and fails on any
// difference: a statement added, dropped, reordered or re-bound (or moved to another connection), a participant factory
// or call moved across a statement, a clock or id draw moved, a publication or frame lost, a different response, error,
// row or committed event. `AW_RFC693_RECORD_GOLDENS=1` re-records (only ever on HEAD). One exception: S05 was re-recorded
// on the replay fix of 2026-12-11 — HEAD's sweep counted a replayed SQLite attempt twice (result and committed event);
// the fixed sweep counts only the committed attempt (`tests/transaction-replay-accumulation.test.ts`).
//
// RFC-751 re-recorded (2026-12-30): a dispatch reads where the runs of the task are and what each of them has read, to say who follows the
// nodes that start again. Checked on the unhashed recordings of both engines: that read is all that was added; every outcome, row and
// committed event is as before.
//
// 2026-12-31 re-recorded (D01, D02, D03, D05, D10): the read of the asker's entries brings two columns more. Without them the old
// recordings replayed on both engines.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  CLARIFY_REMAINDER_GOLDEN_SCENARIOS,
  recordClarifyRemainderGolden,
  type ClarifyRemainderGoldenCall,
} from './helpers/clarifyRemainderGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc693-clarify-remainder-goldens.json')
const RECORD = process.env['AW_RFC693_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly ClarifyRemainderGoldenCall[]>>
const goldens: Goldens = RECORD ? {} : (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens)

describe('RFC-693 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...CLARIFY_REMAINDER_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-693 clarify remainder goldens', (harness) => {
  for (const name of CLARIFY_REMAINDER_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordClarifyRemainderGolden(harness, name)
        if (RECORD) {
          let current: Goldens = {}
          try {
            current = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens
          } catch {
            current = {}
          }
          current[engine] = { ...(current[engine] ?? {}), [name]: recorded }
          writeFileSync(FIXTURE, `${JSON.stringify(current, null, 1)}\n`)
          return
        }
        expect(recorded).toEqual(goldens[engine]![name]!)
      },
      120_000,
    )
  }
})
