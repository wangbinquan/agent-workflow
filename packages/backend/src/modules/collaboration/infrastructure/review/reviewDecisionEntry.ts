// RFC-685 (RFC-294 S15 batch 6a; implementation gate N1) — the one module the decision command adapter
// (`infrastructure/reviewDecisionCommand.ts`) loads on submit. HEAD 84fe72f50's adapter awaited a single
// `import('./review')` and called the decision, which asked for the node-keyed lock in that same turn. Awaiting the use
// case and the dependency factory as two sequential imports asked for it nine microtask turns later, so a review
// mutation of the same task issued inside that window took the task's queue first. This module binds the use case
// (`application/review/reviewDecision.ts`) to the dependencies the session factory builds, statically: the adapter awaits
// one import, as at HEAD, and the use case requests the lock in the call. It holds no statement and decides nothing.
import {
  submitReviewDecision,
  type SubmitReviewDecisionArgs,
  type SubmitReviewDecisionResult,
} from '../../application/review/reviewDecision'
import {
  createReviewDecisionDependencies,
  type ReviewDecisionDependencyInput,
} from './reviewDecisionSession'

/** Builds this call's dependencies and runs the decision (its node lock is requested before any await). */
export function submitReviewDecisionCommand(
  input: ReviewDecisionDependencyInput,
  args: SubmitReviewDecisionArgs,
): Promise<SubmitReviewDecisionResult> {
  return submitReviewDecision(createReviewDecisionDependencies(input), args)
}
