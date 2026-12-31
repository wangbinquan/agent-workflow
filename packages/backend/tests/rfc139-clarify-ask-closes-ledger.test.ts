import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import type { projectNodeRunReadFacts } from '@/modules/task-execution/infrastructure/nodeRunSnapshot'
// Target fixture mint order; missing seq is covered only by conversion/rejection tests.
let fixtureRunSequence = 0
// RFC-139 (design/RFC-139-clarify-ask-closes-ledger) — 反问收场的承接 run 关闭改派台账。
//
// Live failure (2026-07-03, task 01KWFZRQFPZFQQEM8JTCHQMGP5 "QMGP5" — the SAME task RFC-133's
// live-deadlock fix was minted from; second ledger incident on one task):
//   pre-bind (2a): the cross-designer revision rerun ended in a NEW self clarify round (done, NO
//     output — runner keeps clarify-ask runs status=done with no port, PERMANENTLY). The in-flight
//     gate (RFC-133) correctly released the next round's dispatch, but resolveBorrowForNode's
//     'revivable' oracle demanded done+output → the designer ledger stayed open FOREVER → with the
//     freshly dispatched self ledger (queued=open) that's 2 open ledgers →
//     task-question-borrow-ledger-conflict → node failed → task failed. Deterministic, not a race.
//   post-bind (2b, Codex design-gate P1): once the released rerun starts, buildClarifyQueueContext
//     → bindTriggerRun REBINDS BOTH ledgers' entries to itself. If that run then fails / is
//     interrupted, both ledgers point at ONE handler chain — a single rerun's revival, NOT
//     duplicate execution — yet the old count-only reject killed every revival attempt.
//
// Fix under test:
//   ① bound branch: done (regardless of output) = consumed in BOTH modes (the 'revivable'
//     done-no-output→open semantics was the RFC-127 borrow-the-same-handler relic; after RFC-131
//     T4 de-borrow + RFC-132 ③ its only consumer is the reject count — pure false positive).
//   ② anchor coalescing: reject only when the open ledgers' anchor sets (trigger_run_id of open
//     BOUND entries; queued entries mint no anchor) are DISJOINT. Intersecting anchors = one
//     shared handler chain = one pending rerun serving both ledgers → no duplicate execution.
// Preserved verbatim: queued → open (unconditional, 'revivable'); failed/interrupted/pending/
// running handler → open (revival still owed); dual-queued reject (rfc128-p5-bc three cases).

import {
  clarifyRoundFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { monotonicFactory } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import { resolveBorrowForNode } from './helpers/questionUseCases'
import { isDispatchedEntryConsumed } from '@/modules/collaboration/application/clarify/rerunLedger'
import { ConflictError } from '../src/platform/errors/domainErrors'
import type { RunLineageView, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
const ulid = monotonicFactory()

const D = 'D' // the designer / home node both ledgers land on (QMGP5's agent_m7p3n1)
const Q = 'Q' // cross questioner
const CL = 'CL'
const CC = 'CC'

function liveDef(): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: D, kind: 'agent-single', agentName: 'agent-d' } as WorkflowNode,
    { id: Q, kind: 'agent-single', agentName: 'agent-q' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    { id: CC, kind: 'clarify-cross-agent', title: 'cc' } as WorkflowNode,
  ]
  return { $schema_version: 4, inputs: [], nodes, edges: [], outputs: [] }
}

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  const def = liveDef()
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'stub',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id: taskId,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc139',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  over: { status?: string; iteration?: number; hasOutput?: boolean; rerunCause?: string } = {},
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: (over.status ?? 'done') as 'done',
    retryIndex: 0,
    iteration: over.iteration ?? 0,
    ...(over.rerunCause ? { rerunCause: over.rerunCause } : {}),
  })
  if (over.hasOutput) {
    await nodeRunOutputFixture(db, { nodeRunId: id, portName: 'out', content: 'x' })
  }
  return id
}

/** A self clarify round whose ASKING run is an EXISTING run (the true QMGP5 shape: the round-N+1
 *  questions were asked BY the ledger's own handler run — seedAnsweredRound-style helpers mint a
 *  fresh asking run, which would pollute the handler lineage window on the same node). */
async function seedSelfRoundAskedBy(
  db: PersistenceDb,
  taskId: string,
  askingRunId: string,
): Promise<{ intermediaryNodeRunId: string }> {
  const intRunId = await seedRun(db, taskId, CL, { status: 'awaiting_human' })
  await clarifyRoundFixture(db, {
    id: ulid(),
    taskId,
    kind: 'self',
    askingNodeId: D,
    askingNodeRunId: askingRunId,
    intermediaryNodeId: CL,
    intermediaryNodeRunId: intRunId,
    targetConsumerNodeId: null,
    loopIter: 0,
    iteration: 0,
    questions: JSON.stringify([]),
    answers: JSON.stringify([]),
    directive: 'continue',
    status: 'answered',
    answeredAt: Date.now(),
  })
  return { intermediaryNodeRunId: intRunId }
}

interface EntrySeed {
  originNodeRunId: string
  questionId: string
  roleKind: 'self' | 'questioner' | 'designer'
  triggerRunId?: string | null
}

async function insertEntry(db: PersistenceDb, taskId: string, e: EntrySeed): Promise<string> {
  const id = ulid()
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id,
    taskId,
    originNodeRunId: e.originNodeRunId,
    questionId: e.questionId,
    questionTitle: e.questionId,
    sourceKind: e.roleKind === 'self' ? 'self' : 'cross',
    roleKind: e.roleKind,
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: D,
    overrideTargetNodeId: null,
    sealedAt: Date.now(),
    dispatchedAt: Date.now(),
    dispatchedBy: 'u1',
    triggerRunId: e.triggerRunId ?? null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}

// ===========================================================================
// ① pure oracle matrix — isDispatchedEntryConsumed, bound branch
// ===========================================================================

type NodeRunRow = ReturnType<typeof projectNodeRunReadFacts>
type TaskQuestionRow = PersistenceTables['taskQuestions']['$inferSelect']
type EntryPick = Pick<
  TaskQuestionRow,
  'triggerRunId' | 'defaultTargetNodeId' | 'overrideTargetNodeId' | 'roleKind' | 'sourceKind'
>

const TARGET = 'agent_target'

function mkRun(over: Partial<NodeRunRow>): NodeRunRow {
  return {
    containerRunId: null,
    shardKey: null,
    consumedUpstreamRunsJson: null,
    supersededByReview: null,
    wrapperProgressJson: null,
    mergeState: null,

    seq: ++fixtureRunSequence,
    id: 'run',
    nodeId: TARGET,
    iteration: 0,
    parentNodeRunId: null,
    rerunCause: null,
    status: 'done',
    ...over,
  } as NodeRunRow
}

function mkLineage(over: Partial<RunLineageView>): RunLineageView {
  return {
    seq: ++fixtureRunSequence,
    id: 'h1',
    nodeId: TARGET,
    iteration: 0,
    loopIter: 0,
    rerunCause: 'clarify-answer',
    status: 'done',
    hasOutput: false,
    startedAt: 1,
    parentNodeRunId: null,
    shardKey: null, // RFC-172b T1
    ...over,
  }
}

const BOUND: EntryPick = {
  triggerRunId: 'h1',
  defaultTargetNodeId: TARGET,
  overrideTargetNodeId: null,
  roleKind: 'designer',
  sourceKind: 'cross',
}
const QUEUED: EntryPick = { ...BOUND, triggerRunId: null }
const H1_RUNS = [mkRun({ id: 'h1', rerunCause: 'cross-clarify-answer' })]

describe('RFC-139 ① — bound done (regardless of output) = consumed in BOTH modes', () => {
  test('revivable + done-no-output → consumed (the QMGP5 fix; was open forever)', async () => {
    const doneNoOut = [mkLineage({ id: 'h1', hasOutput: false })]
    expect(await isDispatchedEntryConsumed(BOUND, H1_RUNS, doneNoOut, 'revivable')).toBe(true)
    expect(await isDispatchedEntryConsumed(BOUND, H1_RUNS, doneNoOut, 'in-flight')).toBe(true)
  })

  test('revivable + done+output → consumed (unchanged)', async () => {
    const doneOut = [mkLineage({ id: 'h1', hasOutput: true })]
    expect(await isDispatchedEntryConsumed(BOUND, H1_RUNS, doneOut, 'revivable')).toBe(true)
  })

  test('revivable + failed / interrupted / canceled / pending / running handler → still open (revival owed)', async () => {
    for (const status of ['failed', 'interrupted', 'canceled', 'pending', 'running'] as const) {
      const lineage = [mkLineage({ id: 'h1', status })]
      const runs = [mkRun({ id: 'h1', rerunCause: 'cross-clarify-answer', status })]
      expect(await isDispatchedEntryConsumed(BOUND, runs, lineage, 'revivable')).toBe(false)
      expect(await isDispatchedEntryConsumed(BOUND, runs, lineage, 'in-flight')).toBe(false)
    }
  })

  // The later run was started for something else, by the node before it or by a review. Until 2026-12-30 its failure opened
  // the entry again, beside the one of the question that this run had asked for: two ledgers, and the node was refused at
  // every start from then on. The gate still counts it: the node has a rerun to do before anything more is sent to it.
  test.each([
    ['done', { status: 'done' }],
    ['sent back by a review', { status: 'canceled', supersededByReview: 'rejected' }],
  ] as const)(
    'the run that was told it is over (%s), a later one is not: nothing is owed to the entry, but the gate waits',
    async (_, told) => {
      for (const status of ['failed', 'interrupted', 'canceled', 'pending', 'running'] as const) {
        const runs = [
          mkRun({ id: 'h1', rerunCause: 'cross-clarify-answer', ...told }),
          mkRun({ id: 'h2', rerunCause: 'stale-redispatch', status }),
        ]
        const lineage = runs.map(({ id, seq, rerunCause, status: now }) =>
          mkLineage({ id, seq, rerunCause, status: now }),
        )
        expect(await isDispatchedEntryConsumed(BOUND, runs, lineage, 'revivable')).toBe(true)
        expect(await isDispatchedEntryConsumed(BOUND, runs, lineage, 'in-flight')).toBe(false)
      }
    },
  )

  test('revivable + queued → open unconditionally (unchanged — the ledger of its own pending rerun)', async () => {
    expect(await isDispatchedEntryConsumed(QUEUED, [], [], 'revivable')).toBe(false)
  })
})

describeEachProvider(
  'RFC-359 rfc139-clarify-ask-closes-ledger database behavior',
  (harness) => {
    // ===========================================================================
    // ② resolveBorrowForNode — QMGP5 shapes + anchor coalescing + preserved rejects
    // ===========================================================================

    describe('RFC-139 ② — resolveBorrowForNode ledger conflict scope', () => {
      test('pre-bind (QMGP5 main shape): designer bound→done-no-output + self queued + pending rerun → no conflict', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        // retry-11 analogue: the designer revision rerun, done with NO output (it asked round 9).
        const crossAnswerRun = await seedRun(db, taskId, D, {
          status: 'done',
          rerunCause: 'cross-clarify-answer',
        })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: crossAnswerRun,
        })
        // round 9, asked BY retry 11; its 5 entries freshly dispatched (queued — trigger NULL).
        const round9 = await seedSelfRoundAskedBy(db, taskId, crossAnswerRun)
        await insertEntry(db, taskId, {
          originNodeRunId: round9.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: null,
        })
        // retry-12 analogue: the freshly minted clarify-answer rerun (upper bound of the designer
        // entry's lineage window — the designer ledger resolves to retry 11, not to this).
        await seedRun(db, taskId, D, { status: 'pending', rerunCause: 'clarify-answer' })

        expect(
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef()),
        ).toBeNull()
      })

      test('post-bind (Codex design-gate P1): both ledgers rebound to ONE failed run + revival pending → coalesced, no conflict', async () => {
        for (const crashedStatus of ['failed', 'interrupted'] as const) {
          const db = harness.database(crashedStatus === 'failed' ? 0 : 1).db
          const taskId = `t_${ulid()}`
          await seedTask(db, taskId)
          // retry 11: asked round 9 (kept for the round's asking-run iteration match).
          const askedBy = await seedRun(db, taskId, D, {
            status: 'done',
            rerunCause: 'cross-clarify-answer',
          })
          // retry 12: the released rerun — bindTriggerRun rebound BOTH ledgers to it — then crashed.
          const crashed = await seedRun(db, taskId, D, {
            status: crashedStatus,
            rerunCause: 'clarify-answer',
          })
          const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
          await insertEntry(db, taskId, {
            originNodeRunId: ccRun,
            questionId: 'dq1',
            roleKind: 'designer',
            triggerRunId: crashed,
          })
          const round9 = await seedSelfRoundAskedBy(db, taskId, askedBy)
          await insertEntry(db, taskId, {
            originNodeRunId: round9.intermediaryNodeRunId,
            questionId: 'sq1',
            roleKind: 'self',
            triggerRunId: crashed,
          })
          // retry 13: the revival (non-clarify cause — falls INSIDE both windows).
          await seedRun(db, taskId, D, { status: 'pending', rerunCause: 'revival' })

          expect(
            await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef()),
          ).toBeNull()
        }
      })

      test('symmetric pre-bind: self ledger bound→done-no-output + designer queued → no conflict', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const askedBy = await seedRun(db, taskId, D, { status: 'done' })
        const round = await seedSelfRoundAskedBy(db, taskId, askedBy)
        // the self continuation ran and ended in ANOTHER ask (done, no output).
        const selfContinuation = await seedRun(db, taskId, D, {
          status: 'done',
          rerunCause: 'clarify-answer',
        })
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: selfContinuation,
        })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: null,
        })
        await seedRun(db, taskId, D, { status: 'pending', rerunCause: 'cross-clarify-answer' })

        expect(
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef()),
        ).toBeNull()
      })

      test('a question was heard long ago, and the run that hears the answer to a later one fails → no conflict', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const heard = await seedRun(db, taskId, D, {
          status: 'done',
          rerunCause: 'cross-clarify-answer',
          hasOutput: true,
        })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: heard,
        })
        // It follows the node before it, and asks. That question goes to the other node as well, and it follows once more.
        const askedBy = await seedRun(db, taskId, D, {
          status: 'done',
          rerunCause: 'stale-redispatch',
        })
        const round = await seedSelfRoundAskedBy(db, taskId, askedBy)
        const failed = await seedRun(db, taskId, D, {
          status: 'failed',
          rerunCause: 'stale-redispatch',
        })
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: failed,
        })

        expect(
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef()),
        ).toBeNull()
      })

      test('true conflict preserved: dual-queued (∅ vs ∅ anchors) → still rejects', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const askedBy = await seedRun(db, taskId, D, { status: 'done' })
        const round = await seedSelfRoundAskedBy(db, taskId, askedBy)
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: null,
        })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: null,
        })

        let caught: unknown
        try {
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef())
        } catch (e) {
          caught = e
        }
        expect(caught).toBeInstanceOf(ConflictError)
        expect((caught as ConflictError).code).toBe('task-question-borrow-ledger-conflict')
      })

      test('true conflict preserved: disjoint bound anchors ({X} vs {Y}, both un-done) → still rejects', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const askedBy = await seedRun(db, taskId, D, { status: 'done' })
        const f1 = await seedRun(db, taskId, D, {
          status: 'failed',
          rerunCause: 'cross-clarify-answer',
        })
        const f2 = await seedRun(db, taskId, D, { status: 'failed', rerunCause: 'clarify-answer' })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: f1,
        })
        const round = await seedSelfRoundAskedBy(db, taskId, askedBy)
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: f2,
        })

        let caught: unknown
        try {
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef())
        } catch (e) {
          caught = e
        }
        expect(caught).toBeInstanceOf(ConflictError)
        expect((caught as ConflictError).code).toBe('task-question-borrow-ledger-conflict')
      })

      test('mixed ride: designer bound {X} + self bound {X}+queued sibling → anchors intersect, no conflict', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const askedBy = await seedRun(db, taskId, D, { status: 'done' })
        const crashed = await seedRun(db, taskId, D, {
          status: 'failed',
          rerunCause: 'clarify-answer',
        })
        const ccRun = await seedRun(db, taskId, CC, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: ccRun,
          questionId: 'dq1',
          roleKind: 'designer',
          triggerRunId: crashed,
        })
        const round = await seedSelfRoundAskedBy(db, taskId, askedBy)
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq1',
          roleKind: 'self',
          triggerRunId: crashed,
        })
        // a later same-cause sibling still queued — rides the same chain (RFC-133 case 7 semantics).
        await insertEntry(db, taskId, {
          originNodeRunId: round.intermediaryNodeRunId,
          questionId: 'sq2',
          roleKind: 'self',
          triggerRunId: null,
        })
        await seedRun(db, taskId, D, { status: 'pending', rerunCause: 'revival' })

        expect(
          await resolveBorrowForNode(db, taskExecutionParticipants, taskId, D, 0, liveDef()),
        ).toBeNull()
      })
    })
  },
  { databaseCount: 2 },
)
