// RFC-689 (RFC-294 S15 batch 7b) — the question dispatch keeps HEAD fdde7a191's behaviour on both engines.
//
// Why this file exists: RFC-689 moved the question dispatch (`infrastructure/taskQuestionDispatch.ts`: the decision entry
// with its replays and legacy gate seed, the automatic and deferred entries, the locked read → plan → commit pipeline,
// the borrow resolution) out of collaboration's infrastructure into application over a read port, a transaction-scoped
// session and a store (the statements in `infrastructure/questions/questionDispatchStore.ts`), with the pure rules in
// domain. The behaviour suites assert responses and rows, not statement streams, the connection a statement runs on, or
// the position of a lock, a journal or participant call, a clock or id draw, the barrier or the publication — and several
// of the moved branches no CI test reached before (the decision entry's empty ids, its missing task and lost claim, the
// in-transaction replay and its refusal, a stale gate revision, a second decision on one gate, the workgroup and mixed
// decision commits, the in-transaction blocker, a never-run shard, the borrow's ledger states). This file replays the
// goldens recorded at HEAD (`tests/helpers/questionDispatchGoldens.ts` describes what each call keeps) and fails on any
// difference. `AW_RFC689_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-751 re-recorded (2026-12-30): a dispatch reads where the runs of the task are and what each of them has read, to say who follows the
// nodes that start again. Checked on the unhashed recordings of both engines: that read is all that was added; every outcome, row and
// committed event is as before.
//
// Re-recorded in two scenes (2026-12-31): a dispatch that holds questions back puts them into the queue (`stampStaged`), right
// after it has marked them. Checked on both engines: without this statement the old recording fits, call by call.
//
// Q01 and Q05b once more that day: the refusals for a node that has never run, and for a round that was given to several nodes,
// name in their details what they are about. Without the details the old recordings fit on both engines.
//
// Q01b again, and Q01c new (2026-12-31): a person's dispatch of which nothing can go is refused only while a service drives the
// task, and so it reads that. Checked on both engines: without this question the old recording of Q01b fits.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  QUESTION_DISPATCH_GOLDEN_SCENARIOS,
  recordQuestionDispatchGolden,
  type QuestionDispatchGoldenCall,
} from './helpers/questionDispatchGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc689-question-dispatch-goldens.json')
const RECORD = process.env['AW_RFC689_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly QuestionDispatchGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-689 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...QUESTION_DISPATCH_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-689 question dispatch goldens', (harness) => {
  for (const name of QUESTION_DISPATCH_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordQuestionDispatchGolden(harness, name)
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
