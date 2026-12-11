// RFC-686 (RFC-294 S15 batch 6b) — the review route operations and the rerun prompt context keep HEAD 302cefa's behaviour on
// both engines.
//
// Why this file exists: RFC-686 moved the review reads, the comment add / edit / delete, the multi-document selection and
// the rerun prompt context out of collaboration's `infrastructure/review.ts` into application over a read port, a
// transaction runner with a transaction-scoped session and the node-keyed lock port (the statements in
// `infrastructure/review/reviewRouteStore.ts`), and the badge count into its own read model file. The behaviour suites
// assert responses and rows, not statement streams, the connection a statement runs on, or the position of a lock, port
// or content call, so this file replays the goldens recorded at HEAD (`tests/helpers/reviewRouteGoldens.ts` describes what
// each call keeps) and fails on any difference: a statement added, dropped, reordered, re-bound or moved to another
// connection, a port call or signal moved across a statement, a clock or id draw moved, a different response, error or row.
// `AW_RFC686_RECORD_GOLDENS=1` re-records (only ever on HEAD).
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  REVIEW_ROUTE_GOLDEN_SCENARIOS,
  lastReviewRouteFullRecords,
  recordReviewRouteGolden,
  removeReviewRouteGoldenHomes,
  type ReviewRouteGoldenCall,
} from './helpers/reviewRouteGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc686-review-route-operations-goldens.json')
const RECORD = process.env['AW_RFC686_RECORD_GOLDENS'] === '1'
/** Gate-only: the full normalized records of every call, for the deep comparison (never committed). */
const FULL_DUMP = process.env['AW_RFC686_FULL_DUMP']
type Goldens = Record<string, Record<string, readonly ReviewRouteGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

afterAll(removeReviewRouteGoldenHomes)

describe('RFC-686 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...REVIEW_ROUTE_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-686 review route operations goldens', (harness) => {
  for (const name of REVIEW_ROUTE_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordReviewRouteGolden(harness, name)
        if (FULL_DUMP !== undefined) {
          const path = `${FULL_DUMP}.${engine}.json`
          let current: Record<string, unknown> = {}
          try {
            current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
          } catch {
            // The first scenario of a run starts the dump.
          }
          current[name] = lastReviewRouteFullRecords()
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
