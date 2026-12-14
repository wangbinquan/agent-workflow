import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionOutcomeReadModel } from '../public/types'
import { createReviewRuns } from '../application/reviewRuns'
import { createReviewRunFacts, supportsToolFreeReview } from '../infrastructure/reviewRuns'
import { createReviewLaunch, type ReviewLaunchInput } from '../application/reviewRunLaunch'

export function composeReviewRuns(
  input: ReviewLaunchInput & { db: PersistenceDb; outcome: TaskExecutionOutcomeReadModel },
) {
  return createReviewRuns({
    ...input,
    facts: createReviewRunFacts(input.db, input.outcome),
    ...createReviewLaunch(input, supportsToolFreeReview),
  })
}

export { mountReviewRunRoutes } from '../inbound/http/reviewRunRoutes'
