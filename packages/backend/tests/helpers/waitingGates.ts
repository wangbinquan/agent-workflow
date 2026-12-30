// RFC-746 D — what waits in a database while the program is not running: questions of an agent that were not put to anybody
// yet, a question a person wrote for a node, an answer whose continuation has not begun. Each comes with the step that goes on
// with it, so that a case can let another database, or the same one after its rows were changed, take that step.
import { expect } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { createManualQuestionOpen } from '@/modules/collaboration/application/commandEntries'
import {
  ClarifyGateOpenPreparation,
  type PrepareClarifyGateOpenInput,
} from '@/modules/collaboration/application/prepareClarifyGateOpen'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { DatabaseClarifyQuestionSnapshotReader } from '@/modules/collaboration/infrastructure/clarifyQuestionSnapshotReader'
import { createCollaborationCommandContext } from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import { DatabaseHumanGateOperationPersistence } from '@/modules/collaboration/infrastructure/humanGateOperationPersistence'
import {
  composeHumanGateTaskLockPort,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { DatabaseHumanGateTaskLifecyclePersistence } from '@/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

import {
  autoDispatchClarifyRound,
  finishCommittedClarifyAutoDispatch,
  prepareClarifyDecision,
} from './clarifyUseCases'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { createSqliteMemoryDistillEnqueuer } from './memoryDistill'
import { nodeRunFixture, readTaskFixtures, taskFixture } from './model'
import { withO2Closure } from './o2Closure'
import {
  DESIGNER,
  DISPATCH_ACTOR,
  freshTaskId,
  mkQ,
  seedRound,
  seedRun,
  seedTask,
} from './questionDispatchFixture'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'

export const NOW = 1_790_000_000_000

export function operationsOf(db: PersistenceDb): DatabaseHumanGateOperationPersistence {
  return new DatabaseHumanGateOperationPersistence(
    databaseSessionFor(db),
    composeHumanGateTaskLockPort,
    { historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions },
  )
}

export function gatesOf(db: PersistenceDb): DatabaseHumanGateTaskLifecyclePersistence {
  return new DatabaseHumanGateTaskLifecyclePersistence(
    db,
    createTaskRuntimeLifecyclePersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    }),
    {
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    },
  )
}

export async function statusOf(db: PersistenceDb, taskId: string): Promise<string | undefined> {
  return (await readTaskFixtures(db, { id: taskId }))[0]?.status
}

async function taskRevisionOf(db: PersistenceDb, taskId: string): Promise<number> {
  return (await readTaskFixtures(db, { id: taskId }))[0]!.lifecycleEventRevision
}

export interface RunningTask {
  readonly taskId: string
  /** The run of the agent whose text the case is about. */
  readonly writerRunId: string
  readonly taskRevision: number
}

export async function seedRunningTask(
  db: PersistenceDb,
  shardKey: string | null = null,
): Promise<RunningTask> {
  const taskId = `t_${ulid()}`
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-rfc746',
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    workflowVersion: 1,
    repoPath: '/tmp/rfc746',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: NOW - 1_000,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
    ]),
  })
  const writerRunId = ulid()
  await nodeRunFixture(db, {
    id: writerRunId,
    taskId,
    nodeId: 'writer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    shardKey,
  })
  return { taskId, writerRunId, taskRevision: await taskRevisionOf(db, taskId) }
}

/** What the task asks for each time it comes to this point: the questions as the output of the agent has them. */
export async function prepareClarifyOpening(db: PersistenceDb, task: RunningTask, text: string) {
  const questions = [{ id: `q-${text}`, title: `Which ${text}?` }]
  const input: PrepareClarifyGateOpenInput = {
    taskId: task.taskId,
    kind: 'self',
    askingNodeId: 'writer',
    askingNodeRunId: task.writerRunId,
    askingShardKey: text,
    intermediaryNodeId: 'clarify',
    targetConsumerNodeId: null,
    parentNodeRunId: null,
    loopIter: 0,
    iteration: 0,
    questionsJson: JSON.stringify(questions),
    questions,
    truncationWarningsJson: null,
    sourceSnapshotDigest: 'a'.repeat(64),
    idempotencyKey: `open:${task.writerRunId}`,
    expectedTaskRevision: task.taskRevision,
    now: NOW,
  }
  const opening = await new ClarifyGateOpenPreparation(
    operationsOf(db),
    new DatabaseClarifyQuestionSnapshotReader(db),
  ).prepare(input)
  if (opening.kind !== 'prepared') throw new Error('the round is open already')
  return opening
}

/** A question of a person for the node, which stops the task as soon as the task looks for one. */
export function askNode(db: PersistenceDb, taskId: string, text: string) {
  return createManualQuestionOpen(createCollaborationCommandContext(withO2Closure({ db })), {
    taskId,
    title: `Look at ${text}`,
    body: `It says ${text}.`,
    targetNodeId: 'writer',
    actorUserId: 'user-rfc746',
    now: NOW,
  })
}

/** The answer of a person that is kept; the program ended before anything went on with it. */
export interface WaitingAnswer {
  readonly taskId: string
  readonly originNodeRunId: string
  readonly operationId: string
  readonly continuationRef: string
}

export async function answerAndStop(db: PersistenceDb, text: string): Promise<WaitingAnswer> {
  const taskId = freshTaskId()
  await seedTask(db, taskId)
  await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
  const { roundId, origin } = await seedRound(
    db,
    taskId,
    'self',
    [{ ...mkQ('q1'), title: `Which ${text}?` }],
    { status: 'awaiting_human' },
  )
  const answers = [
    {
      questionId: 'q1',
      selectedOptionIndices: [0],
      selectedOptionLabels: ['A'],
      customText: `Like ${text}.`,
    },
  ]
  const directive = 'continue' as const
  const prepared = await prepareClarifyDecision(
    withO2Closure({
      db,
      taskId,
      originNodeRunId: origin,
      roundId,
      actorUserId: DISPATCH_ACTOR.userId,
      actorRole: DISPATCH_ACTOR.role,
      answers,
      directive,
      taskRevision: await taskRevisionOf(db, taskId),
      decision: { idempotencyKey: `answer:${origin}` },
    }),
  )
  const stop = 'the program ends here'
  await expect(
    autoDispatchClarifyRound({
      taskExecutionParticipants,
      db,
      memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
      originNodeRunId: origin,
      answers,
      directive,
      actor: DISPATCH_ACTOR,
      committedOperationId: prepared.operationId,
      decisionParticipant: prepared.participant,
      afterSealCommit: async () => {
        throw new Error(stop)
      },
    }),
  ).rejects.toThrow(stop)
  const { taskExecutionIntents } = tablesOf(db)
  const intents = await db
    .select({ id: taskExecutionIntents.id })
    .from(taskExecutionIntents)
    .where(eq(taskExecutionIntents.taskId, taskId))
  expect(intents).toHaveLength(1)
  return {
    taskId,
    originNodeRunId: origin,
    operationId: prepared.operationId,
    continuationRef: intents[0]!.id,
  }
}

/** Goes on with that answer: the node that asked runs again. */
export async function goOnWithAnswer(db: PersistenceDb, answer: WaitingAnswer) {
  const { dispatch } = await finishCommittedClarifyAutoDispatch({
    taskExecutionParticipants,
    db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
    operationId: answer.operationId,
    expectedTaskId: answer.taskId,
    expectedOriginNodeRunId: answer.originNodeRunId,
    expectedContinuationRef: answer.continuationRef,
  })
  return dispatch.reruns.map(({ targetNodeId }) => targetNodeId)
}
