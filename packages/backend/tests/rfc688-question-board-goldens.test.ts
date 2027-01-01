// RFC-688 (RFC-294 S15 batch 7a) — the question board and the manual question open keep HEAD a7c921f7f's behaviour on
// both engines.
//
// Why this file exists: RFC-688 moved the board (`infrastructure/taskQuestions.ts`: the list with its per-round lazy
// reconcile, confirm, reassign, stage / unstage, create manual) and the manual question open (the writer's serializable
// transaction) out of collaboration's infrastructure into application over a read port, a transaction-scoped session, a
// store and the write protocol (the statements in `infrastructure/questions/` and `infrastructure/manualQuestionOpenWriter.ts`).
// The behaviour suites assert responses and rows, not statement streams, the connection a statement runs on, or the
// position of a lock, port call, clock or id draw, so this file replays the goldens recorded at HEAD
// (`tests/helpers/questionBoardGoldens.ts` describes what each call keeps) and fails on any difference: a statement added,
// dropped, reordered, re-bound or moved to another connection, an empty transaction skipped, a refusal thrown inside a
// transaction that HEAD committed (or the other way round), lock B taken earlier or later, a draw moved, a different
// response, error or row. `AW_RFC688_RECORD_GOLDENS=1` re-records (only ever on HEAD).
//
// RFC-751 re-recorded M01 and R01: the refusal of a node that has never run names that node in its details. Checked on the
// unhashed recordings of both engines: those details are all that moved.
//
// 2026-12-30 re-recorded: where the board reads the places of the runs, it reads what each of them has read as well, and a refused dispatch
// (D01) reads them too. Checked the same way: these reads are all that moved.
//
// 2026-12-31 re-recorded: D01's refusal names the node and the questions in its details, and a list that holds a question in the
// queue (L02) reads the task's workflow once, to say whether that one goes by itself (RFC-120 §18.5). Without these two the old
// recordings fit on both engines, call by call.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import {
  QUESTION_BOARD_GOLDEN_SCENARIOS,
  recordQuestionBoardGolden,
  type QuestionBoardGoldenCall,
} from './helpers/questionBoardGoldens'

const FIXTURE = join(import.meta.dir, 'fixtures', 'rfc688-question-board-goldens.json')
const RECORD = process.env['AW_RFC688_RECORD_GOLDENS'] === '1'
type Goldens = Record<string, Record<string, readonly QuestionBoardGoldenCall[]>>
const goldens: Goldens = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Goldens

describe('RFC-688 goldens: the fixture covers every scenario on both engines', () => {
  test('every scenario has a recording per engine, and nothing is recorded that no scenario makes', () => {
    if (RECORD) return
    for (const engine of ['sqlite', 'postgresql'])
      expect(Object.keys(goldens[engine] ?? {}).sort()).toEqual(
        [...QUESTION_BOARD_GOLDEN_SCENARIOS].sort(),
      )
  })
})

describeEachProvider('RFC-688 question board goldens', (harness) => {
  for (const name of QUESTION_BOARD_GOLDEN_SCENARIOS) {
    test(
      name,
      async () => {
        const engine = harness.applicationBinding.provider
        const recorded = await recordQuestionBoardGolden(harness, name)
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
