// RFC-633 takeover review (2026-12-02) — two rules with no database in them
// (design/RFC-633-observability-complete-live-statistics/design.md §2.3; proposal §8).
//
// Why this test exists:
//   - D-F1: every human operation tells the statistics that the facts of its subject changed.
//     Operations recorded against a node run (a review or a clarify form opened, a comment, a
//     follow-up) passed the node run's id on as a task id: a task that does not exist was marked —
//     and left behind as a tombstone row for a year — while the task the person had just acted on
//     was not marked at all, so its numbers waited for the 60-second sweep or the hourly review.
//   - P-2 / B2-F1: a hint that names "the worst stage" took, of two equally bad stages, the one
//     that came first — and what came first was the order the totals happened to be added up in:
//     the order of units in memory for one engine, the order a database returned rows in for the
//     other. The same data named different stages (found by comparing the projection with the
//     engine it replaced on a copy of real data). Stages are read in key order.
import { describe, expect, test } from 'bun:test'

import {
  createOperationRecorder,
  type OperationRecordInput,
} from '@/modules/run-observability/application/process/operationObservations'
import type {
  NewOperation,
  OperationStore,
} from '@/modules/run-observability/application/process/ports/operationStore'
import {
  stageHintFacts,
  type StageHintTotals,
} from '@/modules/run-observability/application/process/summaryBase'
import { createReadMarks } from '@/modules/run-observability/application/projection/marks'
import type { UnitMark } from '@/modules/run-observability/application/projection/ports'
import type { ProcessFactChange } from '@/platform/contracts/processFactChanges'

const T0 = Date.UTC(2026, 10, 1)

function memoryStore(): OperationStore & { readonly rows: NewOperation[] } {
  const rows: NewOperation[] = []
  return {
    rows,
    async latest() {
      return null
    },
    async insert(operation) {
      rows.push(operation)
    },
    async touch() {},
    async bySubjects() {
      return []
    },
  }
}

function recorderOf(taskOfNodeRun?: (nodeRunId: string) => Promise<string | null>) {
  const changes: ProcessFactChange[] = []
  const store = memoryStore()
  const recorder = createOperationRecorder({
    writable: () => true,
    store,
    changes: { changed: (change) => void changes.push(change) },
    ...(taskOfNodeRun === undefined ? {} : { taskOfNodeRun }),
  })
  return { recorder, changes, store }
}

const operation = (over: Partial<OperationRecordInput>): OperationRecordInput => ({
  action: 'review.view',
  subjectKind: 'node-run',
  subjectId: 'run-1',
  mode: 'each',
  actorUserId: 'alice',
  transport: 'http',
  at: T0,
  ...over,
})

describe('RFC-633 §2.3 — a human operation tells the statistics whose facts changed', () => {
  test('an operation on a node run names the task the node run belongs to', async () => {
    const asked: string[] = []
    const { recorder, changes, store } = recorderOf(async (nodeRunId) => {
      asked.push(nodeRunId)
      return nodeRunId === 'run-1' ? 'task-9' : null
    })
    await recorder.record(operation({}))
    expect(asked).toEqual(['run-1'])
    expect(changes).toEqual([{ taskIds: ['task-9'], urgency: 'live' }])
    // The record itself is of the node run, as before.
    expect(store.rows.map((row) => [row.subjectKind, row.subjectId])).toEqual([
      ['node-run', 'run-1'],
    ])
  })

  test('a task and a case are named as they are, without a lookup', async () => {
    const asked: string[] = []
    const { recorder, changes } = recorderOf(async (nodeRunId) => {
      asked.push(nodeRunId)
      return 'never'
    })
    await recorder.record(
      operation({ action: 'task.retry-node', subjectKind: 'task', subjectId: 'task-1' }),
    )
    await recorder.record(
      operation({
        action: 'employee-case.resume',
        subjectKind: 'employee-case',
        subjectId: 'case-1',
      }),
    )
    expect(changes).toEqual([
      { taskIds: ['task-1'], urgency: 'live' },
      { caseIds: ['case-1'], urgency: 'live' },
    ])
    expect(asked).toEqual([])
  })

  test('a node run nobody knows, a lookup that fails, or no lookup at all: recorded, nothing announced', async () => {
    const unknown = recorderOf(async () => null)
    await unknown.recorder.record(operation({ subjectId: 'run-gone' }))
    expect(unknown.changes).toEqual([])
    expect(unknown.store.rows).toHaveLength(1)

    const failing = recorderOf(async () => {
      throw new Error('the database is busy')
    })
    await failing.recorder.record(operation({}))
    expect(failing.changes).toEqual([])
    expect(failing.store.rows).toHaveLength(1)

    // Never the node run's id passed off as a task's.
    const bare = recorderOf()
    await bare.recorder.record(operation({}))
    expect(bare.changes).toEqual([])
    expect(bare.store.rows).toHaveLength(1)
  })

  test('a polled session announces when its record is written or moved, and not in between', async () => {
    const { recorder, changes } = recorderOf(async () => 'task-9')
    const view = operation({ mode: 'session' })
    await recorder.record({ ...view, at: T0 })
    await recorder.record({ ...view, at: T0 + 8_000 })
    await recorder.record({ ...view, at: T0 + 16_000 })
    expect(changes).toHaveLength(1)
    await recorder.record({ ...view, at: T0 + 60_000 })
    expect(changes).toEqual([
      { taskIds: ['task-9'], urgency: 'live' },
      { taskIds: ['task-9'], urgency: 'live' },
    ])
  })
})

describe('RFC-633 proposal §8 — which of two equally bad stages a hint names', () => {
  const totals = (over: Partial<StageHintTotals> = {}): StageHintTotals => ({
    units: 4,
    runs: 8,
    autoRetryRuns: 2,
    failureCodes: new Map([['timeout', 2]]),
    reviewDecided: 4,
    reviewSentBack: 2,
    endedRuns: 8,
    failedRuns: 2,
    ...over,
  })

  test('stages are read in key order, whatever order their totals were added up in', () => {
    const entries: [string, StageHintTotals][] = [
      ['observe-mr', totals()],
      ['acknowledge-feedback', totals()],
      ['system:commit-push', totals({ units: 1 })],
      ['Zeta', totals()],
    ]
    const asAssembled = stageHintFacts(new Map(entries))
    const asReturned = stageHintFacts(new Map([...entries].reverse()))
    const shuffled = stageHintFacts(new Map([entries[2]!, entries[0]!, entries[3]!, entries[1]!]))
    // By code point: upper case before lower case, as on both database engines' byte order.
    const order = ['Zeta', 'acknowledge-feedback', 'observe-mr', 'system:commit-push']
    expect(asAssembled.map((stage) => stage.key)).toEqual(order)
    expect(asReturned).toEqual(asAssembled)
    expect(shuffled).toEqual(asAssembled)
    // The two that tie are equal in everything the rules read: the first of them is the same
    // stage for both engines.
    expect({ ...asAssembled[1], key: '' }).toEqual({ ...asAssembled[2], key: '' })
  })

  test('what a kind adds to a stage is added to that stage', () => {
    const facts = stageHintFacts(
      new Map([
        ['b', totals()],
        ['a', totals()],
      ]),
      (key) => ({ roundsPerUnit: key === 'a' ? 2 : 3 }),
    )
    expect(facts.map((stage) => [stage.key, stage.roundsPerUnit])).toEqual([
      ['a', 2],
      ['b', 3],
    ])
  })
})

// C-F3: a read that finds calls of tasks nothing is projected of asks for those tasks. It asked
// with a live mark whatever the state — so while the history backfill ran, every such read pushed
// the page's "统计延迟" up (the lag is the age of the oldest live mark) although nothing live was
// behind, and the tasks waited behind the live part instead of ahead of the backfill.
describe('RFC-633 §6 — tasks a read could not place are asked for', () => {
  function readMarks() {
    const changes: ProcessFactChange[] = []
    const written: { marks: readonly UnitMark[]; at: number }[] = []
    const mark = createReadMarks({
      changes: { changed: (change) => void changes.push(change) },
      store: {
        async mark(marks, at) {
          written.push({ marks, at })
        },
      },
      clock: () => T0 + 5,
    })
    return { mark, changes, written }
  }

  test('while the backfill runs: background marks claimed ahead of its own, never live lag', async () => {
    const { mark, changes, written } = readMarks()
    await mark(['t-1', 't-2'], 'backfilling')
    expect(written).toEqual([
      {
        marks: [
          { unitId: 't-1', unitKind: 'task', reason: 'archive' },
          { unitId: 't-2', unitKind: 'task', reason: 'archive' },
        ],
        at: T0 + 5,
      },
    ])
    expect(changes).toEqual([])
  })

  test('once the history is complete: a change like any other, with what holds the tasks', async () => {
    const { mark, changes, written } = readMarks()
    await mark(['t-1'], 'live')
    expect(changes).toEqual([{ taskIds: ['t-1'], urgency: 'live' }])
    expect(written).toEqual([])
  })

  test('nothing to ask for: nothing written', async () => {
    const { mark, changes, written } = readMarks()
    await mark([], 'backfilling')
    await mark([], 'live')
    expect({ changes, written }).toEqual({ changes: [], written: [] })
  })
})
