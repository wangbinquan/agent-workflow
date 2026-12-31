// RFC-685 (RFC-294 S15 batch 6a) — the review decision keeps HEAD 84fe72f50's behaviour on both engines.
//
// Why this file exists: RFC-685 moved the review decision out of collaboration's `infrastructure/review.ts` into
// application over a read port, a transaction runner with two transaction-scoped sessions and a node-keyed lock port
// (the statements in `infrastructure/review/reviewDecisionSession.ts`). The behaviour suites assert responses and rows,
// not statement streams, the connection a statement runs on, or the position of a lock, port or journal call, so this
// file replays the goldens recorded at HEAD (`tests/helpers/reviewDecisionGoldens.ts` describes what each call keeps) and
// fails on any difference: a statement added, dropped, reordered, re-bound or moved to another connection, a port call or
// signal moved across a statement, a clock or id draw moved, a different response, error or row.
// `AW_RFC685_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-751 re-recorded the scenarios that send a document back (I01–I03, R01, R02, R04–R06, C09, C10, O01): the runs of a node that is to
// run again are looked for in the round that is open around it. Checked on the unhashed recordings of both engines: the round
// in that one read is all that moved; every outcome, row and committed event is as before.
//
// 2026-12-30 re-recorded (the same scenarios): that read brings what each run has read as well, with one more statement. Checked the
// same way: nothing else moved but the numbers that the ids get in the order in which they are first seen.
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  REVIEW_DECISION_GOLDEN_SCENARIOS,
  lastReviewDecisionFullRecords,
  recordReviewDecisionGolden,
  removeReviewDecisionGoldenHomes,
  type ReviewDecisionGoldenCall,
} from './helpers/reviewDecisionGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc685-review-decision-goldens.json')
const RECORD = process.env['AW_RFC685_RECORD_GOLDENS'] === '1'
/** Gate-only: the full normalized records of every call, for the deep comparison (never committed). */
const FULL_DUMP = process.env['AW_RFC685_FULL_DUMP']
type Goldens = Record<string, Record<string, readonly ReviewDecisionGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

afterAll(removeReviewDecisionGoldenHomes)

describe('RFC-685 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...REVIEW_DECISION_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-685 review decision goldens', (harness) => {
  for (const name of REVIEW_DECISION_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordReviewDecisionGolden(harness, name)
        if (FULL_DUMP !== undefined) {
          const path = `${FULL_DUMP}.${engine}.json`
          let current: Record<string, unknown> = {}
          try {
            current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
          } catch {
            // The first scenario of a run starts the dump.
          }
          current[name] = lastReviewDecisionFullRecords()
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
