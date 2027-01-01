// RFC-689 (RFC-294 S15 batch 7b; RFC-685 implementation gate N1) — the one module the task DAG collaboration operations
// (`../taskDagCollaborationOperations.ts`) load for the scheduler tick's deferred dispatch. RFC-683 left that site with
// two sequential deferred imports (the use case, then the dependency factory); this module binds the use case
// (`application/clarify/autoDispatch.ts`) to the narrowed dependencies the factory builds (`./autoDispatchStore.ts`),
// statically: the adapter awaits one import and the use case starts in the call. It holds no statement and decides nothing.
import {
  autoDispatchDeferredQuestions,
  dispatchQuestionsLeftBehind,
  handBackDeferredQuestions,
} from '../../application/clarify/autoDispatch'
import { createClarifyDeferredDispatchDependencies } from './autoDispatchStore'

/** The tick's deferred redispatch with this call's narrowed dependencies. */
export function dispatchDeferredQuestions(
  input: Parameters<typeof createClarifyDeferredDispatchDependencies>[0],
  taskId: string,
  atWork: ReadonlySet<string>,
): Promise<void> {
  return autoDispatchDeferredQuestions(
    createClarifyDeferredDispatchDependencies(input),
    taskId,
    atWork,
  )
}

/** What the redispatch could not send, left to a person, with this call's narrowed dependencies. */
export function leaveDeferredQuestionsToAPerson(
  input: Parameters<typeof createClarifyDeferredDispatchDependencies>[0],
  taskId: string,
): Promise<void> {
  return handBackDeferredQuestions(createClarifyDeferredDispatchDependencies(input), taskId)
}

/** The dispatch for nodes that nothing runs in front of any more, with this call's narrowed dependencies. */
export function dispatchLeftBehindQuestions(
  input: Parameters<typeof createClarifyDeferredDispatchDependencies>[0],
  taskId: string,
  nodeIds: ReadonlySet<string>,
): Promise<boolean> {
  return dispatchQuestionsLeftBehind(
    createClarifyDeferredDispatchDependencies(input),
    taskId,
    nodeIds,
  )
}
