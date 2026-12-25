// RFC-654 (RFC-294 S17 batch 1) — task execution and collaboration read and write each other's rows through the owner's ports.
//
// Behaviour on both providers: each owner port returns what the removed query returned (the removed query is inlined below as
// the oracle), and the deletion participant writes inside the caller's transaction. Source: the order of the deletion steps, the
// boot step's participant and the port record being required at construction (`WIRING`, with a control).
// That neither module references the other's tables is rfc317-table-ownership's rule.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { ulid } from 'ulid'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import {
  composeHumanGateOpenParticipantFactory,
  composeTaskCollaborationReads,
} from '@/modules/collaboration/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { createActiveUserReads } from '@/modules/identity-access/composition/activeUserReads'
import { createRecoveryEventRows } from '@/modules/system-operations/composition/recoveryEventRows'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { createClarifyContinuationConvergence } from '@/modules/collaboration/infrastructure/clarifyContinuationConvergence'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { DrizzleReviewNodeReviewerStore } from '@/modules/collaboration/infrastructure/reviewNodeReviewerStore'
import { DrizzleTaskExecutionIntentPersistence } from '@/modules/task-execution/infrastructure/taskExecutionIntentPersistence'
import { DrizzleTaskEngineApplicationPersistence } from '@/modules/task-execution/infrastructure/taskEngineApplicationPersistence'
import {
  createTaskExecutionOwnReadModels,
  createTaskExecutionReadModels,
} from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import type { createTaskIdleTimeoutPersistence } from '@/modules/task-execution/infrastructure/taskIdleTimeoutPersistence'
import type { TaskExecutionPersistenceDependencies } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { isLegacyTaskGateContinuationPayload } from '@/modules/task-execution/domain/humanGateContinuation'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture } from './helpers/model'
import { seedUsers } from './helpers/observationSeed'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/modules/'
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')

// Compile-time: each of these is a required argument (no optional fallback, so a missing binding cannot surface at
// run time — a child task would silently lose its members if the drive snapshot fell back to an empty list).
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type ReadPortsRequired =
  Omit<
    TaskExecutionPersistenceDependencies,
    'collaborationReads'
  > extends TaskExecutionPersistenceDependencies
    ? 'optional'
    : 'required'
type DriveArgs = ConstructorParameters<typeof DrizzleTaskEngineApplicationPersistence>
type ReadModelArgs = Parameters<typeof createTaskExecutionReadModels>
type IdleArgs = Parameters<typeof createTaskIdleTimeoutPersistence>

const WIRING = {
  // the replaced sites go through the owner ports, in the original order
  daemonSession: {
    at: 'packages/backend/src/bootstrap/daemonSession.ts',
    says: ['taskExecutionIntents.listPendingGateContinuations()'],
  },
  daemonApplication: {
    at: 'packages/backend/src/bootstrap/daemonApplication.ts',
    says: [
      /effects: input\.taskDeletionEffects,(?:\s*\/\/[^\n]*\n)*\s*collaboration: createTaskDeletionCollaborationParticipantInTx,/,
      // #12: the daemon's idle-timeout reaper reads committed decisions through collaboration's facts.
      // RFC-665: system operations' recovery event rows (the reap audit) follow as the third argument.
      /createTaskIdleTimeoutPersistence\(\s*input\.db,\s*composeTaskRecoveryHumanGateFacts\(input\.db\),\s*createRecoveryEventRows,\s*\)/,
    ],
  },
  // #1: the projection's text events are task-execution's in-transaction participant on the same tx.
  humanGateOpenFactory: {
    at: `${SRC}collaboration/infrastructure/humanGateOpenFactory.ts`,
    says: [/input\.historyRestrictions,\s*input\.taskPersistenceInTransaction\(tx\),\s*\)/],
  },
  // #8: collaboration finds the review gate in its own documents and asks task-execution only for the owner.
  reviewNodeReviewers: {
    at: `${SRC}collaboration/application/reviewNodeReviewers.ts`,
    says: [
      'deps.reviewerStore.reviewGateOf(nodeRunId)',
      'deps.taskExecutionReadModels.taskOwners.find(gate.taskId)',
    ],
    never: ['reviewGateSubjects'],
  },
  humanGateOpenParticipant: {
    at: `${SRC}collaboration/infrastructure/humanGateOpenParticipant.ts`,
    times: { 'textEvents.appendTextEvent({': 2 },
  },
  // The members and the feedback go first, then the statistics and the task rows, in one transaction.
  taskDeleteRecovery: {
    at: `${SRC}task-execution/infrastructure/taskDeleteRecovery.ts`,
    says: [
      /collaboration\.members\(cascadeIds\)[\s\S]*collaboration\.deleteFeedback\(cascadeIds\)[\s\S]*input\.observation\.deletedInTx\(tx[\s\S]*tx\.delete\(tasks\)\.where\(eq\(tasks\.id, input\.rootTaskId\)\)/,
    ],
  },
  taskArchiveContentCoordinator: {
    at: `${SRC}task-execution/infrastructure/taskArchiveContentCoordinator.ts`,
    says: [
      /await collaboration\.deleteFeedback\(tx, chunk\)[\s\S]*await tx\.delete\(tasks\)\.where\(inArray\(tasks\.id, chunk\)\)/,
    ],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-654 — the twelve task-execution ↔ collaboration crossings stay closed', () => {
  test('the replaced sites go through the owner ports, in the original order', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })

  test('the collaboration read ports are required wherever they are consumed', () => {
    const readPorts: ReadPortsRequired = 'required'
    const drive: RequiredArgument<DriveArgs, [DriveArgs[0]]> = 'required'
    const readModels: RequiredArgument<ReadModelArgs, [ReadModelArgs[0]]> = 'required'
    const idle: RequiredArgument<IdleArgs, [IdleArgs[0]]> = 'required'
    expect([readPorts, drive, readModels, idle]).toEqual([
      'required',
      'required',
      'required',
      'required',
    ])
    // The bundle collaboration composes is the record task-execution takes, with membership as its own port.
    const composition = read(`${SRC}collaboration/composition.ts`)
    expect(composition).toContain(
      'members: composeTaskMembershipFactsPort(createTaskMembershipFacts(db)),',
    )
  })
})

async function seedTask(db: PersistenceDb, ownerUserId: string | null = null) {
  const id = ulid()
  await taskFixture(db, {
    id,
    workflowId: 'workflow',
    workflowSnapshot: '{}',
    repoPath: '/repo',
    worktreePath: '/worktree',
    baseBranch: 'main',
    branch: 'task',
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    ownerUserId,
  })
  return id
}

async function seedReviewDocument(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly taskId: string
    readonly reviewNodeRunId: string
    readonly decision: 'pending' | 'approved'
    readonly versionIndex: number
  },
) {
  const { docVersions } = tablesOf(db)
  await insertOne(db, docVersions, {
    id: input.id,
    taskId: input.taskId,
    reviewNodeId: 'review-1',
    reviewNodeRunId: input.reviewNodeRunId,
    sourceNodeId: 'agent-1',
    sourcePortName: 'result',
    versionIndex: input.versionIndex,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', `docs/${input.id}.md`)),
    decision: input.decision,
    createdAt: 1,
  })
}

async function seedQuestion(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly taskId: string
    readonly originNodeRunId: string
    readonly sealedAt: number | null
    readonly dispatchedAt: number | null
    readonly confirmation?: 'open' | 'confirmed'
  },
) {
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id: input.id,
    taskId: input.taskId,
    originNodeRunId: input.originNodeRunId,
    questionId: input.id,
    questionTitle: input.id,
    sourceKind: 'cross',
    roleKind: 'questioner',
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: 'questioner',
    confirmation: input.confirmation ?? 'open',
    sealedAt: input.sealedAt,
    dispatchedAt: input.dispatchedAt,
    dispatchedBy: input.dispatchedAt === null ? null : 'u-collab',
    triggerRunId: null,
    createdAt: 1,
    updatedAt: 1,
  })
}

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id))

describeEachProvider(
  'RFC-654 — owner ports return what the removed queries returned',
  (harness) => {
    test('#2 pending gate continuations: same rows, same order, legacy payloads skipped', async () => {
      const db = harness.db
      const taskA = await seedTask(db)
      const taskB = await seedTask(db)
      const taskC = await seedTask(db)
      const taskD = await seedTask(db)
      const { taskExecutionIntents } = tablesOf(db)
      const intent = (id: string, taskId: string, createdAt: number, payloadJson: string) =>
        insertOne(db, taskExecutionIntents, {
          id,
          taskId,
          kind: 'gate-continuation',
          state: 'pending',
          source: 'rest',
          requestHash: `h_${id}`,
          payloadJson,
          executionLineageId: taskId,
          continuationSlotKey: `${taskId}:gate`,
          slotPathJson: '[]',
          expectedTaskRevision: 1,
          createdAt,
          updatedAt: createdAt,
        })
      // createdAt decides first (b before a and c), the id breaks the a/c tie, and the legacy resume payload is skipped.
      await intent('intent-c', taskC, 5, JSON.stringify({ v: 2, gateRef: 'g', operationId: 'op' }))
      await intent('intent-a', taskA, 5, JSON.stringify({ v: 2, gateRef: 'g', operationId: 'op' }))
      await intent('intent-b', taskB, 4, JSON.stringify({ v: 2, gateRef: 'g', operationId: 'op' }))
      await intent('intent-legacy', taskD, 3, '{"event":"resume","v":1}')
      // The removed collaboration query, verbatim.
      const oracle = (
        await db
          .select({
            taskId: taskExecutionIntents.taskId,
            continuationRef: taskExecutionIntents.id,
            payloadJson: taskExecutionIntents.payloadJson,
          })
          .from(taskExecutionIntents)
          .where(
            and(
              eq(taskExecutionIntents.kind, 'gate-continuation'),
              eq(taskExecutionIntents.state, 'pending'),
            ),
          )
          .orderBy(asc(taskExecutionIntents.createdAt), asc(taskExecutionIntents.id))
      )
        .filter((row) => !isLegacyTaskGateContinuationPayload(row.payloadJson))
        .map(({ taskId, continuationRef }) => ({ taskId, continuationRef }))
      const listed = await new DrizzleTaskExecutionIntentPersistence(
        db,
      ).listPendingGateContinuations()
      expect(listed).toEqual(oracle)
      expect(listed.map((row) => row.continuationRef)).toEqual(['intent-b', 'intent-a', 'intent-c'])
    })

    test('#6 #7 lifecycle documents and questions, and the pending-document probe', async () => {
      const db = harness.db
      const [taskA, taskB, taskC] = [await seedTask(db), await seedTask(db), await seedTask(db)]
      for (const [run, taskId] of [
        ['run-a', taskA],
        ['run-b', taskB],
        ['run-c', taskC],
      ] as const) {
        await nodeRunFixture(db, {
          id: run,
          taskId,
          nodeId: 'review-1',
          status: 'awaiting_review',
          retryIndex: 0,
          startedAt: 1,
        })
      }
      await seedReviewDocument(db, {
        id: 'doc-a1',
        taskId: taskA,
        reviewNodeRunId: 'run-a',
        decision: 'pending',
        versionIndex: 1,
      })
      await seedReviewDocument(db, {
        id: 'doc-a2',
        taskId: taskA,
        reviewNodeRunId: 'run-a',
        decision: 'approved',
        versionIndex: 2,
      })
      await seedReviewDocument(db, {
        id: 'doc-b1',
        taskId: taskB,
        reviewNodeRunId: 'run-b',
        decision: 'approved',
        versionIndex: 1,
      })
      await seedReviewDocument(db, {
        id: 'doc-c1',
        taskId: taskC,
        reviewNodeRunId: 'run-c',
        decision: 'pending',
        versionIndex: 1,
      })
      await seedQuestion(db, {
        id: 'q-a1',
        taskId: taskA,
        originNodeRunId: 'run-a',
        sealedAt: 2,
        dispatchedAt: null,
      })
      await seedQuestion(db, {
        id: 'q-b1',
        taskId: taskB,
        originNodeRunId: 'run-b',
        sealedAt: 2,
        dispatchedAt: 3,
      })
      await seedQuestion(db, {
        id: 'q-c1',
        taskId: taskC,
        originNodeRunId: 'run-c',
        sealedAt: null,
        dispatchedAt: null,
      })
      const facts = composeTaskCollaborationReads(db, taskExecutionParticipants).recovery
      const { docVersions, taskQuestions } = tablesOf(db)
      const taskIds = [taskA, taskB]
      // The removed task-execution queries (taskRecoveryOperations.ts at 432f3f5a6, :253-262 and :280-293), verbatim.
      const documentOracle = await db
        .select({
          taskId: docVersions.taskId,
          id: docVersions.id,
          reviewNodeRunId: docVersions.reviewNodeRunId,
          reviewNodeId: docVersions.reviewNodeId,
          versionIndex: docVersions.versionIndex,
          decision: docVersions.decision,
        })
        .from(docVersions)
        .where(inArray(docVersions.taskId, taskIds))
      const questionOracle = await db
        .select({
          taskId: taskQuestions.taskId,
          originNodeRunId: taskQuestions.originNodeRunId,
          sourceKind: taskQuestions.sourceKind,
          roleKind: taskQuestions.roleKind,
          confirmation: taskQuestions.confirmation,
          dispatchedAt: taskQuestions.dispatchedAt,
          triggerRunId: taskQuestions.triggerRunId,
          defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
          overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
        })
        .from(taskQuestions)
        .where(inArray(taskQuestions.taskId, taskIds))
      expect(byId(await facts.lifecycleDocumentVersions(taskIds))).toEqual(byId(documentOracle))
      expect(documentOracle.map((row) => row.id).sort()).toEqual(['doc-a1', 'doc-a2', 'doc-b1'])
      const byOrigin = <T extends { readonly originNodeRunId: string }>(rows: readonly T[]) =>
        [...rows].sort((a, b) => a.originNodeRunId.localeCompare(b.originNodeRunId))
      expect(byOrigin(await facts.lifecycleQuestions(taskIds))).toEqual(byOrigin(questionOracle))
      expect(questionOracle).toHaveLength(2)
      // The pending-document probe (:520-527 at 432f3f5a6): any pending version of the task.
      const pendingOracle = async (taskId: string) =>
        (
          await db
            .select({ id: docVersions.id })
            .from(docVersions)
            .where(and(eq(docVersions.taskId, taskId), eq(docVersions.decision, 'pending')))
            .limit(1)
        ).length > 0
      for (const taskId of [taskA, taskB, taskC, 'missing-task']) {
        expect(await facts.hasPendingDocVersion(taskId)).toBe(await pendingOracle(taskId))
      }
      expect([
        await facts.hasPendingDocVersion(taskA),
        await facts.hasPendingDocVersion(taskB),
      ]).toEqual([true, false])
    })

    test('#10 undispatched clarify work: sealed, open and undispatched only', async () => {
      const db = harness.db
      const taskId = await seedTask(db)
      await seedQuestion(db, {
        id: 'q-sealed',
        taskId,
        originNodeRunId: 'run-1',
        sealedAt: 2,
        dispatchedAt: null,
      })
      await seedQuestion(db, {
        id: 'q-dispatched',
        taskId,
        originNodeRunId: 'run-2',
        sealedAt: 2,
        dispatchedAt: 3,
      })
      await seedQuestion(db, {
        id: 'q-unsealed',
        taskId,
        originNodeRunId: 'run-3',
        sealedAt: null,
        dispatchedAt: null,
      })
      await seedQuestion(db, {
        id: 'q-confirmed',
        taskId,
        originNodeRunId: 'run-4',
        sealedAt: 2,
        dispatchedAt: null,
        confirmation: 'confirmed',
      })
      const convergence = createClarifyContinuationConvergence({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: {} as never,
        clarifyFollowups: createClarifyFollowupActivity(),
      })
      const { taskQuestions } = tablesOf(db)
      // The removed pre-drive query (gateContinuationPreDrivePersistence.ts at 432f3f5a6, :57-75), verbatim.
      const oracle = async (originNodeRunId: string) =>
        (
          await db
            .select({ id: taskQuestions.id })
            .from(taskQuestions)
            .where(
              and(
                eq(taskQuestions.taskId, taskId),
                eq(taskQuestions.originNodeRunId, originNodeRunId),
                eq(taskQuestions.confirmation, 'open'),
                isNotNull(taskQuestions.sealedAt),
                isNull(taskQuestions.dispatchedAt),
              ),
            )
            .limit(1)
        )[0] !== undefined
      const results: boolean[] = []
      for (const originNodeRunId of ['run-1', 'run-2', 'run-3', 'run-4', 'run-none']) {
        const value = await convergence.hasUndispatchedWork({ taskId, originNodeRunId })
        expect(value).toBe(await oracle(originNodeRunId))
        results.push(value)
      }
      expect(results).toEqual([true, false, false, false, false])
    })

    test('#9 #11 membership: the drive snapshot rows and the probe, observers included', async () => {
      const db = harness.db
      await seedUsers(
        db,
        [
          { id: 'u-owner', role: 'user' },
          { id: 'u-collab', role: 'user' },
          { id: 'u-observer', role: 'user' },
        ],
        1,
      )
      const taskA = await seedTask(db, 'u-owner')
      const taskB = await seedTask(db, 'u-owner')
      const { taskCollaborators } = tablesOf(db)
      const member = (taskId: string, userId: string, role: 'collaborator' | 'observer') =>
        insertOne(db, taskCollaborators, { taskId, userId, role, addedBy: 'u-owner', addedAt: 1 })
      await member(taskA, 'u-collab', 'collaborator')
      await member(taskA, 'u-observer', 'observer')
      await member(taskB, 'u-collab', 'collaborator')
      const members = composeTaskCollaborationReads(db, taskExecutionParticipants).members
      const byUser = <T extends { readonly userId: string | null }>(rows: readonly T[]) =>
        [...rows].sort((a, b) => (a.userId ?? '').localeCompare(b.userId ?? ''))
      // The removed drive-snapshot query (taskEngineApplicationPersistence.ts at 432f3f5a6, :39-42), verbatim.
      const rowsOracle = (taskId: string) =>
        db
          .select({ userId: taskCollaborators.userId, role: taskCollaborators.role })
          .from(taskCollaborators)
          .where(eq(taskCollaborators.taskId, taskId))
      for (const taskId of [taskA, taskB, 'missing-task']) {
        expect(byUser(await members.taskMembers(taskId))).toEqual(byUser(await rowsOracle(taskId)))
      }
      expect(byUser(await members.taskMembers(taskA))).toEqual([
        { userId: 'u-collab', role: 'collaborator' },
        { userId: 'u-observer', role: 'observer' },
      ])
      const drive = await new DrizzleTaskEngineApplicationPersistence(db, members).load(taskA)
      expect(byUser(drive?.collaborators ?? [])).toEqual(byUser(await rowsOracle(taskA)))
      // The composed persistence hands the same port to its drive and read models (no stand-in at the composition site).
      const composed = createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        collaborationReads: composeTaskCollaborationReads(db, taskExecutionParticipants),
        activeUsers: createActiveUserReads,
        recoveryEvents: createRecoveryEventRows,
      })
      const composedDrive = await composed.drive.load(taskA)
      expect(byUser(composedDrive?.collaborators ?? [])).toEqual(byUser(await rowsOracle(taskA)))
      expect(
        await composed.reads.portArtifacts.find({
          actor: { userId: 'u-observer', canReadAllTasks: false },
          taskId: taskA,
          nodeRunId: 'no-run',
          portName: 'result',
        }),
      ).toEqual({ status: 'node-run-not-found' })
      // The removed port-artifact probe (taskExecutionReadModels.ts at 432f3f5a6, :324-336): any membership row.
      const probeOracle = async (taskId: string, userId: string) =>
        (
          await db
            .select({ taskId: taskCollaborators.taskId })
            .from(taskCollaborators)
            .where(and(eq(taskCollaborators.taskId, taskId), eq(taskCollaborators.userId, userId)))
            .limit(1)
        )[0] !== undefined
      for (const [taskId, userId, expected] of [
        [taskA, 'u-collab', true],
        [taskA, 'u-observer', true],
        [taskB, 'u-observer', false],
        [taskA, 'u-owner', false],
      ] as const) {
        expect(await members.hasMembership(taskId, userId)).toBe(expected)
        expect(await probeOracle(taskId, userId)).toBe(expected)
      }
      // Through the read model: an observer sees the task; a stranger gets the same not-found as a missing task.
      const reads = createTaskExecutionReadModels(db, members)
      const lookup = (userId: string) =>
        reads.portArtifacts.find({
          actor: { userId, canReadAllTasks: false },
          taskId: taskA,
          nodeRunId: 'no-run',
          portName: 'result',
        })
      expect(await lookup('u-observer')).toEqual({ status: 'node-run-not-found' })
      expect(await lookup('u-stranger')).toEqual({ status: 'task-not-found' })
    })

    test('#12 committed decisions: committed `decide` operations only', async () => {
      const db = harness.db
      const [taskA, taskB] = [await seedTask(db), await seedTask(db)]
      const { collaborationGateOperations } = tablesOf(db)
      const operation = async (
        taskId: string,
        name: string,
        operationKind: 'decide' | 'open',
        committedAt: number | null,
      ) =>
        insertOne(db, collaborationGateOperations, {
          id: `gate-${name}`,
          taskId,
          gateKind: 'review',
          operationKind,
          gateRef: `ref-${name}`,
          idempotencyKey: `idem-${name}`,
          requestHash: 'hash',
          expectedTaskRevision: 1,
          expectedGateRevision: 1,
          state: committedAt === null ? 'preparing' : 'committed',
          createdAt: 1,
          updatedAt: 1,
          committedAt,
          ...(committedAt === null ? {} : { resultGateRevision: 2, receiptJson: '{}' }),
        })
      await operation(taskA, 'a-decide', 'decide', 10)
      await operation(taskA, 'a-preparing', 'decide', null)
      await operation(taskA, 'a-open', 'open', 20)
      await operation(taskB, 'b-decide', 'decide', 30)
      const facts = composeTaskCollaborationReads(db, taskExecutionParticipants).recovery
      // The removed idle-timeout query (taskIdleTimeoutPersistence.ts at 432f3f5a6, :158-173), verbatim.
      const oracle = await db
        .select({
          taskId: collaborationGateOperations.taskId,
          committedAt: collaborationGateOperations.committedAt,
        })
        .from(collaborationGateOperations)
        .where(
          and(
            inArray(collaborationGateOperations.taskId, [taskA, taskB]),
            eq(collaborationGateOperations.operationKind, 'decide'),
            isNotNull(collaborationGateOperations.committedAt),
          ),
        )
      const byTime = <T extends { readonly committedAt: number | null }>(rows: readonly T[]) =>
        [...rows].sort((a, b) => (a.committedAt ?? 0) - (b.committedAt ?? 0))
      const listed = byTime(await facts.committedDecisionTimes([taskA, taskB]))
      expect(listed).toEqual(byTime(oracle))
      expect(listed).toEqual([
        { taskId: taskA, committedAt: 10 },
        { taskId: taskB, committedAt: 30 },
      ])
    })

    test('#8 review gate: collaboration document + task-execution owner equal the removed join', async () => {
      const db = harness.db
      await seedUsers(db, [{ id: 'u-owner', role: 'user' }], 1)
      const taskId = await seedTask(db, 'u-owner')
      await nodeRunFixture(db, {
        id: 'run-r',
        taskId,
        nodeId: 'review-1',
        status: 'awaiting_review',
        retryIndex: 0,
        startedAt: 1,
      })
      await seedReviewDocument(db, {
        id: 'doc-r1',
        taskId,
        reviewNodeRunId: 'run-r',
        decision: 'approved',
        versionIndex: 1,
      })
      await seedReviewDocument(db, {
        id: 'doc-r2',
        taskId,
        reviewNodeRunId: 'run-r',
        decision: 'pending',
        versionIndex: 2,
      })
      const { docVersions, tasks } = tablesOf(db)
      // The removed read model (taskExecutionReadModels.ts at 432f3f5a6, :128-145), verbatim.
      const oracle = async (nodeRunId: string) =>
        (
          await db
            .select({
              nodeRunId: docVersions.reviewNodeRunId,
              taskId: docVersions.taskId,
              reviewNodeId: docVersions.reviewNodeId,
              taskOwnerUserId: tasks.ownerUserId,
            })
            .from(docVersions)
            .innerJoin(tasks, eq(tasks.id, docVersions.taskId))
            .where(eq(docVersions.reviewNodeRunId, nodeRunId))
            .limit(1)
        )[0] ?? null
      const store = new DrizzleReviewNodeReviewerStore(db)
      const owners = createTaskExecutionOwnReadModels(db).taskOwners
      // `resolveReviewAccess`'s two steps (reviewNodeReviewers.ts), composed back into the old subject.
      const composed = async (nodeRunId: string) => {
        const gate = await store.reviewGateOf(nodeRunId)
        if (gate === null) return null
        const task = await owners.find(gate.taskId)
        if (task === null) return null
        return {
          nodeRunId,
          taskId: gate.taskId,
          reviewNodeId: gate.reviewNodeId,
          taskOwnerUserId: task.ownerUserId,
        }
      }
      for (const nodeRunId of ['run-r', 'missing-run']) {
        expect(await composed(nodeRunId)).toEqual(await oracle(nodeRunId))
      }
      expect(await composed('run-r')).toEqual({
        nodeRunId: 'run-r',
        taskId,
        reviewNodeId: 'review-1',
        taskOwnerUserId: 'u-owner',
      })
      expect(await owners.find('missing-task')).toBeNull()
    })

    test('#3 #4 #5 the deletion participant writes in the caller transaction; archive deletes only its tasks', async () => {
      const db = harness.db
      await seedUsers(db, [{ id: 'u-collab', role: 'user' }], 1)
      const [taskA, taskB] = [await seedTask(db), await seedTask(db)]
      const { taskFeedback, taskCollaborators } = tablesOf(db)
      const feedback = (id: string, taskId: string) =>
        insertOne(db, taskFeedback, {
          id,
          taskId,
          authorUserId: null,
          bodyMd: id,
          createdAt: 1,
          distilled: 0,
          distillJobId: null,
        })
      await feedback('f-a1', taskA)
      await feedback('f-a2', taskA)
      await feedback('f-b1', taskB)
      await insertOne(db, taskCollaborators, {
        taskId: taskA,
        userId: 'u-collab',
        role: 'collaborator',
        addedBy: 'u-collab',
        addedAt: 1,
      })
      const remaining = async () =>
        (await db.select({ id: taskFeedback.id }).from(taskFeedback)).map((row) => row.id).sort()
      const session = databaseSessionFor(db)
      // The removed delete-recovery member read (taskDeleteRecovery.ts at 432f3f5a6, :261-264), verbatim.
      const membersOracle = await db
        .select({ taskId: taskCollaborators.taskId, userId: taskCollaborators.userId })
        .from(taskCollaborators)
        .where(inArray(taskCollaborators.taskId, [taskA, taskB]))
      await expect(
        session.transaction(async (tx) => {
          const participant = createTaskDeletionCollaborationParticipantInTx(tx)
          expect(await participant.members([taskA, taskB])).toEqual(membersOracle)
          await participant.deleteFeedback([taskA])
          throw new Error('rfc654-rollback')
        }),
      ).rejects.toThrow('rfc654-rollback')
      expect(await remaining()).toEqual(['f-a1', 'f-a2', 'f-b1'])
      await session.transaction(async (tx) => {
        await createTaskDeletionCollaborationParticipantInTx(tx).deleteFeedback([taskA])
      })
      expect(await remaining()).toEqual(['f-b1'])
      const archive = composeTaskCollaborationReads(db, taskExecutionParticipants).archive
      await session.transaction(async (tx) => {
        await archive.deleteFeedback(tx, [taskB])
      })
      expect(await remaining()).toEqual([])
    })
  },
)
