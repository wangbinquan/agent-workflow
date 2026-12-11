// RFC-688 (RFC-294 S15 batch 7a) — the question board's use cases that moved to collaboration's application layer, under
// the signatures the suites called at HEAD a7c921f7f (`infrastructure/taskQuestions.ts`): each wrapper builds the
// production adapters with the production factories (`infrastructure/questions/taskQuestionBoardStore.ts`, the ones the
// route adapter's entry and the question dispatch use) on the caller's handle, then runs the use case. RFC-689 adds the
// question dispatch's wrappers here.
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
import type { TaskQuestionPhase } from '@agent-workflow/shared'
import { taskExecutionParticipants as defaultTaskExecutionParticipants } from './taskExecutionParticipantBindings'

export type {
  CreateManualTaskQuestionInput,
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
