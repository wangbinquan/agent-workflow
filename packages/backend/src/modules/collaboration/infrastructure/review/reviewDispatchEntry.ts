// RFC-687 (RFC-294 S15 batch 6c) — the one module the runtime mechanics adapter (`../collaborationRuntimeMechanics.ts`)
// loads for `dispatchReviewNode`. HEAD 2dbd602's adapter awaited a single `import('./review')` and called the dispatch,
// which asked for the task-keyed review mutation lock in that same turn. This module binds the use case
// (`application/review/reviewDispatch.ts`) to the dependencies the store factory builds (`./reviewDispatchStore.ts`),
// statically: the adapter awaits one import, as at HEAD, and the use case requests the lock in the call (RFC-685
// implementation gate N1). It holds no statement and decides nothing. Nothing imports it statically: it, the use case and
// the store load on the first dispatch, as `review.ts` did.
import {
  dispatchReviewNode,
  type DispatchReviewArgs,
  type DispatchReviewResult,
} from '../../application/review/reviewDispatch'
import {
  createReviewDispatchDependencies,
  type ReviewDispatchDependencyInput,
} from './reviewDispatchStore'

/** Builds this call's dependencies and runs the dispatch (its task lock is requested before any await). */
export function dispatchReviewNodeCommand(
  input: ReviewDispatchDependencyInput,
  args: DispatchReviewArgs,
): Promise<DispatchReviewResult> {
  return dispatchReviewNode(createReviewDispatchDependencies(input), args)
}
