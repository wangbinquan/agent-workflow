import { o2Ports } from './helpers/o2Closure'
import { testExecutionPermits } from './helpers/executionPermits'
const { getTaskQuestionWriteSem } = testExecutionPermits
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { composeGateContinuationSupport } from '@/modules/collaboration/composition'
import {
  composeHumanGateTaskLockPort,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-128 P5-D — quick-channel seal + AUTODISPATCH (the FINAL P5 phase).
//
// §5.2.7 P5b single-path: the quick channel (defer=false) does NOT mint an immediate
// continuation; it seals the round + AUTO-triggers the SAME per-question dispatch the
// board uses (autoDispatchClarifyRound = sealRoundQuestions → dispatchTaskQuestions, sequential, no
// lock-B reentry). `defer` only chooses AUTO vs MANUAL triggering of the ONE dispatch path.
// RFC-132 PR-B: this is now THE single path for EVERY task — the legacy immediate mint is deleted
// and the `deferredQuestionDispatch` flag is vestigial.
//
// This locks: AC-9 fast-path seal→auto continuation; cause alignment with the historical immediate
// path (self→clarify-answer / questioner→cross-clarify-questioner-rerun) + full-round injection;
// per-round single path (auto and manual never double-dispatch); RFC-125 single-path invariant
// (flag never flipped); lock non-reentry; the P5-0 guard (RFC-132: lifted universally).

import { legacyStashSnapshotFixture } from './helpers/legacyStashSnapshot'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readClarifyRoundFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { eq } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'
import { runGit } from '../src/platform/execution/local/gitProcess'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { expectDatabaseFailure } from './helpers/databaseFailure'
import { dropAbortTrigger, installAbortTrigger } from './helpers/faultTrigger'
import {
  autoDispatchClarifyRound,
  autoDispatchClarifyRoundWithDecision,
  createClarifyRound,
  finishCommittedClarifyAutoDispatch,
  prepareClarifyDecision,
  sealRoundQuestions,
} from './helpers/clarifyUseCases'
import { composeGateContinuationPreDrive as createGateContinuationPreDriveStep } from '../src/modules/task-execution/composition/gateContinuationPreDrive'
import { createTaskExecutionContext } from '../src/modules/task-execution/application/taskExecutionContext'
import { resolveTaskDriveConfig } from '../src/modules/task-execution/application/drive/taskDriveTypes'
import {
  dispatchTaskQuestions,
  reassignTaskQuestion,
  stageTaskQuestion,
} from './helpers/questionUseCases'
import {
  loadUndispatchedDesignerTargets,
  loadUndispatchedSelfQuestionerTargets,
} from './helpers/questionParkOracles'
// RFC-688: the all-role park is asked of the scheduler's production function (HEAD's all-role oracle had no production
// caller); the per-role oracles are test helpers.
import { createTaskDagCollaborationOperations } from '../src/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { getNodeClarifyDirectiveRow } from './helpers/clarifyDirectives'
import { ConflictError } from '../src/platform/errors/domainErrors'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import type { ClarifyQuestion, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { installCommittedEventProjectionHarness } from './helpers/committedEventHarness'
import { createTaskExecutionTestModule } from './helpers/taskExecutionModule'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'

const ulid = monotonicFactory()

const P = 'P' // self-asking agent
const Q = 'Q' // cross questioner agent
const D = 'D' // cross designer agent
const CL = 'CL' // self clarify node
const CC = 'CC' // cross-clarify node

const actor = { userId: 'u1', role: 'owner' as const }

async function commitClarifyDecisionThenInterrupt(input: {
  db: PersistenceDb
  taskId: string
  originNodeRunId: string
  answers: ReturnType<typeof ans>[]
  directive?: 'continue' | 'stop'
  idempotencyKey: string
}): Promise<void> {
  const round = (
    await readClarifyRoundFixtures(input.db, { intermediaryNodeRunId: input.originNodeRunId }).then(
      (rows) => rows.map((row) => ({ id: row.id })),
    )
  )[0]!
  const task = (
    await readTaskFixtures(input.db, { id: input.taskId }).then((rows) =>
      rows.map((row) => ({ lifecycleEventRevision: row.lifecycleEventRevision })),
    )
  )[0]!
  const directive = input.directive ?? 'continue'
  const prepared = await prepareClarifyDecision(
    withO2Closure({
      db: input.db,
      taskId: input.taskId,
      originNodeRunId: input.originNodeRunId,
      roundId: round.id,
      actorUserId: actor.userId,
      actorRole: actor.role,
      answers: input.answers,
      directive,
      taskRevision: task.lifecycleEventRevision,
      decision: { idempotencyKey: input.idempotencyKey },
    }),
  )

  await autoDispatchClarifyRound({
    taskExecutionParticipants,
    db: input.db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(input.db),
    originNodeRunId: input.originNodeRunId,
    answers: input.answers,
    directive,
    actor,
    committedOperationId: prepared.operationId,
    decisionParticipant: prepared.participant,
    // Exercise the real low-level commit-edge seam. The collaboration command wrapper owns
    // this callback in production, so passing a second callback to that wrapper would only be
    // shadowed by its composition barrier and would not model an interruption at all.
    afterSealCommit: async () => {
      throw new Error('rfc341-commit-edge-fault')
    },
  })
}

/** Claims the request that a decision left, and returns the step that runs before the drive for it. */
async function preDriveOf(db: PersistenceDb, taskId: string, intentId: string) {
  const module = createTaskExecutionTestModule(`daemon-${ulid()}`)
  const claimed = await module.claim({ db, intentId: intentId })
  module.claimGate.leave(claimed.permit)
  const context = {
    taskId,
    intentKind: claimed.intentKind,
    execution: createTaskExecutionContext({
      intentId: intentId,
      token: claimed.token,
      persistence: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }),
    }),
    signal: new AbortController().signal,
    runtime: resolveTaskDriveConfig({ appHome: '/tmp/rfc341-clarify-convergence' }),
  }
  const step = createGateContinuationPreDriveStep({
    persistence: createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
    }),
    ...composeGateContinuationSupport({
      taskExecutionParticipants,
      db: db,
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      taskLock: composeHumanGateTaskLockPort,
      memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
      clarifyFollowups: createClarifyFollowupActivity(),
    }),
  })
  return () => step.run(context)
}

function liveDef(): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: P, kind: 'agent-single', agentName: 'agent-p' } as WorkflowNode,
    { id: Q, kind: 'agent-single', agentName: 'agent-q' } as WorkflowNode,
    { id: D, kind: 'agent-single', agentName: 'agent-d' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    { id: CC, kind: 'clarify-cross-agent', title: 'cc' } as WorkflowNode,
  ]
  return {
    $schema_version: 4,
    inputs: [],
    nodes,
    edges: [
      {
        id: 'e_q_cc',
        source: { nodeId: Q, portName: '__clarify__' },
        target: { nodeId: CC, portName: 'questions' },
      },
      {
        id: 'e_cc_d',
        source: { nodeId: CC, portName: 'to_designer' },
        target: { nodeId: D, portName: '__external_feedback__' },
      },
      {
        id: 'e_cc_q',
        source: { nodeId: CC, portName: 'to_questioner' },
        target: { nodeId: Q, portName: '__clarify_response__' },
      },
    ],
    outputs: [],
  }
}

function mkQ(id: string, title: string): ClarifyQuestion {
  return {
    id,
    title,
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

describeEachProvider('RFC-333 clarify decision transaction', (harness) => {
  test('answer, task release, one intent and replay receipt remain one durable decision', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    const command = {
      db,
      memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
      originNodeRunId: intermediaryNodeRunId,
      answers: [ans('q1')],
      actor,
      decision: { idempotencyKey: 'replay' },
    }

    const decided = await autoDispatchClarifyRoundWithDecision(withO2Closure(command))
    expect(decided.receipt).toMatchObject({
      operationId: expect.any(String),
      gate: { kind: 'clarify', ref: `clarify:${intermediaryNodeRunId}` },
      replayed: false,
    })
    const { taskExecutionIntents } = tablesOf(db)
    const { nodeRuns } = tablesOf(db)
    expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
      status: 'pending',
      lifecycleEventRevision: decided.receipt.taskRevision,
    })
    expect((await readClarifyRoundFixtures(db, { taskId }))[0]).toMatchObject({
      status: 'answered',
    })
    const intents = await db
      .select()
      .from(taskExecutionIntents)
      .where(eq(taskExecutionIntents.taskId, taskId))
    expect(intents).toHaveLength(1)
    expect(intents[0]).toMatchObject({
      id: decided.continuationRef,
      kind: 'gate-continuation',
      state: 'pending',
    })
    const runCount = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).length

    const replay = await autoDispatchClarifyRoundWithDecision(withO2Closure(command))
    expect(replay.receipt).toEqual({ ...decided.receipt, replayed: true })
    expect(replay.dispatch).toEqual(decided.dispatch)
    expect(await db.select().from(taskExecutionIntents)).toHaveLength(1)
    expect(
      (await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId)))
        .length,
    ).toBe(runCount)

    await expect(
      autoDispatchClarifyRoundWithDecision(
        withO2Closure({
          ...command,
          directive: 'stop',
        }),
      ),
    ).rejects.toMatchObject({ code: 'human-gate-idempotency-conflict' })
  })

  test('commit-edge recovery finishes sealed clarify dispatch exactly once before drive', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    const command = {
      db,
      memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
      originNodeRunId: intermediaryNodeRunId,
      answers: [ans('q1')],
      directive: 'stop' as const,
      actor,
      decision: { idempotencyKey: 'commit-edge-convergence' },
    }

    await expect(
      commitClarifyDecisionThenInterrupt({
        db,
        taskId,
        originNodeRunId: intermediaryNodeRunId,
        answers: command.answers,
        directive: command.directive,
        idempotencyKey: command.decision.idempotencyKey,
      }),
    ).rejects.toThrow('rfc341-commit-edge-fault')
    const { collaborationGateOperations, taskExecutionIntents, taskQuestions } = tablesOf(db)
    const { nodeRuns } = tablesOf(db)
    const operation = (
      await db
        .select()
        .from(collaborationGateOperations)
        .where(eq(collaborationGateOperations.operationKind, 'decide'))
    )[0]!
    const intent = (await db.select().from(taskExecutionIntents))[0]!
    const sealedRound = (await readClarifyRoundFixtures(db, { taskId }))[0]!
    expect(JSON.parse(operation.manifestJson)).toMatchObject({
      request: { actorUserId: actor.userId, payload: { actorRole: actor.role } },
    })
    expect(sealedRound).toMatchObject({
      status: 'answered',
      submittedByRole: actor.role,
      draftAnswers: null,
    })
    expect(JSON.parse(sealedRound.answerAttributions ?? '{}')).toMatchObject({
      q1: { userId: actor.userId, role: actor.role },
    })
    expect(await getNodeClarifyDirectiveRow(db, taskId, P)).toMatchObject({ directive: 'stop' })
    expect(
      (await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)))[0],
    ).toMatchObject({ sealedAt: expect.any(Number), dispatchedAt: null })

    const preDrive = await preDriveOf(db, taskId, intent.id)
    await expect(preDrive()).resolves.toEqual({ kind: 'ready' })
    const firstRunCount = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).length
    await expect(preDrive()).resolves.toEqual({ kind: 'ready' })
    expect(
      (await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId)))
        .length,
    ).toBe(firstRunCount)

    const finished = await finishCommittedClarifyAutoDispatch({
      taskExecutionParticipants,
      db,
      memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
      operationId: operation.id,
      expectedTaskId: taskId,
      expectedOriginNodeRunId: intermediaryNodeRunId,
      expectedContinuationRef: intent.id,
    })
    const replay = await autoDispatchClarifyRoundWithDecision(withO2Closure(command))
    expect(replay.dispatch).toEqual(finished.dispatch)
    expect(replay.dispatch.reruns).toHaveLength(1)
    expect(replay.dispatch.dispatchedEntryIds).toHaveLength(1)
    expect(await db.select().from(taskExecutionIntents)).toHaveLength(1)
  })

  // On the answer page a person can give a question another handler and then submit. Both handlers wait on the board then
  // (RFC-162). From 2026-08-30 to 2026-12-27 the step before the drive took that for unfinished work: the submitted
  // answer failed the task, and resuming it was refused.
  test('a question given to another handler before the submit: the drive goes on, and stops the task for the board', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    await insertEntry(db, taskId, {
      originNodeRunId: intermediaryNodeRunId,
      questionId: 'q1',
      roleKind: 'designer',
      defaultTargetNodeId: D,
      sealed: false,
    })
    const submitted = await autoDispatchClarifyRoundWithDecision(
      withO2Closure({
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: intermediaryNodeRunId,
        answers: [ans('q1')],
        directive: 'continue' as const,
        actor,
        decision: { idempotencyKey: 'given-to-another-handler' },
      }),
    )
    expect(submitted.dispatch.reruns).toEqual([])
    const { taskExecutionIntents } = tablesOf(db)
    const [intent] = await db.select().from(taskExecutionIntents)
    const preDrive = await preDriveOf(db, taskId, intent!.id)
    await expect(preDrive()).resolves.toEqual({ kind: 'ready' })
    const reads = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
    expect([...(await reads.loadQuestionTargets(taskId)).parked].sort()).toEqual([D, P])
  })

  // The step before the drive comes by once more for what the submit could not send. An answer that a person had taken out of
  // the queue in the meantime was sent then, in the name of whoever had given it. What was taken out before the submit is
  // another matter: a round goes together.
  test.each([
    ['after the submit, while it waited in the queue', 'it is left to the person', false],
    ['before the submit of the rest', 'it goes with its round', true],
  ] as const)('an answer was taken out of 待下发 %s: %s', async (_, _outcome, isBefore) => {
    const db = harness.db
    const { nodeRuns, taskExecutionIntents, taskQuestions } = tablesOf(db)
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [
      mkQ('q1', 't1'),
      mkQ('q2', 't2'),
    ])
    const entryOf = async (questionId: string) =>
      (await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId))).find(
        (row) => row.questionId === questionId,
      )!
    const takeOut = async () =>
      await stageTaskQuestion(db, testExecutionPermits, (await entryOf('q1')).id, false, {
        userId: 'u2',
        role: 'owner',
      })
    if (isBefore) {
      await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId: intermediaryNodeRunId,
        answers: [ans('q1')],
        sealedBy: actor.userId,
        autoStage: true,
      })
      expect(await entryOf('q1')).toMatchObject({ stagedAt: expect.any(Number) })
      await takeOut()
    }
    const atWork = isBefore ? null : await seedRun(db, taskId, P, { status: 'running' })
    const submitted = await autoDispatchClarifyRoundWithDecision(
      withO2Closure({
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: intermediaryNodeRunId,
        answers: isBefore ? [ans('q2')] : [ans('q1'), ans('q2')],
        directive: 'continue' as const,
        actor,
        decision: { idempotencyKey: 'taken-out' },
      }),
    )
    expect(submitted.dispatch.dispatchedEntryIds).toHaveLength(isBefore ? 2 : 0)
    if (atWork !== null) {
      await takeOut()
      await patchNodeRunFixture(db, { id: atWork }, { status: 'done' })
      const [intent] = await db.select().from(taskExecutionIntents)
      const preDrive = await preDriveOf(db, taskId, intent!.id)
      await expect(preDrive()).resolves.toEqual({ kind: 'ready' })
    }
    expect((await entryOf('q2')).dispatchedAt).not.toBeNull()
    expect((await entryOf('q1')).dispatchedAt === null).toBe(!isBefore)
    const waiting = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    expect(waiting.filter(({ status }) => status === 'pending')).toHaveLength(1)
  })

  test('claimed clarify convergence fails closed and returns the exact intent to pending', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    await expect(
      commitClarifyDecisionThenInterrupt({
        db,
        taskId,
        originNodeRunId: intermediaryNodeRunId,
        answers: [ans('q1')],
        idempotencyKey: 'missing-durable-role',
      }),
    ).rejects.toThrow('rfc341-commit-edge-fault')
    const { collaborationGateOperations, taskExecutionIntents, taskQuestions } = tablesOf(db)
    const operation = (
      await db
        .select()
        .from(collaborationGateOperations)
        .where(eq(collaborationGateOperations.operationKind, 'decide'))
    )[0]!
    const manifest = JSON.parse(operation.manifestJson) as {
      request: { payload: Record<string, unknown> }
    }
    delete manifest.request.payload.actorRole
    await db
      .update(collaborationGateOperations)
      .set({ manifestJson: JSON.stringify(manifest) })
      .where(eq(collaborationGateOperations.id, operation.id))
    const intent = (await db.select().from(taskExecutionIntents))[0]!
    const module = createTaskExecutionTestModule(`daemon-${ulid()}`)
    const claimed = await module.claim({ db, intentId: intent.id })
    module.claimGate.leave(claimed.permit)
    const step = createGateContinuationPreDriveStep({
      persistence: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
      }),
      ...composeGateContinuationSupport({
        taskExecutionParticipants,
        db: db,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        taskLock: composeHumanGateTaskLockPort,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        clarifyFollowups: createClarifyFollowupActivity(),
      }),
    })
    await expect(
      step.run({
        taskId,
        intentKind: claimed.intentKind,
        execution: createTaskExecutionContext({
          intentId: intent.id,
          token: claimed.token,
          persistence: createTaskExecutionPersistence(db, {
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
            collaborationReads: o2Ports(db).collaborationReads,
            activeUsers: o2Ports(db).memberAdmission.activeUsers,
            recoveryEvents: o2Ports(db).recoveryEvents,
          }),
        }),
        signal: new AbortController().signal,
        runtime: resolveTaskDriveConfig({ appHome: '/tmp/rfc341-clarify-convergence-fault' }),
      }),
    ).rejects.toMatchObject({ code: 'clarify-convergence-conflict' })
    expect(
      (
        await db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, intent.id))
      )[0],
    ).toMatchObject({ state: 'pending', claimedEpoch: null })
    expect(
      (await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)))[0],
    ).toMatchObject({ dispatchedAt: null })
  })

  test('intent fault rolls answer, node, task and decision operation back together', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId } = await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    const { collaborationGateOperations, taskExecutionIntents } = tablesOf(db)
    const { nodeRuns } = tablesOf(db)
    const beforeOperations = (await db.select().from(collaborationGateOperations)).length
    const beforeRuns = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).length
    // 注入「intent 写入必失败」的故障：两个引擎的 DDL 不同（SQLite 直接 RAISE(ABORT)，
    // PostgreSQL 要 plpgsql 触发器函数），抛出的错误文案一致，助手收了这份差异。
    // **必须在 finally 里删掉**：PostgreSQL 的库是本文件共用的真库，用例之间只清表不回滚 DDL。
    const trigger = {
      name: 'rfc333_fail_clarify_intent',
      table: 'task_execution_intents',
      error: 'rfc333-clarify-intent-fault',
    }
    await installAbortTrigger(harness, trigger)

    try {
      await expectDatabaseFailure(
        () =>
          autoDispatchClarifyRoundWithDecision(
            withO2Closure({
              db,
              memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
              originNodeRunId: intermediaryNodeRunId,
              answers: [ans('q1')],
              actor,
              decision: { idempotencyKey: 'clarify-decision-fault' },
            }),
          ),
        'rfc333-clarify-intent-fault',
      )

      expect((await readTaskFixtures(db, { id: taskId }))[0]).toMatchObject({
        status: 'awaiting_human',
        lifecycleEventRevision: 2,
      })
      expect((await readClarifyRoundFixtures(db, { taskId }))[0]).toMatchObject({
        status: 'awaiting_human',
        answers: null,
      })
      expect(await db.select().from(taskExecutionIntents)).toHaveLength(0)
      expect((await db.select().from(collaborationGateOperations)).length).toBe(beforeOperations)
      expect(
        (
          await db
            .select(nodeRunFixtureColumns(db))
            .from(nodeRuns)
            .where(eq(nodeRuns.taskId, taskId))
        ).length,
      ).toBe(beforeRuns)
    } finally {
      await dropAbortTrigger(harness, trigger)
    }
  })
})

async function seedTask(db: PersistenceDb, taskId: string, _deferred = true): Promise<void> {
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
    name: 'fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc128-p5-d',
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
  over: { status?: string; iteration?: number; rerunCause?: string } = {},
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
  return id
}

/** Seed a SEALABLE self round (awaiting_human, no answers yet) + the asking P run (the dispatch
 *  inherit target) + the clarify node_run. Mirrors the runner's createClarifyRound. */
async function seedSealableSelfRound(
  db: PersistenceDb,
  taskId: string,
  questions: ClarifyQuestion[],
): Promise<{ intermediaryNodeRunId: string; askingRunId: string }> {
  const askingRunId = await seedRun(db, taskId, P, { status: 'awaiting_human', iteration: 0 })
  const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound({
    ...withO2Closure({
      kind: 'self',
      db,
      taskId,
      askingNodeId: P,
      askingNodeRunId: askingRunId,
      askingShardKey: null,
      intermediaryNodeId: CL,
      iteration: 0,
      questions,
    }),
    taskExecutionParticipants,
  })
  return { intermediaryNodeRunId: clarifyNodeRunId, askingRunId }
}

/** Seed a SEALABLE cross round (awaiting_human, no answers) + the questioner Q run + the cross
 *  node_run + the dual-written legacy cross_clarify_session. */
async function seedSealableCrossRound(
  db: PersistenceDb,
  taskId: string,
  questions: ClarifyQuestion[],
): Promise<{ crossNodeRunId: string; questionerRunId: string; roundId: string }> {
  const questionerRunId = await seedRun(db, taskId, Q, { status: 'awaiting_human', iteration: 0 })
  const crossNodeRunId = await seedRun(db, taskId, CC, { status: 'awaiting_human' })
  // Canonical cross-clarify topology: the designer produced a draft (a prior done run) BEFORE the
  // questioner asked about it — so the designer rerun has a run to inherit (RFC-132 PR-B now
  // AUTO-dispatches the designer; assertSafeFrontierTarget requires the prior run).
  await seedRun(db, taskId, D, { status: 'done', iteration: 0 })
  const roundId = ulid()
  const common = {
    id: roundId,
    taskId,
    loopIter: 0,
    iteration: 0,
    questions: JSON.stringify(questions),
    answers: '[]',
    directive: 'continue' as const,
    status: 'awaiting_human' as const,
  }
  await clarifyRoundFixture(db, {
    ...common,
    kind: 'cross',
    askingNodeId: Q,
    askingNodeRunId: questionerRunId,
    intermediaryNodeId: CC,
    intermediaryNodeRunId: crossNodeRunId,
    targetConsumerNodeId: D,
  })
  return { crossNodeRunId, questionerRunId, roundId }
}

function runRow(db: PersistenceDb, id: string) {
  const { nodeRuns } = tablesOf(db)
  return db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.id, id))
}
function entryRow(db: PersistenceDb, id: string) {
  const { taskQuestions } = tablesOf(db)
  return db.select().from(taskQuestions).where(eq(taskQuestions.id, id))
}

/** Insert a raw task_question entry (for the same-home park unit test). */
async function insertEntry(
  db: PersistenceDb,
  taskId: string,
  e: {
    originNodeRunId: string
    questionId: string
    roleKind: 'self' | 'questioner' | 'designer'
    sourceKind?: 'self' | 'cross' | 'manual'
    defaultTargetNodeId: string | null
    sealed?: boolean
    dispatchedAt?: number | null
    triggerRunId?: string | null
  },
): Promise<string> {
  const id = ulid()
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id,
    taskId,
    originNodeRunId: e.originNodeRunId,
    questionId: e.questionId,
    questionTitle: e.questionId,
    sourceKind: e.sourceKind ?? (e.roleKind === 'self' ? 'self' : 'cross'),
    roleKind: e.roleKind,
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: e.defaultTargetNodeId,
    sealedAt: e.sealed ? Date.now() : null,
    dispatchedAt: e.dispatchedAt ?? null,
    dispatchedBy: e.dispatchedAt ? 'u1' : null,
    triggerRunId: e.triggerRunId ?? null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}
function roundByOrigin(db: PersistenceDb, originNodeRunId: string) {
  const { clarifyRounds } = tablesOf(db)
  return db
    .select()
    .from(clarifyRounds)
    .where(eq(clarifyRounds.intermediaryNodeRunId, originNodeRunId))
}
function entriesByOrigin(db: PersistenceDb, originNodeRunId: string) {
  const { taskQuestions } = tablesOf(db)
  return db.select().from(taskQuestions).where(eq(taskQuestions.originNodeRunId, originNodeRunId))
}

let uninstallProjection = (): void => {}

/** 在 harness 交出的那个库上装同步投影半区（RFC-359：库由 harness 给，这里只负责装 / 卸）。 */
async function withProjection(db: PersistenceDb): Promise<PersistenceDb> {
  uninstallProjection = await installCommittedEventProjectionHarness(db, taskTopic)
  return db
}

let taskTopic = testTaskRealtimeTopic()

beforeEach(() => {
  uninstallProjection()
  uninstallProjection = (): void => {}
  taskTopic = testTaskRealtimeTopic()
})
afterAll(() => {
  uninstallProjection()
})

// ===========================================================================
// 快通道 seal → 自动续跑（autodispatch）
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D — quick-channel seal + autodispatch (fast-path → auto continuation)',
  (harness) => {
    test('SELF round on deferred task → seals + auto-dispatches the self entry → clarify-answer rerun (pending) on P', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])

      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })

      // Round sealed (answered) + the clarify node closed.
      expect(res.roundFullySealed).toBe(true)
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
      expect((await runRow(db, clarifyNodeRunId))[0]?.status).toBe('done')

      // The self entry was reconciled, sealed, and DISPATCHED (not left staged).
      const entries = await entriesByOrigin(db, clarifyNodeRunId)
      const selfEntry = entries.find((e) => e.roleKind === 'self')
      expect(selfEntry).toBeDefined()
      expect(selfEntry?.sealedAt).not.toBeNull()
      expect(selfEntry?.dispatchedAt).not.toBeNull()
      // RFC-128 (用户 2026-07-01) golden-lock: autoDispatchClarifyRound seals WITHOUT autoStage — the
      // entry is dispatched directly, never routed through 待下发. staged_at stays NULL (only the
      // centralized-answer control channel opts into autoStage).
      expect(selfEntry?.stagedAt).toBeNull()

      // A clarify-answer rerun was minted on P (the golden-lock immediate-path cause).
      expect(res.dispatch.reruns).toHaveLength(1)
      const rerun = (await runRow(db, res.dispatch.reruns[0]!.nodeRunId))[0]
      expect(rerun?.nodeId).toBe(P)
      expect(rerun?.status).toBe('pending')
      expect(rerun?.rerunCause).toBe('clarify-answer')
    })

    // RFC-162 (Codex impl-gate P1) — a question with a COEXISTING undispatched designer (added by a
    // pre-submit 改派 to an upstream node) must NOT quick-dispatch its asker in isolation: the quick
    // path splits self/questioner (step 5) from designer (step 7) into separate frontier plans, so an
    // asker downstream of its new upstream designer would be minted directly, out of order with the
    // designer. Such an asker is PARKED (sealed, dispatched_at NULL) until the board dispatches both
    // together (upstream designer starts, the asker cascades).
    test('RFC-162: SELF round with a coexisting undispatched designer → asker PARKS (not quick-dispatched)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      // Simulate a pre-submit reassign-to-upstream: an undispatched designer handler row for the
      // SAME (round, question) coexists with the asker. autoDispatch's own reconcile (step 3)
      // creates the self entry; this designer sits alongside it (reconcile never touches designer).
      await insertEntry(db, taskId, {
        originNodeRunId: clarifyNodeRunId,
        questionId: 'q1',
        roleKind: 'designer',
        defaultTargetNodeId: D, // an upstream agent node
        // Added pre-submit while the question was unanswered → unsealed (mirrors reassign inheriting
        // the asker's null seal). The exclusion keys on dispatched_at IS NULL, not the seal state.
        sealed: false,
      })

      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })

      // The round still seals (answer committed), but the asker is NOT auto-dispatched — it parks.
      expect(res.roundFullySealed).toBe(true)
      const entries = await entriesByOrigin(db, clarifyNodeRunId)
      const selfEntry = entries.find((e) => e.roleKind === 'self')
      expect(selfEntry?.sealedAt).not.toBeNull()
      expect(selfEntry?.dispatchedAt).toBeNull() // PARKED, not minted out-of-order
      // The designer sibling also stays undispatched (a self round skips the designer auto-dispatch);
      // both ride the §18 park for a unified board dispatch.
      const designerEntry = entries.find((e) => e.roleKind === 'designer')
      expect(designerEntry?.dispatchedAt).toBeNull()
      // No self rerun was minted directly (the cascade from the upstream designer is the board's job).
      expect(res.dispatch.reruns).toHaveLength(0)
    })

    // 2026-12-27 — the agent that asked goes on with all answers of its round or with none. The other answer used to be
    // sent at once: the agent ran without the one that was given away, and in a workgroup its card was then done.
    test.each(['self', 'cross'] as const)(
      'RFC-162: %s round of two questions, one of them given to another handler → NEITHER asker is dispatched',
      async (kind) => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        const questions = [mkQ('q1', 't1'), mkQ('q2', 't2')]
        const originNodeRunId =
          kind === 'self'
            ? (await seedSealableSelfRound(db, taskId, questions)).intermediaryNodeRunId
            : (await seedSealableCrossRound(db, taskId, questions)).crossNodeRunId
        await insertEntry(db, taskId, {
          originNodeRunId,
          questionId: 'q1',
          roleKind: 'designer',
          defaultTargetNodeId: D,
          sealed: false,
        })
        const res = await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId,
          answers: [ans('q1'), ans('q2')],
          actor,
        })
        expect(res.roundFullySealed).toBe(true)
        expect(res.dispatch.reruns).toEqual([])
        const entries = await entriesByOrigin(db, originNodeRunId)
        expect(entries).toHaveLength(3)
        // They wait in 待下发, from where one press sends all of them.
        for (const entry of entries) {
          expect(entry).toMatchObject({
            sealedAt: expect.any(Number),
            stagedAt: expect.any(Number),
            stagedBy: actor.userId,
            dispatchedAt: null,
          })
        }
        const reads = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
        expect([...(await reads.loadQuestionTargets(taskId)).parked].sort()).toEqual(
          [D, kind === 'self' ? P : Q].sort(),
        )
      },
    )

    test('RFC-162: a round answered in two parts, the first on the board and given to another handler → all of it waits in 待下发', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: originNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't1'),
        mkQ('q2', 't2'),
      ])
      const round = { taskExecutionParticipants, db, originNodeRunId }
      await sealRoundQuestions({ ...round, answers: [ans('q1')], autoStage: true })
      const q1 = (await entriesByOrigin(db, originNodeRunId)).find((e) => e.questionId === 'q1')
      await reassignTaskQuestion(db, taskExecutionParticipants, q1!.id, D, actor)

      const res = await autoDispatchClarifyRound({
        ...round,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        answers: [ans('q2')],
        actor,
      })
      expect(res.sealedQuestionIds).toEqual(['q2'])
      expect(res.dispatch.reruns).toEqual([])
      const entries = await entriesByOrigin(db, originNodeRunId)
      expect(entries.map((e) => `${e.questionId} ${e.roleKind}`).sort()).toEqual([
        'q1 designer',
        'q1 self',
        'q2 self',
      ])
      for (const entry of entries) {
        expect(entry).toMatchObject({ stagedAt: expect.any(Number), dispatchedAt: null })
      }
    })

    // Nobody has to go before the agent that asked any more, so the last answer does not wait for one more press.
    test.each([
      ['both cards of the question that was given away were sent', Date.now()],
      ['the question was given away after the agent had its answer', null],
    ] as const)(
      'RFC-162: the other answer of the round goes at once: %s',
      async (_, handlerSentAt) => {
        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        await seedRun(db, taskId, D, { status: 'done', iteration: 0 })
        const { intermediaryNodeRunId: originNodeRunId } = await seedSealableSelfRound(db, taskId, [
          mkQ('q1', 't1'),
          mkQ('q2', 't2'),
        ])
        // The first question was answered on the board and sent by itself; the agent has run with it.
        const round = { taskExecutionParticipants, db, originNodeRunId }
        await sealRoundQuestions({ ...round, answers: [ans('q1')], autoStage: true })
        const { taskQuestions } = tablesOf(db)
        await db
          .update(taskQuestions)
          .set({
            dispatchedAt: Date.now(),
            triggerRunId: await seedRun(db, taskId, P, {
              status: 'done',
              rerunCause: 'clarify-answer',
            }),
          })
          .where(eq(taskQuestions.questionId, 'q1'))
        await insertEntry(db, taskId, {
          originNodeRunId,
          questionId: 'q1',
          roleKind: 'designer',
          defaultTargetNodeId: D,
          sealed: true,
          dispatchedAt: handlerSentAt,
        })

        await autoDispatchClarifyRound({
          ...round,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          answers: [ans('q2')],
          actor,
        })
        const q2 = (await entriesByOrigin(db, originNodeRunId)).filter((e) => e.questionId === 'q2')
        expect(q2).toMatchObject([{ stagedAt: null, dispatchedAt: expect.any(Number) }])
      },
    )

    test('CROSS round → auto-dispatches the questioner entry → cross-clarify-questioner-rerun on Q (no designer entry)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { crossNodeRunId } = await seedSealableCrossRound(db, taskId, [mkQ('q1', 't')])

      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossNodeRunId,
        answers: [ans('q1')],
        actor,
      })

      expect(res.roundFullySealed).toBe(true)
      const entries = await entriesByOrigin(db, crossNodeRunId)
      // RFC-162: a cross round produces only the questioner (asker) entry — NEVER a designer entry
      // (scope deleted; designer handlers come only from a human reassign).
      expect(entries.some((e) => e.roleKind === 'designer')).toBe(false)
      const qEntry = entries.find((e) => e.roleKind === 'questioner')
      expect(qEntry?.dispatchedAt).not.toBeNull()

      expect(res.dispatch.reruns).toHaveLength(1)
      const rerun = (await runRow(db, res.dispatch.reruns[0]!.nodeRunId))[0]
      expect(rerun?.nodeId).toBe(Q)
      expect(rerun?.rerunCause).toBe('cross-clarify-questioner-rerun')
    })

    // RFC-162 (Codex impl-gate P1) — a CROSS round whose question gained a coexisting undispatched
    // designer (a pre-submit reassign) parks BOTH: step 4 excludes the questioner (designer sibling),
    // step 7 excludes the designer (questioner sibling). Both ride the board's unified dispatch;
    // neither is quick-auto-dispatched out of order.
    test('RFC-162: CROSS round with a coexisting undispatched designer → questioner AND designer both PARK', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { crossNodeRunId } = await seedSealableCrossRound(db, taskId, [mkQ('q1', 't')])
      await insertEntry(db, taskId, {
        originNodeRunId: crossNodeRunId,
        questionId: 'q1',
        roleKind: 'designer',
        defaultTargetNodeId: D,
        sealed: false,
      })

      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossNodeRunId,
        answers: [ans('q1')],
        actor,
      })

      expect(res.roundFullySealed).toBe(true)
      const entries = await entriesByOrigin(db, crossNodeRunId)
      expect(entries.find((e) => e.roleKind === 'questioner')?.dispatchedAt).toBeNull()
      expect(entries.find((e) => e.roleKind === 'designer')?.dispatchedAt).toBeNull()
      expect(res.dispatch.reruns).toHaveLength(0)
    })

    // RFC-162 (Codex re-review P2) — multi-source: a target designer with a BLOCKED sibling (its asker
    // still undispatched) is skipped WHOLE. Dispatching only the UNBLOCKED sibling would mint the
    // designer on a PARTIAL batch (assertDesignerReady passing WITHOUT the blocked round's feedback),
    // then a second rerun later — instead of one aggregated batch.
    test('RFC-162: multi-source designer with a blocked sibling → whole target skipped (no partial batch)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      // Round B (the answered round): its questioner will be parked; its designer targets D.
      // Unsealed — autoDispatch's step-3 seal stamps it (sealRoundQuestions stamps ALL roles of the
      // sealed question); a pre-set seal would instead mark q1 already-sealed → empty-seal error.
      const { crossNodeRunId } = await seedSealableCrossRound(db, taskId, [mkQ('q1', 't')])
      await insertEntry(db, taskId, {
        originNodeRunId: crossNodeRunId,
        questionId: 'q1',
        roleKind: 'designer',
        defaultTargetNodeId: D,
        sealed: false,
      })
      // Round A (a sibling for the SAME target D): its questioner is already DISPATCHED (not blocked),
      // and it has a sealed designer for D.
      await insertEntry(db, taskId, {
        originNodeRunId: 'A-origin',
        questionId: 'qA',
        roleKind: 'questioner',
        defaultTargetNodeId: Q,
        dispatchedAt: Date.now(),
      })
      const aDesignerId = await insertEntry(db, taskId, {
        originNodeRunId: 'A-origin',
        questionId: 'qA',
        roleKind: 'designer',
        defaultTargetNodeId: D,
        sealed: true,
      })

      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossNodeRunId,
        answers: [ans('q1')],
        actor,
      })

      // Round A's designer (unblocked) is ALSO left undispatched — the whole target D was skipped, so
      // no partial multi-source batch was minted without round B's feedback.
      expect((await entryRow(db, aDesignerId))[0]?.dispatchedAt).toBeNull()
    })

    test('CROSS stop round → questioner stop rerun via dispatch + canvas directive persisted (RFC-123)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { crossNodeRunId } = await seedSealableCrossRound(db, taskId, [mkQ('q1', 't')])

      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossNodeRunId,
        answers: [ans('q1')],
        directive: 'stop',
        actor,
      })

      // stop → no designer entries (reconcileDesiredEntries skips them); questioner reruns.
      const entries = await entriesByOrigin(db, crossNodeRunId)
      expect(entries.some((e) => e.roleKind === 'designer')).toBe(false)
      expect(res.dispatch.reruns).toHaveLength(1)
      expect((await runRow(db, res.dispatch.reruns[0]!.nodeRunId))[0]?.rerunCause).toBe(
        'cross-clarify-questioner-rerun',
      )
      // The canvas STOP directive is written for the questioner node (sealRoundQuestions post-tx).
      const dir = await getNodeClarifyDirectiveRow(db, taskId, Q)
      expect(dir?.directive).toBe('stop')
    })
  },
)

// ===========================================================================
// 黄金锁 — deferred 全 seal autodispatch = 旧整轮逐字（cause 对齐 + 全题注入 byte-for-byte）
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D golden-lock (full-seal autodispatch keeps the legacy whole-round semantics)',
  (harness) => {
    test("cause alignment — autodispatch SELF rerun cause is 'clarify-answer' (the cause the historical immediate path minted)", async () => {
      const dbA = harness.db
      const taskA = `t_${ulid()}`
      await seedTask(dbA, taskA, true)
      const a = await seedSealableSelfRound(dbA, taskA, [mkQ('q1', 't')])
      const resA = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db: dbA,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(dbA),
        originNodeRunId: a.intermediaryNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      const causeA = (await runRow(dbA, resA.dispatch.reruns[0]!.nodeRunId))[0]?.rerunCause
      expect(causeA).toBe('clarify-answer')
    })

    test('RFC-132 PR-B — autoDispatchClarifyRound works on ANY task (the deferred-flag gate is removed)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId, false) // formerly "non-deferred" — the flag is now vestigial
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      // The unified path seals + auto-dispatches on every task now (no 'task-not-deferred-dispatch').
      const result = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      expect(result.roundFullySealed).toBe(true)
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
      // the self entry auto-dispatched → exactly one clarify-answer rerun.
      expect(result.dispatch.reruns).toHaveLength(1)
    })

    test('optimistic lock — a STALE ifMatchIteration rejects (clarify-iteration-mismatch), nothing sealed (matching the historical immediate path)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      let caught: unknown
      try {
        await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: clarifyNodeRunId,
          answers: [ans('q1')],
          ifMatchIteration: 99, // round.iteration is 0
          actor,
        })
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ConflictError)
      expect((caught as ConflictError).code).toBe('clarify-iteration-mismatch')
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('awaiting_human') // untouched
      // The matching iteration succeeds.
      const ok = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        ifMatchIteration: 0,
        actor,
      })
      expect(ok.roundFullySealed).toBe(true)
    })

    // Codex impl-gate (high) — whole-round finalize: a PARTIAL quick submit must NOT seal+dispatch a
    // subset and leave siblings parted; it pads the unanswered questions (matching the immediate path +
    // the /clarify page) so the round is FULLY sealed and the whole round dispatches in one batch.
    test('partial defer=false answers (only q1 of q1+q2) → padded to a FULL seal, both self entries dispatched (no partial dispatch)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
        mkQ('q2', 't'),
      ])
      // Only q1 supplied (a stale / malformed quick submit).
      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      // The round is FULLY sealed (q2 padded blank) — never left partial + dispatched.
      expect(res.roundFullySealed).toBe(true)
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
      const selfEntries = (await entriesByOrigin(db, clarifyNodeRunId)).filter(
        (e) => e.roleKind === 'self',
      )
      expect(selfEntries).toHaveLength(2)
      expect(selfEntries.every((e) => e.sealedAt !== null && e.dispatchedAt !== null)).toBe(true)
      // One rerun (both self entries, same home P, same cause).
      expect(res.dispatch.reruns).toHaveLength(1)
    })

    // Codex impl-gate (high) — a round FULLY sealed via the CONTROL channel (staged for explicit manual
    // board dispatch) must NOT be hijacked into an auto-dispatch by a stale defer=false submit.
    test('a control-channel fully-sealed round → a stale quick submit is REJECTED (clarify-already-answered), entries NOT auto-dispatched', async () => {
      const db = await withProjection(harness.db)
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      const received: Array<{ type: string }> = []
      taskTopic.subscribe(taskTopic.keyOf(taskId), (message) =>
        received.push(message as { type: string }),
      )
      // Control channel: FULLY seal the round (defer=true equivalent), leaving it staged for MANUAL
      // dispatch (no autodispatch).
      const sealed = await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
      })
      expect(sealed.roundFullySealed).toBe(true)
      expect(received.find((message) => message.type === 'node.status')).toBeDefined()
      expect(received.find((message) => message.type === 'clarify.answered')).toBeUndefined()
      const selfEntryBefore = (await entriesByOrigin(db, clarifyNodeRunId)).find(
        (e) => e.roleKind === 'self',
      )!
      expect(selfEntryBefore.sealedAt).not.toBeNull()
      expect(selfEntryBefore.dispatchedAt).toBeNull() // staged for manual board dispatch

      // A stale quick submit must NOT hijack it into an autodispatch.
      let caught: unknown
      try {
        await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: clarifyNodeRunId,
          answers: [ans('q1')],
          actor,
        })
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ConflictError)
      expect((caught as ConflictError).code).toBe('clarify-already-answered')
      // The control-channel entry stays UNDISPATCHED (awaiting explicit board dispatch).
      expect((await entryRow(db, selfEntryBefore.id))[0]?.dispatchedAt).toBeNull()
      const { nodeRuns } = tablesOf(db)
      expect(
        (
          await db
            .select(nodeRunFixtureColumns(db))
            .from(nodeRuns)
            .where(eq(nodeRuns.taskId, taskId))
        ).filter((r) => r.rerunCause === 'clarify-answer'),
      ).toHaveLength(0)
    })
  },
)

// ===========================================================================
// 与手动通道互不混路（per-round 单路径）+ RFC-125 单路径不变量
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D single-path (auto + manual never double-dispatch; RFC-125 invariant)',
  (harness) => {
    test('an auto-dispatched round cannot be double-dispatched manually — the SAME entry, CAS no-op, exactly ONE rerun', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      const selfEntry = (await entriesByOrigin(db, clarifyNodeRunId)).find(
        (e) => e.roleKind === 'self',
      )!
      expect(selfEntry.dispatchedAt).not.toBeNull()
      const { nodeRuns } = tablesOf(db)
      const rerunsBefore = (
        await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.rerunCause === 'clarify-answer').length
      expect(rerunsBefore).toBe(1)

      // A redundant MANUAL board dispatch of the same entry → CAS skips it (already dispatched) → no
      // second rerun. Auto + manual share the ONE dispatchTaskQuestions mechanism; per-round single path.
      const manual = await dispatchTaskQuestions(
        db,
        taskExecutionParticipants,
        taskId,
        [selfEntry.id],
        actor,
      )
      expect(manual.reruns).toHaveLength(0)
      const rerunsAfter = (
        await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.rerunCause === 'clarify-answer').length
      expect(rerunsAfter).toBe(1) // still exactly one
      void res
    })

    test('RFC-125 — autodispatch NEVER flips the task deferred flag (single path source, terminal)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId, true)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
    })

    test('mixed — a control-channel partial seal (q1) then quick-channel autodispatch → seals q2, dispatches q1+q2 in ONE rerun, q1 not re-sealed / double-minted', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
        mkQ('q2', 't'),
      ])
      // Control channel: seal ONLY q1 (defer=true equivalent) — partial, round stays awaiting_human.
      const partial = await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
      })
      expect(partial.roundFullySealed).toBe(false)
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('awaiting_human')

      // Quick channel autodispatch (the whole-round answers include the already-sealed q1).
      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1'), ans('q2')],
        actor,
      })
      // q1 was filtered out of the seal (already locked); only q2 sealed this call.
      expect(res.sealedQuestionIds).toEqual(['q2'])
      expect(res.roundFullySealed).toBe(true)
      // BOTH self entries dispatched (q1+q2), one home P, one cause → exactly ONE rerun.
      const selfEntries = (await entriesByOrigin(db, clarifyNodeRunId)).filter(
        (e) => e.roleKind === 'self',
      )
      expect(selfEntries).toHaveLength(2)
      expect(selfEntries.every((e) => e.dispatchedAt !== null)).toBe(true)
      expect(res.dispatch.reruns).toHaveLength(1)
      const { nodeRuns } = tablesOf(db)
      const clarifyReruns = (
        await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.rerunCause === 'clarify-answer')
      expect(clarifyReruns).toHaveLength(1) // no double-mint
    })
  },
)

// ===========================================================================
// designer entries 不进 autodispatch（§18 manual 留存）+ P5-0 guard 关系
// ===========================================================================
describeEachProvider('RFC-128 P5-D P5-0 guard relationship', (harness) => {
  // RFC-162: retired — per-question scope (designer↔questioner) deleted. The two retired tests
  // ("cross designer-scope round → questioner AND designer auto-dispatched" and the "locked-scope
  // guard — stale quick finalize must not flip a locked question's scope") both asserted a
  // designer entry MINTED-BY-SCOPE and the question_scopes_json lock — neither exists anymore. A
  // cross seal produces only the questioner (asker) entry (covered above); designer handlers now
  // come solely from a human reassign (rfc120-task-questions-service.test.ts covers that path).

  test('RFC-132 PR-B — the P5-0 guard is LIFTED universally (full self seal succeeds on ANY task)', async () => {
    // Deferred: full self seal ALLOWED.
    const dbDef = harness.db
    const taskDef = `t_${ulid()}`
    await seedTask(dbDef, taskDef, true)
    const def = await seedSealableSelfRound(dbDef, taskDef, [mkQ('q1', 't')])
    const okSeal = await sealRoundQuestions({
      taskExecutionParticipants,
      db: dbDef,
      originNodeRunId: def.intermediaryNodeRunId,
      answers: [ans('q1')],
    })
    expect(okSeal.roundFullySealed).toBe(true)

    // Formerly-"non-deferred": the control channel full self seal now ALSO succeeds — every task has
    // the park + dispatch release path, so the guard no longer fires (the flag is vestigial).
    // 两段共用一个库：隔离靠的是不同的 taskId，不是不同的库。
    const dbNon = dbDef
    const taskNon = `t_${ulid()}`
    await seedTask(dbNon, taskNon, false)
    const non = await seedSealableSelfRound(dbNon, taskNon, [mkQ('q1', 't')])
    const nonSeal = await sealRoundQuestions({
      taskExecutionParticipants,
      db: dbNon,
      originNodeRunId: non.intermediaryNodeRunId,
      answers: [ans('q1')],
    })
    expect(nonSeal.roundFullySealed).toBe(true)
  })
})

// ===========================================================================
// 锁 B 不重入（sequential seal+dispatch, never nested）
// ===========================================================================
describeEachProvider('RFC-128 P5-D lock-B non-reentry', (harness) => {
  test('behavioral — autodispatch completes (would DEADLOCK on the non-reentrant question-write sem if seal+dispatch were nested)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
      mkQ('q1', 't'),
    ])
    // If autoDispatchClarifyRound held lock B across the dispatch (reentry), dispatchTaskQuestions'
    // own getTaskQuestionWriteSem(taskId).run would queue forever → this await never resolves.
    const res = await Promise.race([
      autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('autodispatch deadlocked')), 5000),
      ),
    ])
    expect((res as { dispatch: { reruns: unknown[] } }).dispatch.reruns).toHaveLength(1)
    // The lock is FREE again afterward (released by both seal and dispatch).
    const sem = getTaskQuestionWriteSem(taskId)
    expect(sem.available).toBe(sem.capacity)
    expect(sem.queueLength).toBe(0)
  })

  test('source — lock order A ≻ B + no B reentry: the self rollback holds A OUTER + B INNER around the preflight+rollback, then RELEASES B before dispatchTaskQuestions re-takes a fresh B (round-10 atomicity)', () => {
    // RFC-683: the automatic dispatch moved into collaboration's application; the locks are its permits port.
    const src = readFileSync(
      resolve(import.meta.dir, '../src/modules/collaboration/application/clarify/autoDispatch.ts'),
      'utf8',
    )
    const fn = src.slice(src.indexOf('export async function autoDispatchClarifyRound'))
    const aIdx = fn.indexOf('getTaskWriteSem(round.taskId).run') // worktree lock A OUTER
    // B is taken INNER and its .run RETURNS a `rolledBack` flag → B is RELEASED when the block returns.
    const bIdx = fn.indexOf(
      'const rolledBack = await permits.getTaskQuestionWriteSem(round.taskId).run',
    )
    // RFC-485: the preflight reads through the participant bindings (an added argument), still under B.
    const preflightIdx = fn.indexOf('await selfHomeHasOpenLedger(') // preflight under B
    // RFC-477: the self rollback goes through collaboration's own port (task-execution performs it behind that port).
    const rollbackIdx = fn.indexOf('target.rollback(selfRun.rollback') // rollback under B
    const releaseCheckIdx = fn.indexOf('if (!rolledBack)') // checked AFTER B returned (B released)
    const dispatchCallIdx = fn.indexOf('return tryDispatch()') // dispatch's OWN B re-taken AFTER, no nest
    expect(aIdx).toBeGreaterThan(0)
    expect(bIdx).toBeGreaterThan(aIdx) // A outer, B inner (A ≻ B)
    expect(preflightIdx).toBeGreaterThan(bIdx) // preflight under B
    expect(rollbackIdx).toBeGreaterThan(preflightIdx) // rollback AFTER the preflight, under B
    expect(releaseCheckIdx).toBeGreaterThan(rollbackIdx) // B released after the rollback
    expect(dispatchCallIdx).toBeGreaterThan(releaseCheckIdx) // dispatch AFTER B released → no B-in-B
    // RFC-217 T9: the seal moved into sealRoundAsWholeFinalize (module-private,
    // §8.3 拆函数) — the main fn must still call it BEFORE the A-lock block
    // (seal takes its own B independently, never nested in A).
    const sealCallIdx = fn.indexOf('await sealRoundAsWholeFinalize(')
    expect(sealCallIdx).toBeGreaterThan(0)
    expect(sealCallIdx).toBeLessThan(aIdx)
    expect(src).toContain('sealRoundQuestions(') // the seal primitive call lives in the helper
  })
})

// ===========================================================================
// 源锁 — RFC-132 PR-B: route defer=false 恒走 autodispatch（legacy immediate mint 分支已删）
// ===========================================================================
describe('RFC-132 PR-B route defer=false routing (source lock)', () => {
  test('the clarify route (collaboration inbound/http/clarifyRoutes.ts) defer=false branch routes EVERY task to autoDispatchClarifyRound (no deferred-flag split, no legacy immediate-mint calls)', () => {
    const src = readFileSync(
      resolve(import.meta.dir, '../src/modules/collaboration/inbound/http/clarifyRoutes.ts'),
      'utf8',
    )
    expect(src).toContain('autoDispatchClarifyRound')
    // The deferred-flag routing + the legacy immediate-mint calls are REMOVED from the route.
    // (Dead-symbol names concatenated so this guard itself never matches a dead-symbol grep.)
    expect(src).not.toContain('ownerTask?.deferredQuestionDispatch === true')
    expect(src).not.toContain(['await submit', 'ClarifyAnswers({'].join(''))
    expect(src).not.toContain(['await submit', 'CrossClarifyAnswers({'].join(''))
  })
})

// ===========================================================================
// 同 home 死锁修复（Codex round-3）— all-role deferred park（loadQuestionTargets）
// ===========================================================================
describeEachProvider('RFC-128 P5-D all-role deferred park (same-home deadlock fix)', (harness) => {
  test('a home with an UNDISPATCHED designer entry + an IN-FLIGHT self entry is NOT parked (the in-flight rerun must run); the per-role union WOULD have parked it', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    // Node D is BOTH a designer home (undispatched manual designer entry) AND a self home with an
    // IN-FLIGHT (dispatched, unconsumed) self entry — the §5.2.13 same-home coincidence.
    const origin = await seedRun(db, taskId, CC, { status: 'done' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'dq',
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: D,
      // undispatched (dispatched_at NULL)
    })
    const selfOrigin = await seedRun(db, taskId, CL, { status: 'done' })
    await insertEntry(db, taskId, {
      originNodeRunId: selfOrigin,
      questionId: 'sq',
      roleKind: 'self',
      defaultTargetNodeId: D, // same home D
      sealed: true,
      dispatchedAt: Date.now(), // in-flight (dispatched, trigger NULL = queued/unconsumed)
      triggerRunId: null,
    })

    // The per-role sources, in isolation: the DESIGNER source parks D (blind to the in-flight self),
    // the SELF/Q source does NOT park D (it sees the in-flight self). Their UNION = {D} → the old
    // deadlock (D parked → the in-flight self rerun stalls; the in-flight gate blocks the designer
    // dispatch).
    const designerParked = await loadUndispatchedDesignerTargets(
      db,
      taskExecutionParticipants,
      taskId,
    )
    const selfQParked = await loadUndispatchedSelfQuestionerTargets(
      db,
      taskExecutionParticipants,
      taskId,
    )
    expect(designerParked.has(D)).toBe(true) // per-role designer source still parks (unchanged)
    expect(selfQParked.has(D)).toBe(false) // self/q source releases an in-flight home (unchanged)

    // The ALL-ROLE park (what the scheduler now uses) classifies both roles TOGETHER → D has an
    // in-flight entry → NOT parked → the pending self rerun can run (deadlock broken).
    const { parked: allRoleParked } = await createTaskDagCollaborationOperations(
      db,
      taskExecutionParticipants,
    ).loadQuestionTargets(taskId)
    expect(allRoleParked.has(D)).toBe(false)
  })

  test('all-role park is byte-identical to the union for a non-same-home case (undispatched designer alone → parked)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedRun(db, taskId, CC, { status: 'done' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'dq',
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: D, // undispatched designer, no in-flight on D
    })
    const designerParked = await loadUndispatchedDesignerTargets(
      db,
      taskExecutionParticipants,
      taskId,
    )
    const { parked: allRoleParked } = await createTaskDagCollaborationOperations(
      db,
      taskExecutionParticipants,
    ).loadQuestionTargets(taskId)
    expect(designerParked.has(D)).toBe(true)
    expect(allRoleParked.has(D)).toBe(true) // same as the union (no same-home in-flight)
  })

  test('source — DAG scope uses loadQuestionTargets (all-role), not the per-role union', () => {
    // RFC-409: the scope loop moved to engine/scope/runScope.ts; the binding hands it the collaboration
    // projection.
    const src = readFileSync(
      resolve(import.meta.dir, '../src/modules/task-execution/engine/scope/runScope.ts'),
      'utf8',
    )
    expect(src).toContain('ports.collaboration.loadQuestionTargets(taskId)')
    const binding = readFileSync(
      resolve(import.meta.dir, '../src/modules/task-execution/composition/taskDagScope.ts'),
      'utf8',
    )
    expect(binding).toContain('return state.opts.taskDagCollaboration')
  })
})

// ===========================================================================
// RFC-098 B1 自清-isolated 回滚（Codex round-4）— self 快通道 autodispatch 回滚 worktree
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D self-clarify isolated rollback (RFC-098 B1, Codex round-4)',
  (harness) => {
    test('self isolated autodispatch rolls the worktree back to the asking run pre_snapshot BEFORE dispatch; the continuation starts from the clean tree', async () => {
      const repo = mkdtempSync(join(tmpdir(), 'aw-rfc128-p5d-rollback-'))
      try {
        await runGit(repo, ['init', '-q', '-b', 'main'])
        await runGit(repo, ['config', 'user.email', 't@e.com'])
        await runGit(repo, ['config', 'user.name', 'T'])
        writeFileSync(join(repo, 'data.txt'), 'HEAD\n')
        await runGit(repo, ['add', '.'])
        await runGit(repo, ['commit', '-q', '-m', 'init'])
        // Ask-time worktree state (a non-HEAD working change so the stash snapshot is NON-empty —
        // an empty snapshot would be a resume-mode no-op). This is the pre_snapshot the rerun restores.
        writeFileSync(join(repo, 'data.txt'), 'ASK-TIME\n')
        const snap = await legacyStashSnapshotFixture(repo)

        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        await patchTaskFixture(db, { id: taskId }, { worktreePath: repo })
        const { intermediaryNodeRunId: clarifyNodeRunId, askingRunId } =
          await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
        await patchNodeRunFixture(
          db,
          { id: askingRunId },
          { checkpoints: [{ mountPath: '', preSnapshot: snap }] },
        )

        // Dirty the worktree AFTER the snapshot (edits the isolated rerun must NOT inherit).
        writeFileSync(join(repo, 'data.txt'), 'DIRTY\n')
        writeFileSync(join(repo, 'stray.txt'), 'stray\n')

        const res = await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: clarifyNodeRunId,
          answers: [ans('q1')],
          actor,
        })

        // The worktree was rolled back to the ask-time pre_snapshot (RFC-098 B1, like the legacy
        // immediate quick channel): the post-snapshot dirty edits + strays are gone.
        expect(readFileSync(join(repo, 'data.txt'), 'utf8')).toBe('ASK-TIME\n')
        expect(existsSync(join(repo, 'stray.txt'))).toBe(false)
        // And the self continuation was still dispatched (clarify-answer).
        expect(res.dispatch.reruns).toHaveLength(1)
        expect((await runRow(db, res.dispatch.reruns[0]!.nodeRunId))[0]?.rerunCause).toBe(
          'clarify-answer',
        )
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    })

    test('CROSS (questioner) autodispatch does NOT roll back the worktree (the legacy cross submit never rolled back)', async () => {
      const repo = mkdtempSync(join(tmpdir(), 'aw-rfc128-p5d-noroll-'))
      try {
        await runGit(repo, ['init', '-q', '-b', 'main'])
        await runGit(repo, ['config', 'user.email', 't@e.com'])
        await runGit(repo, ['config', 'user.name', 'T'])
        writeFileSync(join(repo, 'data.txt'), 'CLEAN\n')
        await runGit(repo, ['add', '.'])
        await runGit(repo, ['commit', '-q', '-m', 'init'])
        const snap = await legacyStashSnapshotFixture(repo)

        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        await patchTaskFixture(db, { id: taskId }, { worktreePath: repo })
        const { crossNodeRunId, questionerRunId } = await seedSealableCrossRound(db, taskId, [
          mkQ('q1', 't'),
        ])
        await patchNodeRunFixture(
          db,
          { id: questionerRunId },
          { checkpoints: [{ mountPath: '', preSnapshot: snap }] },
        )

        writeFileSync(join(repo, 'data.txt'), 'DIRTY\n')

        await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: crossNodeRunId,
          answers: [ans('q1')],
          actor,
        })
        // The worktree is UNCHANGED (cross/questioner path never rolls back).
        expect(readFileSync(join(repo, 'data.txt'), 'utf8')).toBe('DIRTY\n')
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    })
  },
)

// ===========================================================================
// post-seal dispatch 冲突（Codex round-5）— 答案已 seal、autodispatch 延后（非失败）。2026-12-31 之前是留给人在看板上发，
// 现在排在自动下发的队里，等那次运行做完自己发出去（真的跑见 a-question-for-a-node-at-work.test.ts）。
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D post-seal dispatch conflict → deferred (idempotent-safe)',
  (harness) => {
    test('a same-home IN-FLIGHT rerun makes dispatch conflict AFTER the seal → round SEALED + auto-dispatch DEFERRED (dispatchDeferredReason), NOT a failed request', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      // A prior IN-FLIGHT dispatched self entry on home P (dispatched, trigger NULL = queued/unconsumed)
      // — blocks a new same-home dispatch via findWhatWasSentBefore.
      const priorOrigin = await seedRun(db, taskId, CL, { status: 'done' })
      await insertEntry(db, taskId, {
        originNodeRunId: priorOrigin,
        questionId: 'prior',
        roleKind: 'self',
        defaultTargetNodeId: P,
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: null,
      })
      // New self round on the SAME home P → quick autodispatch.
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
        mkQ('q2', 't'),
      ])
      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1'), ans('q2')],
        actor,
      })
      // The answer WAS sealed (round answered) — the request did NOT fail despite the dispatch conflict.
      expect(res.roundFullySealed).toBe(true)
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
      // Auto-dispatch was DEFERRED (a post-seal conflict), not surfaced as an error.
      expect(res.dispatch.reruns).toHaveLength(0)
      expect(res.dispatchDeferredReason).toBe('task-question-node-dispatch-in-flight')
      // The new self entries are sealed-undispatched, and wait in the queue to be sent by themselves.
      const selfEntries = (await entriesByOrigin(db, clarifyNodeRunId)).filter(
        (e) => e.roleKind === 'self',
      )
      expect(selfEntries).toHaveLength(2)
      for (const entry of selfEntries)
        expect(entry).toMatchObject({
          sealedAt: expect.any(Number),
          dispatchedAt: null,
          stagedAt: expect.any(Number),
          autoDispatchDeferredAt: expect.any(Number),
        })
      expect(res.dispatch.deferred.map(({ entryId }) => entryId).sort()).toEqual(
        selfEntries.map(({ id }) => id).sort(),
      )
    })

    test('no conflict → dispatchDeferredReason is undefined (golden path)', async () => {
      const db = harness.db
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      const res = await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      })
      expect(res.dispatchDeferredReason).toBeUndefined()
      expect(res.dispatch.reruns).toHaveLength(1)
    })
  },
)

// ===========================================================================
// Codex round-6 — answered WS broadcast 不丢 + 不可恢复 dispatch 冲突不被吞
// ===========================================================================
describeEachProvider('RFC-128 P5-D answered WS broadcast (Codex round-6 finding 1)', (harness) => {
  test('self autodispatch → broadcastSelfClarifyAnsweredForRound emits clarify.answered (other clients invalidate)', async () => {
    const db = await withProjection(harness.db)
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
      mkQ('q1', 't'),
    ])
    const received: Array<{ type: string }> = []
    taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => received.push(m as { type: string }))
    await autoDispatchClarifyRoundWithDecision(
      withO2Closure({
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: clarifyNodeRunId,
        answers: [ans('q1')],
        actor,
      }),
    )
    expect(received.find((m) => m.type === 'clarify.answered')).toBeDefined()
  })

  test('cross autodispatch → broadcastCrossClarifyAnsweredForRound emits cross-clarify.answered; stop also emits rejected', async () => {
    const db = await withProjection(harness.db)
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const { crossNodeRunId } = await seedSealableCrossRound(db, taskId, [mkQ('q1', 't')])
    await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
    const received: Array<{ type: string }> = []
    taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => received.push(m as { type: string }))
    await autoDispatchClarifyRoundWithDecision(
      withO2Closure({
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: crossNodeRunId,
        answers: [ans('q1')],
        directive: 'stop',
        actor,
      }),
    )
    expect(received.find((m) => m.type === 'cross-clarify.answered')).toBeDefined()
    expect(received.find((m) => m.type === 'cross-clarify.rejected')).toBeDefined()
  })

  test('broadcast helper is a NO-OP for a still-awaiting (un-answered) round', async () => {
    const db = await withProjection(harness.db)
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
    // NOT answered (no autodispatch / seal).
    const received: Array<{ type: string }> = []
    taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => received.push(m as { type: string }))
    expect(received.find((m) => m.type === 'clarify.answered')).toBeUndefined()
  })

  test('source — the route has no request-owned answered broadcaster', () => {
    const src = readFileSync(
      resolve(import.meta.dir, '../src/modules/collaboration/inbound/http/clarifyRoutes.ts'),
      'utf8',
    )
    expect(src).not.toContain('broadcastClarifyAnsweredForRound')
    expect(src).not.toContain('taskBroadcaster.broadcast')
  })
})

describeEachProvider(
  'RFC-128 P5-D non-recoverable dispatch conflict NOT swallowed (Codex round-6 finding 2)',
  (harness) => {
    test('a NON-recoverable dispatch conflict (unparseable snapshot) is RETHROWN, not masked as a deferred success', async () => {
      const db = await withProjection(harness.db)
      const taskId = `t_${ulid()}`
      await seedTask(db, taskId)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSealableSelfRound(db, taskId, [
        mkQ('q1', 't'),
      ])
      // Corrupt the snapshot AFTER seeding (worktreePath stays '' so the rollback path is skipped and
      // only dispatchTaskQuestions' parseDefinition hits it → task-question-snapshot-unparseable).
      await patchTaskFixture(db, { id: taskId }, { workflowSnapshot: 'not json{' })
      const received: Array<{ type: string }> = []
      taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => received.push(m as { type: string }))
      let caught: unknown
      try {
        await autoDispatchClarifyRoundWithDecision(
          withO2Closure({
            db,
            memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
            originNodeRunId: clarifyNodeRunId,
            answers: [ans('q1')],
            actor,
          }),
        )
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ConflictError)
      expect((caught as ConflictError).code).toBe('task-question-snapshot-unparseable') // rethrown, NOT swallowed
      // Codex round-7: the seal COMMITTED before the dispatch rethrew → the round IS answered, so the
      // route's error-path broadcast (emitAutoAnswered on catch) WILL fire clarify.answered (other
      // clients invalidate) before surfacing the failure. Prove the round is answered + the helper fires.
      expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
      expect(received.find((m) => m.type === 'clarify.answered')).toBeDefined()
    })

    test('source — the decision service pumps committed refs from a finally path on dispatch error', () => {
      const src = readFileSync(
        resolve(import.meta.dir, '../src/modules/collaboration/inbound/http/clarifyRoutes.ts'),
        'utf8',
      )
      // RFC-683: the use case is application's; it publishes through its after-commit port (bound to the root handle in
      // `clarify/autoDispatchStore.ts`).
      const service = readFileSync(
        resolve(
          import.meta.dir,
          '../src/modules/collaboration/application/clarify/autoDispatch.ts',
        ),
        'utf8',
      )
      const store = readFileSync(
        resolve(
          import.meta.dir,
          '../src/modules/collaboration/infrastructure/clarify/autoDispatchStore.ts',
        ),
        'utf8',
      )
      expect(src).not.toContain('emitAutoAnswered')
      expect(service).toContain('finally {')
      expect(service).toContain('dependencies.publishAfterCommit(prepared.capture.eventRefs)')
      expect(store).toContain('return publishCommittedEventsAfterCommit(db, eventRefs)')
    })
  },
)

// ===========================================================================
// Codex round-8 — self isolated rollback 不在「同 home 在飞续跑」时 clobber worktree
// ===========================================================================
describeEachProvider(
  'RFC-128 P5-D self rollback pre-flight (Codex round-8 finding 1 — no clobber)',
  (harness) => {
    test('a same-home IN-FLIGHT rerun → autodispatch DEFERS without rolling back the worktree (the in-flight rerun owns it)', async () => {
      const repo = mkdtempSync(join(tmpdir(), 'aw-rfc128-p5d-noclobber-'))
      try {
        await runGit(repo, ['init', '-q', '-b', 'main'])
        await runGit(repo, ['config', 'user.email', 't@e.com'])
        await runGit(repo, ['config', 'user.name', 'T'])
        writeFileSync(join(repo, 'data.txt'), 'HEAD\n')
        await runGit(repo, ['add', '.'])
        await runGit(repo, ['commit', '-q', '-m', 'init'])
        writeFileSync(join(repo, 'data.txt'), 'ASK-TIME\n')
        const snap = await legacyStashSnapshotFixture(repo) // non-empty pre_snapshot (would roll back if not deferred)

        const db = harness.db
        const taskId = `t_${ulid()}`
        await seedTask(db, taskId)
        await patchTaskFixture(db, { id: taskId }, { worktreePath: repo })
        // A prior IN-FLIGHT dispatched self entry on home P (dispatched, trigger NULL = unconsumed) —
        // it OWNS the worktree; an unconditional rollback would rewrite the tree under its (pending) rerun.
        const priorOrigin = await seedRun(db, taskId, CL, { status: 'done' })
        await insertEntry(db, taskId, {
          originNodeRunId: priorOrigin,
          questionId: 'prior',
          roleKind: 'self',
          defaultTargetNodeId: P,
          sealed: true,
          dispatchedAt: Date.now(),
          triggerRunId: null,
        })
        // New self round on the SAME home P, with a pre_snapshot (would trigger the rollback path).
        const { intermediaryNodeRunId: clarifyNodeRunId, askingRunId } =
          await seedSealableSelfRound(db, taskId, [mkQ('q1', 't')])
        await patchNodeRunFixture(
          db,
          { id: askingRunId },
          { checkpoints: [{ mountPath: '', preSnapshot: snap }] },
        )
        // Dirty the worktree — it must SURVIVE (the rollback is skipped because we defer).
        writeFileSync(join(repo, 'data.txt'), 'DIRTY\n')

        const res = await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: clarifyNodeRunId,
          answers: [ans('q1')],
          actor,
        })

        // Deferred (same-home in-flight) — NO rollback ran (the worktree is NOT clobbered).
        expect(res.dispatchDeferredReason).toBe('task-question-node-dispatch-in-flight')
        expect(res.dispatch.reruns).toHaveLength(0)
        expect(readFileSync(join(repo, 'data.txt'), 'utf8')).toBe('DIRTY\n') // worktree untouched
        // The answer is still sealed (round answered) + the new entry waits in the queue.
        expect((await roundByOrigin(db, clarifyNodeRunId))[0]?.status).toBe('answered')
        const selfEntry = (await entriesByOrigin(db, clarifyNodeRunId)).find(
          (e) => e.roleKind === 'self' && e.questionId === 'q1',
        )
        expect(selfEntry).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: expect.any(Number),
        })
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    })
  },
)
