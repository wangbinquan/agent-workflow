import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { withO2Closure } from './helpers/o2Closure'
// RFC-133 (design/RFC-133-dispatch-queued-run-obligation) — GATE integration for the queued
// 「run 义务」contract. Locks the live QMGP5 deadlock repro (task 01KWFZRQFPZFQQEM8JTCHQMGP5,
// 2026-07-02) red→green plus the guards that must NOT regress:
//
//   1. QMGP5 repro: two successive self rounds each reassign one question to a NEVER-RUN
//      downstream node → the second batch dispatch used to 409 permanently
//      (task-question-node-dispatch-in-flight — the queued round-4 entry could only be consumed
//      by a node that runs AFTER the asking node gets these very answers: circular wait). Now it
//      dispatches: frontier-only mint, queued entries stay queued for the downstream's first run.
//   2. idle target (all top-level runs done) + SAME cause → releases and mints there.
//   3. ALIEN cause queued entry on the mint target → still 409 (Codex design-gate P2 —
//      §5.2.12 one-run-one-cause serialization), details carry the node.
//   4. run obligation (pending rerun on the target) → still 409 (double-mint guard), details
//      carry the blocking run id + status.
//   5. a rerun on a node BEHIND the batch's first one that is still to read its answers (2026-12-27):
//      of the same class it takes the batch's too — it waits for that first node, which waited for this
//      very batch. Of another class only that node's part of the batch waits, and is sent on after it
//      (2026-12-31): before that the batch was refused, or both classes queued up when there was no rerun,
//      and the node could never start again.
//      A person sends everything that is staged at once. What is for a node that still owes a run waits for it, and the
//      rest goes; the batch is refused when nothing is left that can go (2026-12-31).
//   6-8. quick-channel mint guards (clarify self / cross questioner) share the same oracle:
//      a queued SAME-cause entry on a no-obligation home no longer wedges the quick answer; an
//      alien-cause (designer) queued entry still blocks the mint (the unified quick channel
//      seals the answer and PARKS the dispatch — dispatchDeferredReason — instead of the
//      legacy pre-seal reject).

import {
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  workflowFixture,
  type ConsumedEdgeFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import { IN_FLIGHT, sendQuestions } from './helpers/questionTurns'
import { dispatchTaskQuestions } from './helpers/questionUseCases'
import { rejectionOf } from './helpers/rejectionOf'
import { autoDispatchClarifyRound, createClarifyRound } from './helpers/clarifyUseCases'
import { ConflictError } from '../src/platform/errors/domainErrors'
import type { ClarifyQuestion, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

const ulid = monotonicFactory()

const ASKER = 'asker' // self-clarifying upstream agent (QMGP5's agent_m7p3n1)
const DOWN = 'down' // never-run downstream agent (QMGP5's agent_1k2ftd)
const BESIDE = 'beside' // an agent that has nothing to do with the two
const CL = 'cl' // self clarify node
const CC = 'cc' // cross-clarify node (quick-path questioner tests)
const actor = { userId: 'u1', role: 'owner' as const }

/** asker --out--> down (dataflow), plus the self-clarify channel pair on ASKER and a
 *  cross-clarify channel triple on DOWN (channel edges are excluded from the frontier DAG). */
function liveDef(): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: ASKER, kind: 'agent-single', agentName: 'agent-asker' } as WorkflowNode,
    { id: DOWN, kind: 'agent-single', agentName: 'agent-down' } as WorkflowNode,
    { id: BESIDE, kind: 'agent-single', agentName: 'agent-beside' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    { id: CC, kind: 'clarify-cross-agent', title: 'cc' } as WorkflowNode,
  ]
  return {
    $schema_version: 4,
    inputs: [],
    nodes,
    edges: [
      {
        id: 'e_dataflow',
        source: { nodeId: ASKER, portName: 'out' },
        target: { nodeId: DOWN, portName: 'in' },
      },
      {
        id: 'e_ask_cl',
        source: { nodeId: ASKER, portName: '__clarify__' },
        target: { nodeId: CL, portName: 'questions' },
      },
      {
        id: 'e_cl_ask',
        source: { nodeId: CL, portName: 'answers' },
        target: { nodeId: ASKER, portName: '__clarify_response__' },
      },
      {
        id: 'e_down_cc',
        source: { nodeId: DOWN, portName: '__clarify__' },
        target: { nodeId: CC, portName: 'questions' },
      },
      {
        id: 'e_cc_down',
        source: { nodeId: CC, portName: 'to_questioner' },
        target: { nodeId: DOWN, portName: '__clarify_response__' },
      },
      {
        id: 'e_cc_ask',
        source: { nodeId: CC, portName: 'to_designer' },
        target: { nodeId: ASKER, portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  }
}

function mkQ(id: string): ClarifyQuestion {
  return {
    id,
    title: id,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

function ans(qid: string) {
  return {
    questionId: qid,
    selectedOptionIndices: [0],
    selectedOptionLabels: ['A'],
    customText: '',
  }
}

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  const def = liveDef()
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc133',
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
    name: 'rfc133',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc133',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: Date.now(),
  })
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  over: {
    status?: string
    hasOutput?: boolean
    rerunCause?: string
    /** What this run has read. Without it, its node never runs again by itself. */
    reads?: readonly ConsumedEdgeFixture[]
  } = {},
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: (over.status ?? 'done') as 'done',
    retryIndex: 0,
    iteration: 0,
    ...(over.rerunCause ? { rerunCause: over.rerunCause } : {}),
    ...(over.reads ? { consumedEdges: [...over.reads] } : {}),
  })
  if (over.hasOutput) {
    await nodeRunOutputFixture(db, { nodeRunId: id, portName: 'out', content: 'x' })
  }
  return id
}

interface EntrySeed {
  originNodeRunId: string
  questionId: string
  roleKind: 'self' | 'questioner' | 'designer'
  defaultTargetNodeId: string | null
  overrideTargetNodeId?: string | null
  dispatchedAt?: number | null
  triggerRunId?: string | null
  stagedAt?: number | null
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
    defaultTargetNodeId: e.defaultTargetNodeId,
    overrideTargetNodeId: e.overrideTargetNodeId ?? null,
    sealedAt: Date.now(),
    dispatchedAt: e.dispatchedAt ?? null,
    dispatchedBy: e.dispatchedAt ? 'u1' : null,
    triggerRunId: e.triggerRunId ?? null,
    stagedAt: e.stagedAt ?? null,
    stagedBy: e.stagedAt ? 'u1' : null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}

const entryRow = (db: PersistenceDb, id: string) => {
  const { taskQuestions } = tablesOf(db)
  return db.select().from(taskQuestions).where(eq(taskQuestions.id, id))
}
const taskRuns = (db: PersistenceDb, taskId: string) => {
  const { nodeRuns } = tablesOf(db)
  return db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
}

describeEachProvider('RFC-359 rfc133-dispatch-queued-deadlock database behavior', (harness) => {
  describe('RFC-133 dispatch gate — queued entries stop wedging never-run / idle targets', () => {
    test('QMGP5 repro (red→green): second batch with a reassigned entry to a NEVER-RUN downstream dispatches', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      // QMGP5 state: the asker finished each round done-NO-output (it only asked follow-ups);
      // DOWN never ran at all.
      await seedRun(db, taskId, ASKER, { status: 'done' })
      const round4Origin = await seedRun(db, taskId, CL, { status: 'done' })
      const round5Origin = await seedRun(db, taskId, CL, { status: 'done' })
      // Round-4 analog: grid-spec — dispatched, reassigned to DOWN, forever queued (trigger NULL).
      const gridSpec = await insertEntry(db, taskId, {
        originNodeRunId: round4Origin,
        questionId: 'grid-spec',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        overrideTargetNodeId: DOWN,
        dispatchedAt: Date.now() - 1000,
      })
      // Round-5 analog: powerup (reassigned to DOWN too) + one native asker question, both staged.
      const powerup = await insertEntry(db, taskId, {
        originNodeRunId: round5Origin,
        questionId: 'powerup',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        overrideTargetNodeId: DOWN,
        stagedAt: Date.now(),
      })
      const native = await insertEntry(db, taskId, {
        originNodeRunId: round5Origin,
        questionId: 'native',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        stagedAt: Date.now(),
      })

      const result = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [powerup, native],
        actor,
      )

      // Frontier-only mint: ONE clarify-answer rerun on ASKER, NOTHING on DOWN.
      expect(result.reruns.length).toBe(1)
      expect(result.reruns[0]!.targetNodeId).toBe(ASKER)
      expect(result.dispatchedEntryIds.sort()).toEqual([powerup, native].sort())
      const runs = await taskRuns(db, taskId)
      expect(runs.filter((r) => r.nodeId === DOWN).length).toBe(0)
      const minted = runs.find((r) => r.id === result.reruns[0]!.nodeRunId)
      expect(minted?.nodeId).toBe(ASKER)
      expect(minted?.rerunCause).toBe('clarify-answer')
      // Both DOWN-bound entries stay QUEUED (trigger NULL) — DOWN's first natural run binds them.
      expect((await entryRow(db, gridSpec))[0]!.triggerRunId).toBeNull()
      const powerupRow = (await entryRow(db, powerup))[0]!
      expect(powerupRow.dispatchedAt).not.toBeNull()
      expect(powerupRow.triggerRunId).toBeNull()
    })

    test('idle target (all runs done) + SAME cause: a later dispatch to it releases and mints', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      await seedRun(db, taskId, ASKER, { status: 'done', hasOutput: true })
      const origin = await seedRun(db, taskId, CL, { status: 'done' })
      // A previously dispatched entry on ASKER that never got bound (queued) — e.g. its dispatch
      // crashed before the rerun spawned and the rerun was later GC'd... state: dispatched+NULL.
      await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'old-queued',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        dispatchedAt: Date.now() - 1000,
      })
      const fresh = await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'fresh',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        stagedAt: Date.now(),
      })
      const result = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [fresh],
        actor,
      )
      expect(result.reruns.length).toBe(1)
      expect(result.reruns[0]!.targetNodeId).toBe(ASKER)
      expect((await entryRow(db, fresh))[0]!.dispatchedAt).not.toBeNull()
    })

    test('ALIEN-cause queued entry on the mint target still 409s (Codex P2), details carry the node, nothing stamped', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      await seedRun(db, taskId, ASKER, { status: 'done', hasOutput: true })
      const origin = await seedRun(db, taskId, CC, { status: 'done' })
      // A queued DESIGNER (cross-clarify-answer) entry on ASKER…
      await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'designer-queued',
        roleKind: 'designer',
        defaultTargetNodeId: ASKER,
        dispatchedAt: Date.now() - 1000,
      })
      // …must block a SELF (clarify-answer) mint on ASKER even though ASKER has no open run.
      const selfOrigin = await seedRun(db, taskId, CL, { status: 'done' })
      const selfEntry = await insertEntry(db, taskId, {
        originNodeRunId: selfOrigin,
        questionId: 'self-fresh',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        stagedAt: Date.now(),
      })
      const runsBefore = (await taskRuns(db, taskId)).length
      let caught: unknown
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [selfEntry], actor)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ConflictError)
      const err = caught as ConflictError
      expect(err.code).toBe('task-question-node-dispatch-in-flight')
      expect((err.details as { nodeId?: string }).nodeId).toBe(ASKER)
      // Pure cause-serialization block: no open run to point at.
      expect((err.details as { runId?: string }).runId).toBeUndefined()
      // Fail-fast: nothing stamped, nothing minted.
      expect((await entryRow(db, selfEntry))[0]!.dispatchedAt).toBeNull()
      expect((await taskRuns(db, taskId)).length).toBe(runsBefore)
    })

    test('run obligation (pending rerun on the target) still 409s, details carry the blocking run', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      await seedRun(db, taskId, ASKER, { status: 'done' })
      const pendingRun = await seedRun(db, taskId, ASKER, {
        status: 'pending',
        rerunCause: 'clarify-answer',
      })
      const origin = await seedRun(db, taskId, CL, { status: 'done' })
      // The pending rerun belongs to this already-dispatched (still unbound) entry.
      await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'in-flight',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        dispatchedAt: Date.now() - 1000,
      })
      const nextEntry = await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'next',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        stagedAt: Date.now(),
      })
      let caught: unknown
      try {
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [nextEntry], actor)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ConflictError)
      const err = caught as ConflictError
      expect(err.code).toBe('task-question-node-dispatch-in-flight')
      const details = err.details as { nodeId?: string; runId?: string; runStatus?: string }
      expect(details.nodeId).toBe(ASKER)
      expect(details.runId).toBe(pendingRun)
      expect(details.runStatus).toBe('pending')
    })

    // DOWN was sent an answer by itself, while ASKER in front of it still had one to be sent. DOWN's rerun waits for
    // ASKER, and refusing the batch that starts ASKER until that rerun is done left both waiting for good. What counts
    // is whether the rerun has read its answers: until then it takes more. Once it has, what the batch has for DOWN is held
    // back, and ASKER, which need not wait for it, starts all the same. One run takes one class, though: it is held back as
    // well while something of another class is still to be told, with a rerun or without.
    test.each([
      ['has not started', 'pending', 'questioner', 'joined'],
      ['was cut short by a restart, and starts again', 'interrupted', 'questioner', 'joined'],
      ['failed, and starts again', 'failed', 'questioner', 'joined'],
      ['was canceled, and starts again', 'canceled', 'questioner', 'joined'],
      ['is at work: it has been told its answers', 'running', 'questioner', 'held back'],
      ['asks something itself', 'awaiting_human', 'questioner', 'held back'],
      ['waits for a review', 'awaiting_review', 'questioner', 'held back'],
      ['has not started, and is of another class', 'pending', 'designer', 'held back'],
      ['is at work on something of another class', 'running', 'designer', 'held back'],
      ['is still to come: it follows by itself', null, 'questioner', 'joined'],
      ['is still to come, for something of another class', null, 'designer', 'held back'],
    ] as const)(
      "the rerun of a node behind the batch's first one %s",
      async (_, status, roleKind, outcome) => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const producerRunId = await seedRun(db, taskId, ASKER, { hasOutput: true })
        const reads = [{ producerNodeId: ASKER, producerRunId }]
        await seedRun(db, taskId, DOWN, { hasOutput: true, reads })
        const origin = await seedRun(db, taskId, CC, { status: 'done' })
        const rerun =
          status === null
            ? null
            : await seedRun(db, taskId, DOWN, {
                status,
                reads,
                rerunCause:
                  roleKind === 'designer'
                    ? 'cross-clarify-answer'
                    : 'cross-clarify-questioner-rerun',
              })
        await insertEntry(db, taskId, {
          originNodeRunId: origin,
          questionId: 'sent-alone',
          roleKind,
          defaultTargetNodeId: DOWN,
          dispatchedAt: Date.now() - 1000,
          triggerRunId: rerun,
        })
        const before = await insertEntry(db, taskId, {
          originNodeRunId: await seedRun(db, taskId, CL, { status: 'done' }),
          questionId: 'for-the-first-node',
          roleKind: 'self',
          defaultTargetNodeId: ASKER,
          stagedAt: Date.now(),
        })
        const behind = await insertEntry(db, taskId, {
          originNodeRunId: origin,
          questionId: 'for-the-node-behind',
          roleKind: 'questioner',
          defaultTargetNodeId: DOWN,
          stagedAt: Date.now(),
        })
        const sent = await dispatchTaskQuestions(
          db,
          taskExecutionParticipants,
          taskId,
          [before, behind],
          actor,
        ).catch((error: unknown) => error)
        const queued = (await entryRow(db, behind))[0]!
        const later = [{ entryId: behind, homeNodeId: DOWN, reason: expect.stringContaining(DOWN) }]
        expect(sent).toMatchObject({
          reruns: [{ targetNodeId: ASKER }],
          deferred: outcome === 'held back' ? later : [],
        })
        // Its answer queues for the rerun that DOWN has, or will be sent on after that. There is no second one.
        expect(queued).toMatchObject(
          outcome === 'held back'
            ? { dispatchedAt: null, autoDispatchDeferredAt: expect.any(Number) }
            : { dispatchedAt: expect.any(Number), triggerRunId: null },
        )
        const runs = await taskRuns(db, taskId)
        expect(runs.filter((run) => run.nodeId === DOWN)).toHaveLength(rerun === null ? 1 : 2)
      },
    )

    test('the node behind is at work on one class, and waits for another one too: only its part is held back', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const producerRunId = await seedRun(db, taskId, ASKER, { hasOutput: true })
      const reads = [{ producerNodeId: ASKER, producerRunId }]
      await seedRun(db, taskId, DOWN, { hasOutput: true, reads })
      const rerunCause = 'cross-clarify-questioner-rerun'
      const atWork = await seedRun(db, taskId, DOWN, { status: 'running', reads, rerunCause })
      const origin = await seedRun(db, taskId, CC, { status: 'done' })
      const forDown = { originNodeRunId: origin, defaultTargetNodeId: DOWN }
      const dispatchedAt = Date.now() - 1000
      await insertEntry(db, taskId, {
        ...forDown,
        questionId: 'is-being-answered',
        roleKind: 'questioner',
        dispatchedAt,
        triggerRunId: atWork,
      })
      await insertEntry(db, taskId, {
        ...forDown,
        questionId: 'of-another-class',
        roleKind: 'designer',
        dispatchedAt,
      })
      const behind = await insertEntry(db, taskId, {
        ...forDown,
        questionId: 'for-the-node-behind',
        roleKind: 'questioner',
        stagedAt: Date.now(),
      })
      const before = await insertEntry(db, taskId, {
        originNodeRunId: await seedRun(db, taskId, CL, { status: 'done' }),
        questionId: 'for-the-first-node',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        stagedAt: Date.now(),
      })
      expect(
        await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [before, behind], actor),
      ).toMatchObject({ reruns: [{ targetNodeId: ASKER }], deferred: [{ entryId: behind }] })
    })

    // ASKER has a rerun that is still to come. DOWN is at work on one question, and was sent another one, of another class.
    // Now there is one question more for each of them, and one for BESIDE.
    describe('a person sends everything that is staged', () => {
      const staged = async (db: PersistenceDb, taskId: string, hasDownRun = true) => {
        await seedTask(db, taskId)
        const producerRunId = await seedRun(db, taskId, ASKER, { hasOutput: true })
        const reads = [{ producerNodeId: ASKER, producerRunId }]
        await seedRun(db, taskId, BESIDE, { hasOutput: true })
        const rerun = await seedRun(db, taskId, ASKER, {
          status: 'pending',
          rerunCause: 'clarify-answer',
        })
        const origin = await seedRun(db, taskId, CL, { status: 'done' })
        const another = await seedRun(db, taskId, CC, { status: 'done' })
        const dispatchedAt = Date.now() - 1000
        if (hasDownRun)
          await insertEntry(db, taskId, {
            originNodeRunId: another,
            questionId: 'is-being-answered',
            roleKind: 'questioner',
            defaultTargetNodeId: DOWN,
            dispatchedAt,
            triggerRunId: await seedRun(db, taskId, DOWN, {
              status: 'running',
              reads,
              rerunCause: 'cross-clarify-questioner-rerun',
            }),
          })
        await insertEntry(db, taskId, {
          originNodeRunId: origin,
          questionId: 'sent-to-asker',
          roleKind: 'self',
          defaultTargetNodeId: ASKER,
          dispatchedAt,
          triggerRunId: rerun,
        })
        await insertEntry(db, taskId, {
          originNodeRunId: another,
          questionId: 'sent-to-down',
          roleKind: 'designer',
          defaultTargetNodeId: DOWN,
          dispatchedAt,
        })
        const entry = (questionId: string, defaultTargetNodeId: string) =>
          insertEntry(db, taskId, {
            originNodeRunId: questionId === 'for-asker' ? origin : another,
            questionId,
            roleKind: questionId === 'for-asker' ? 'self' : 'questioner',
            defaultTargetNodeId,
            stagedAt: Date.now(),
          })
        return {
          forAsker: await entry('for-asker', ASKER),
          forDown: await entry('for-down', DOWN),
          forBeside: await entry('for-beside', BESIDE),
          rerun,
        }
      }
      const marks = async (db: PersistenceDb, id: string) => {
        const { dispatchedAt, autoDispatchDeferredAt } = (await entryRow(db, id))[0]!
        return { isSent: dispatchedAt !== null, isHeldBack: autoDispatchDeferredAt !== null }
      }

      test('two of the nodes still owe a run: what is for them is held back, and the rest goes', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        const { forAsker, forDown, forBeside } = await staged(db, taskId)
        const sent = await sendQuestions(db, taskId, [forAsker, forDown, forBeside])
        expect(sent).toMatchObject({
          dispatchedEntryIds: [forBeside],
          reruns: [{ targetNodeId: BESIDE, entryIds: [forBeside] }],
          deferred: [
            { entryId: forAsker, homeNodeId: ASKER, reason: expect.stringContaining(ASKER) },
            { entryId: forDown, homeNodeId: DOWN, reason: expect.stringContaining(DOWN) },
          ],
        })
        for (const id of [forAsker, forDown])
          expect(await marks(db, id)).toEqual({ isSent: false, isHeldBack: true })
      })

      test('with nothing else to send it is refused while the task is driven, and names the first of them', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        const { forAsker, forDown, rerun } = await staged(db, taskId)
        expect(
          await rejectionOf(sendQuestions(db, taskId, [forDown, forAsker], () => true)),
        ).toMatchObject({
          ...IN_FLIGHT,
          details: { nodeId: ASKER, runId: rerun, runStatus: 'pending' },
        })
        for (const id of [forAsker, forDown])
          expect(await marks(db, id)).toEqual({ isSent: false, isHeldBack: false })
      })

      // Refused as a whole until 2026-12-31: DOWN has no run to start from, and cannot be sent anything without ASKER.
      test('what it has for the node behind the first waits as well, and the rest goes', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        const { forAsker, forBeside } = await staged(db, taskId, false)
        const first = await insertEntry(db, taskId, {
          originNodeRunId: await seedRun(db, taskId, CC, { status: 'done' }),
          questionId: 'for-its-first-run',
          roleKind: 'designer',
          defaultTargetNodeId: DOWN,
          stagedAt: Date.now(),
        })
        expect(await sendQuestions(db, taskId, [forAsker, first, forBeside])).toMatchObject({
          dispatchedEntryIds: [forBeside],
          deferred: [
            { entryId: forAsker, homeNodeId: ASKER },
            {
              entryId: first,
              homeNodeId: DOWN,
              reason: expect.stringContaining(
                `'${DOWN}' has never run, and starts behind '${ASKER}'`,
              ),
            },
          ],
        })
        for (const id of [forAsker, first])
          expect(await marks(db, id)).toEqual({ isSent: false, isHeldBack: true })
      })

      // Nothing sends the rest on by itself where members take turns. The scheduler sends on what was held back before.
      test('what goes without a person goes together or not at all', async () => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        const { forAsker, forBeside } = await staged(db, taskId)
        const batch = [forAsker, forBeside]
        expect(
          await rejectionOf(
            dispatchTaskQuestions(db, taskExecutionParticipants, taskId, batch, actor),
          ),
        ).toMatchObject(IN_FLIGHT)
        for (const id of batch)
          expect(await marks(db, id)).toEqual({ isSent: false, isHeldBack: false })
      })
    })
  })

  describe('RFC-133 quick-channel mint guards — same-cause queued entry no longer wedges the submit', () => {
    test('clarify self quick-finalize: queued SAME-cause entry on a no-obligation home → submit succeeds and mints', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      // QMGP5-style: the asking run is DONE (it finished by asking); no other ASKER runs.
      const askRun = await seedRun(db, taskId, ASKER, { status: 'done' })
      const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId,
          askingNodeId: ASKER,
          askingNodeRunId: askRun,
          askingShardKey: null,
          intermediaryNodeId: CL,
          iteration: 0,
          questions: [mkQ('q1')],
        }),
      )
      // Another round's SELF entry on home ASKER: dispatched but never bound (queued).
      const otherOrigin = await seedRun(db, taskId, CL, { status: 'done' })
      await insertEntry(db, taskId, {
        originNodeRunId: otherOrigin,
        questionId: 'queued-self',
        roleKind: 'self',
        defaultTargetNodeId: ASKER,
        dispatchedAt: Date.now() - 1000,
      })
      const ret = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      expect(ret).toBeDefined()
      // The clarify-answer continuation WAS minted on the home (not parked).
      expect(ret.dispatchDeferredReason).toBeUndefined()
      const conts = (await taskRuns(db, taskId)).filter(
        (r) => r.nodeId === ASKER && r.rerunCause === 'clarify-answer',
      )
      expect(conts.length).toBe(1)
    })

    test('clarify self quick-finalize: queued ALIEN-cause (designer) entry on the home still blocks the mint (parked, no rerun)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const askRun = await seedRun(db, taskId, ASKER, { status: 'done' })
      const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId,
          askingNodeId: ASKER,
          askingNodeRunId: askRun,
          askingShardKey: null,
          intermediaryNodeId: CL,
          iteration: 0,
          questions: [mkQ('q1')],
        }),
      )
      const ccOrigin = await seedRun(db, taskId, CC, { status: 'done' })
      await insertEntry(db, taskId, {
        originNodeRunId: ccOrigin,
        questionId: 'queued-designer',
        roleKind: 'designer',
        defaultTargetNodeId: ASKER,
        dispatchedAt: Date.now() - 1000,
      })
      const runsBefore = (await taskRuns(db, taskId)).length
      // RFC-132 unified quick channel: the alien-cause gate fires AFTER the seal committed, so the
      // answer is saved + the dispatch WAITS in the queue (dispatchDeferredReason) instead of the legacy
      // pre-seal ConflictError — the mint is still blocked: no rerun, no new node_run.
      const ret = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      expect(ret.dispatchDeferredReason).toBe('task-question-node-dispatch-in-flight')
      expect(ret.dispatch.reruns).toHaveLength(0)
      expect((await taskRuns(db, taskId)).length).toBe(runsBefore)
    })

    test('cross questioner submit: queued SAME-cause questioner entry on the questioner home → cascade rerun mints', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      // designer (feedback consumer) has a prior done draft; questioner home DOWN asked and is done.
      await seedRun(db, taskId, ASKER, { status: 'done', hasOutput: true })
      const qRun = await seedRun(db, taskId, DOWN, { status: 'done' })
      const { intermediaryNodeRunId: crossClarifyNodeRunId } = await createClarifyRound(
        withO2Closure({
          kind: 'cross',
          db,
          taskId,
          intermediaryNodeId: CC,
          askingNodeId: DOWN,
          askingNodeRunId: qRun,
          targetConsumerNodeId: ASKER,
          loopIter: 0,
          questions: [mkQ('q1')],
        }),
      )
      // Another round's QUESTIONER entry on home DOWN: dispatched, queued.
      const otherOrigin = await seedRun(db, taskId, CC, { status: 'done' })
      await insertEntry(db, taskId, {
        originNodeRunId: otherOrigin,
        questionId: 'queued-questioner',
        roleKind: 'questioner',
        defaultTargetNodeId: DOWN,
        dispatchedAt: Date.now() - 1000,
      })
      // cross answer + continue → mints the questioner cascade rerun on DOWN (RFC-162: scope deleted).
      const ret = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossClarifyNodeRunId,
        answers: [ans('q1')],
        directive: 'continue',
        actor,
      })
      expect(ret).toBeDefined()
      const qReruns = (await taskRuns(db, taskId)).filter(
        (r) => r.nodeId === DOWN && r.rerunCause === 'cross-clarify-questioner-rerun',
      )
      expect(qReruns.length).toBe(1)
    })
  })
})

// Source-level guard (test-with-every-change 兜底): the two dispatch gates must keep passing the
// batch's mint causes into the shared oracle — silently dropping the argument would resurrect the
// alien-cause collapse without failing any type check (the param is optional on the oracle).
test('source lock: taskQuestionDispatch threads mintCauseByTarget into BOTH gate call sites', async () => {
  const src = await Bun.file(
    fileURLToPath(
      new URL(
        // RFC-689: the question dispatch moved to collaboration's application layer.
        '../src/modules/collaboration/application/questions/questionDispatch.ts',
        import.meta.url,
      ),
    ),
  ).text()
  const matches = src.match(/mintCauseByTarget/g) ?? []
  expect(matches.length).toBeGreaterThanOrEqual(4) // decl + findWhatWasSentBefore + in-tx recheck + param
})
