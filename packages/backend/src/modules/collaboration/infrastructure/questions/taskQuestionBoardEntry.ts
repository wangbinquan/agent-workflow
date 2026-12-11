// RFC-688 (RFC-294 S15 batch 7a) — the one module the route adapter (`../collaborationRouteOperations.ts`) loads for the
// board's `questions.*`. HEAD a7c921f7f's adapter awaited a single `import('./taskQuestions')` and called the board
// function; this module binds the board's use cases (`application/questions/taskQuestionBoard.ts`) to the dependencies
// the factory builds (`./taskQuestionBoardStore.ts`), statically, so the adapter still awaits one import and the use case
// starts in the call (RFC-685 implementation gate N1). It holds no statement and decides nothing.
import {
  confirmTaskQuestion,
  createManualTaskQuestion,
  listTaskQuestions,
  reassignTaskQuestion,
  stageTaskQuestion,
  type CreateManualTaskQuestionInput,
  type ReassignTaskQuestionAction,
  type TaskQuestionActor,
  type TaskQuestionDTO,
} from '../../application/questions/taskQuestionBoard'
import type { TaskQuestionPhase } from '@agent-workflow/shared'
import {
  createTaskQuestionBoardDependencies,
  type TaskQuestionBoardDependencyInput,
} from './taskQuestionBoardStore'

/** The board list (its per-round reconcile first) with this call's dependencies. */
export function listQuestions(
  input: TaskQuestionBoardDependencyInput,
  taskId: string,
  opts: { sourceNodeId?: string; phase?: TaskQuestionPhase },
): Promise<TaskQuestionDTO[]> {
  return listTaskQuestions(createTaskQuestionBoardDependencies(input), taskId, opts)
}

/** A manual question (its gate opened on the command context the dependencies build). */
export function createManualQuestion(
  input: TaskQuestionBoardDependencyInput,
  taskId: string,
  question: CreateManualTaskQuestionInput,
  actor: TaskQuestionActor,
): Promise<{ id: string }> {
  return createManualTaskQuestion(
    createTaskQuestionBoardDependencies(input),
    taskId,
    question,
    actor,
  )
}

/** Confirms an awaiting-confirm entry. */
export function confirmQuestion(
  input: TaskQuestionBoardDependencyInput,
  entryId: string,
  actor: TaskQuestionActor,
): Promise<void> {
  return confirmTaskQuestion(createTaskQuestionBoardDependencies(input), entryId, actor)
}

/** Re-targets an entry's handler group. */
export function reassignQuestion(
  input: TaskQuestionBoardDependencyInput,
  entryId: string,
  targetNodeId: string,
  actor: TaskQuestionActor,
): Promise<ReassignTaskQuestionAction> {
  return reassignTaskQuestion(
    createTaskQuestionBoardDependencies(input),
    entryId,
    targetNodeId,
    actor,
  )
}

/** Stages / unstages an entry under the question write lock B. */
export function stageQuestion(
  input: TaskQuestionBoardDependencyInput,
  entryId: string,
  staged: boolean,
  actor: TaskQuestionActor,
): Promise<void> {
  return stageTaskQuestion(createTaskQuestionBoardDependencies(input), entryId, staged, actor)
}
