// RFC-688 (RFC-294 S15 batch 7a) — the question board's use cases that moved to collaboration's application layer, under
// the signatures the suites called at HEAD a7c921f7f (`infrastructure/taskQuestions.ts`): each wrapper builds the
// production adapters with the production factories (`infrastructure/questions/taskQuestionBoardStore.ts`, the ones the
// route adapter's entry and the question dispatch use) on the caller's handle, then runs the use case.
// RFC-689 (RFC-294 S15 batch 7b) adds the question dispatch's wrappers under the signatures of HEAD fdde7a191's
// `infrastructure/taskQuestionDispatch.ts`, built with the production factories of
// `infrastructure/questions/questionDispatchStore.ts` (the ones the command adapter's and the runtime mechanics' entries,
// and RFC-683's automatic dispatch, use) on the caller's handle.
import {
  confirmTaskQuestion as confirmTaskQuestionUseCase,
  createManualTaskQuestion as createManualTaskQuestionUseCase,
  listTaskQuestions as listTaskQuestionsUseCase,
  reassignTaskQuestion as reassignTaskQuestionUseCase,
  reconcileTaskQuestionsForRound as reconcileTaskQuestionsForRoundUseCase,
  stageTaskQuestion as stageTaskQuestionUseCase,
  type CreateManualTaskQuestionInput,
  type ReassignTaskQuestionAction,
  type TaskQuestionActor,
  type TaskQuestionDTO,
} from '@/modules/collaboration/application/questions/taskQuestionBoard'
import type { TaskQuestionBoardRound } from '@/modules/collaboration/application/ports/taskQuestionBoard'
import {
  buildFrontierMintPlan as buildFrontierMintPlanUseCase,
  dispatchTaskQuestions as dispatchTaskQuestionsUseCase,
  dispatchTaskQuestionsWithDecision as dispatchTaskQuestionsWithDecisionUseCase,
  resolveBorrowForNode as resolveBorrowForNodeUseCase,
  resolveEntryShardKeys as resolveEntryShardKeysUseCase,
  type DispatchTaskQuestionsActor,
  type DispatchTaskQuestionsDecisionArgs,
  type DispatchTaskQuestionsDecisionResult,
} from '@/modules/collaboration/application/questions/questionDispatch'
import type { DispatchTaskQuestionsResult } from '@/modules/collaboration/domain/questionDispatchPlan'
import type { DispatchTaskQuestionsCommittedEventIdentity } from '@/modules/collaboration/application/ports/questionDispatch'
import type { TaskQuestionEntry } from '@/modules/collaboration/application/ports/taskQuestionBoard'
import {
  createQuestionDispatchDependencies,
  createQuestionDispatchReads,
} from '@/modules/collaboration/infrastructure/questions/questionDispatchStore'
import type { CollaborationTaskRolePolicy } from '@/modules/collaboration/application/ports/collaborationTaskRolePolicy'
import type { HumanGateTaskLockPort } from '@/modules/collaboration/composition/required-ports'
import {
  createTaskQuestionBoardDependencies,
  createTaskQuestionBoardReads,
  createTaskQuestionBoardStore,
} from '@/modules/collaboration/infrastructure/questions/taskQuestionBoardStore'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { TaskExecutionPermits } from '@/modules/task-execution/public/participants'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskQuestionPhase, WorkflowDefinition } from '@agent-workflow/shared'
import { taskExecutionParticipants as defaultTaskExecutionParticipants } from './taskExecutionParticipantBindings'

export type {
  CreateManualTaskQuestionInput,
  DispatchTaskQuestionsActor,
  DispatchTaskQuestionsResult,
  ReassignTaskQuestionAction,
  TaskQuestionActor,
  TaskQuestionDTO,
}

/** HEAD's `listTaskQuestions(db, taskExecutionParticipants, taskId, opts?)`. */
export function listTaskQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  opts: { sourceNodeId?: string; phase?: TaskQuestionPhase } = {},
): Promise<TaskQuestionDTO[]> {
  const handle = { db, taskExecutionParticipants }
  return listTaskQuestionsUseCase(
    { reads: createTaskQuestionBoardReads(handle), store: createTaskQuestionBoardStore(handle) },
    taskId,
    opts,
  )
}

/** HEAD's `reconcileTaskQuestionsForRound(db, round)`: one round's entries in their own transaction. */
export function reconcileTaskQuestionsForRound(
  db: PersistenceDb,
  round: TaskQuestionBoardRound,
): Promise<void> {
  return reconcileTaskQuestionsForRoundUseCase(
    {
      store: createTaskQuestionBoardStore({
        db,
        taskExecutionParticipants: defaultTaskExecutionParticipants,
      }),
    },
    round,
  )
}

/** HEAD's `confirmTaskQuestion(db, taskExecutionParticipants, entryId, actor)`. */
export function confirmTaskQuestion(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  entryId: string,
  actor: TaskQuestionActor,
): Promise<void> {
  const handle = { db, taskExecutionParticipants }
  return confirmTaskQuestionUseCase(
    { reads: createTaskQuestionBoardReads(handle), store: createTaskQuestionBoardStore(handle) },
    entryId,
    actor,
  )
}

/** HEAD's `reassignTaskQuestion(db, taskExecutionParticipants, entryId, targetNodeId, actor)`. */
export function reassignTaskQuestion(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  entryId: string,
  targetNodeId: string,
  actor: TaskQuestionActor,
): Promise<ReassignTaskQuestionAction> {
  const handle = { db, taskExecutionParticipants }
  return reassignTaskQuestionUseCase(
    { reads: createTaskQuestionBoardReads(handle), store: createTaskQuestionBoardStore(handle) },
    entryId,
    targetNodeId,
    actor,
  )
}

/** HEAD's `stageTaskQuestion(db, executionPermits, entryId, staged, actor)`: lock B through the given permits. */
export function stageTaskQuestion(
  db: PersistenceDb,
  executionPermits: TaskExecutionPermits,
  entryId: string,
  staged: boolean,
  actor: TaskQuestionActor,
): Promise<void> {
  const handle = { db, taskExecutionParticipants: defaultTaskExecutionParticipants }
  return stageTaskQuestionUseCase(
    {
      reads: createTaskQuestionBoardReads(handle),
      store: createTaskQuestionBoardStore(handle),
      permits: executionPermits,
    },
    entryId,
    staged,
    actor,
  )
}

/** HEAD's `createManualTaskQuestion(db, taskExecutionParticipants, taskId, input, actor, taskLock, …)`. */
export function createManualTaskQuestion(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  input: CreateManualTaskQuestionInput,
  actor: TaskQuestionActor,
  taskLock: HumanGateTaskLockPort,
  historyRestrictions: HistoryRestrictionPort,
  taskRolePolicy: CollaborationTaskRolePolicy,
): Promise<{ id: string }> {
  return createManualTaskQuestionUseCase(
    createTaskQuestionBoardDependencies({
      db,
      taskExecutionParticipants,
      taskLock,
      historyRestrictions,
      taskRolePolicy,
    }),
    taskId,
    input,
    actor,
  )
}

/** HEAD's `dispatchTaskQuestions(db, taskExecutionParticipants, taskId, entryIds, actor, committedEventIdentity?)`. */
export function dispatchTaskQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
): Promise<DispatchTaskQuestionsResult> {
  return dispatchTaskQuestionsUseCase(
    createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
    taskId,
    entryIds,
    actor,
    committedEventIdentity,
  )
}

/** HEAD's `dispatchTaskQuestionsWithDecision(db, taskExecutionParticipants, taskId, entryIds, actor, decision, taskLock, options)`. */
export function dispatchTaskQuestionsWithDecision(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  decision: DispatchTaskQuestionsDecisionArgs,
  taskLock: HumanGateTaskLockPort,
  options: { readonly historyRestrictions: HistoryRestrictionPort },
): Promise<DispatchTaskQuestionsDecisionResult> {
  return dispatchTaskQuestionsWithDecisionUseCase(
    createQuestionDispatchDependencies({ db, taskExecutionParticipants }),
    taskId,
    entryIds,
    actor,
    decision,
    taskLock,
    options,
  )
}

/** HEAD's `resolveBorrowForNode(db, taskExecutionParticipants, taskId, nodeId, iteration, workflowDef)`. */
export function resolveBorrowForNode(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<string | null> {
  return resolveBorrowForNodeUseCase(
    createQuestionDispatchReads({ db, taskExecutionParticipants }),
    taskId,
    nodeId,
    iteration,
    workflowDef,
  )
}

/** HEAD's `buildFrontierMintPlan(db, taskExecutionParticipants, taskId, targetNodeId, borrow, cause, definition, shardKey)`. */
export function buildFrontierMintPlan(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  ...args: Parameters<typeof buildFrontierMintPlanUseCase> extends [unknown, ...infer Rest]
    ? Rest
    : never
): ReturnType<typeof buildFrontierMintPlanUseCase> {
  return buildFrontierMintPlanUseCase(
    createQuestionDispatchReads({ db, taskExecutionParticipants }),
    ...args,
  )
}

/** HEAD's `resolveEntryShardKeys(db, entries)`: the entries' shards, read on the root handle. */
export function resolveEntryShardKeys(
  db: PersistenceDb,
  entries: readonly TaskQuestionEntry[],
): Promise<Map<string, string | null>> {
  return resolveEntryShardKeysUseCase(
    createQuestionDispatchReads({
      db,
      taskExecutionParticipants: defaultTaskExecutionParticipants,
    }),
    entries,
  )
}
