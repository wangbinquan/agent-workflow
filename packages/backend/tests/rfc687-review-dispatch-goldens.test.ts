// RFC-687 (RFC-294 S15 batch 6c) — the review dispatch keeps HEAD 2dbd602's behaviour on both engines.
//
// Why this file exists: RFC-687 moved the review dispatch — the last family of collaboration's `infrastructure/review.ts`,
// now deleted — into application over a read port, a store, a transaction runner with transaction-scoped sessions, the
// task-keyed lock port and RFC-684's gate park port (the statements in `infrastructure/review/reviewDispatchStore.ts`). The
// behaviour suites assert responses and rows, not statement streams, the connection a statement runs on, or the
// position of a lock, port, participant, file or clock call, so this file replays the goldens recorded at HEAD
// (`tests/helpers/reviewDispatchGoldens.ts` describes what each call keeps) and fails on any difference: a statement added,
// dropped, reordered, re-bound or moved to another connection, a port or participant call moved across a statement, a
// clock or id draw moved, a command context built more or less often, a park given a clock HEAD did not give, a hint
// added or dropped, a different response, error or row. `AW_RFC687_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-734 step 7 re-recorded: a park is no longer handed the workspace presence, which it never asked (only a resume brings a
// task back). Checked on the unhashed recordings of both engines: that name in the park's argument list is all that moved.
//
// RFC-736 re-recorded: the fence and the park are members of Task Execution's bindings, so a park is no longer handed the
// prune policy its binding holds, and the write transaction is the platform's own call, which this file does not watch (its
// statements it does). Checked the same way: the entry of a write and that name of a park are all that moved.
//
// RFC-751 re-recorded: a review looks for its runs in the body it is in, no longer by its round alone. Checked the same way: the
// body in those two reads, and in the list of runs that the lifecycle repair reads, is all that moved.
//
// 2026-12-30 re-recorded (D23): the lifecycle repair reads the questions that hold a node back from the scheduler's own list
// (`holdingQuestions.ts`), which counts a question from the moment it is sent, whatever its answer said. Checked the same
// way: those two reads, by this condition and by the id they now carry, are all that moved.
//
// 2026-12-30 re-recorded (D11, D12, D17, D31): who asks for what a run has read, among a few other facts of it, gets it without the whole
// row. Checked the same way: the run of the review is read with one statement instead of two or three, nothing else moved.
//
// 2026-12-30 re-recorded (D09, D27): an open round that turns out empty no longer moves the task to `pending`
// (`an-open-review-turns-out-empty.test.ts`). Checked the same way: that transition and its event are all that is gone.
//
// 2026-12-31 re-recorded (D23): those two reads also say which of the questions wait in the queue and go by themselves (RFC-120
// §18.5). Checked by replaying the recording before with those two columns taken out, on both engines: nothing else moved.
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  REVIEW_DISPATCH_GOLDEN_SCENARIOS,
  lastReviewDispatchFullRecords,
  recordReviewDispatchGolden,
  removeReviewDispatchGoldenHomes,
  type ReviewDispatchGoldenCall,
} from './helpers/reviewDispatchGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc687-review-dispatch-goldens.json')
const RECORD = process.env['AW_RFC687_RECORD_GOLDENS'] === '1'
/** Gate-only: the full normalized records of every call, for the deep comparison (never committed). */
const FULL_DUMP = process.env['AW_RFC687_FULL_DUMP']
type Goldens = Record<string, Record<string, readonly ReviewDispatchGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

afterAll(removeReviewDispatchGoldenHomes)

describe('RFC-687 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...REVIEW_DISPATCH_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-687 review dispatch goldens', (harness) => {
  for (const name of REVIEW_DISPATCH_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordReviewDispatchGolden(harness, name)
        if (FULL_DUMP !== undefined) {
          const path = `${FULL_DUMP}.${engine}.json`
          let current: Record<string, unknown> = {}
          try {
            current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
          } catch {
            // The first scenario of a run starts the dump.
          }
          current[name] = lastReviewDispatchFullRecords()
          writeFileSync(path, `${JSON.stringify(current, null, 1)}\n`)
        }
        if (RECORD) {
          const current = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens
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
