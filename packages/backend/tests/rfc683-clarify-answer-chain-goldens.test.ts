// RFC-683 (RFC-294 S15 batch 5a) — the clarify answer chain keeps HEAD da32c89e7's behaviour on both engines.
//
// Why this file exists: RFC-683 moved the seal (`clarify/seal.ts`), the automatic dispatch (`clarify/autoDispatch.ts`)
// and the rerun ledger rules (`clarify/rerunLedger.ts`) out of collaboration's infrastructure (application use cases
// over a transaction-scoped session and a read port, the statements in `infrastructure/clarify/{sealStore,
// autoDispatchStore}.ts`), and the dispatch's read of its committed events into the platform. The behaviour suites assert
// responses and rows, not statement streams, lock nesting or the position of a port call, so this file replays the goldens
// recorded at HEAD (`tests/helpers/clarifyAnswerChainGoldens.ts` describes what each call keeps) and fails on any
// difference: a statement added, dropped, reordered or re-bound, a lock or port call moved across a statement, a clock or
// id draw moved, a different response, error, row or committed event. `AW_RFC683_RECORD_GOLDENS=1` re-records (only ever
// on HEAD).
//
// RFC-751 re-recorded (2026-12-30): a dispatch reads where the runs of the task are and what each of them has read, to say who follows the
// nodes that start again. Checked on the unhashed recordings of both engines: that read is all that was added; every outcome, row and
// committed event is as before.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  CLARIFY_ANSWER_CHAIN_GOLDEN_SCENARIOS,
  recordClarifyAnswerChainGolden,
  type ClarifyAnswerChainGoldenCall,
} from './helpers/clarifyAnswerChainGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc683-clarify-answer-chain-goldens.json')
const RECORD = process.env['AW_RFC683_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly ClarifyAnswerChainGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-683 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...CLARIFY_ANSWER_CHAIN_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-683 clarify answer chain goldens', (harness) => {
  for (const name of CLARIFY_ANSWER_CHAIN_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordClarifyAnswerChainGolden(harness, name)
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
