import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionOutcomeReadModel } from '../public/types'
import type { ReviewRunDependencies } from '../application/ports/reviewRuns'
import { createReviewRuns } from '../application/reviewRuns'
import { createReviewRunFacts } from '../infrastructure/reviewRuns'
import { createReviewLaunch, type ReviewLaunchInput } from '../application/reviewRunLaunch'

export function composeReviewRuns(
  input: ReviewLaunchInput & {
    caseRepository: ReviewRunDependencies['caseRepository']
    db: PersistenceDb
    outcome: TaskExecutionOutcomeReadModel
  },
) {
  return createReviewRuns({
    ...input,
    facts: createReviewRunFacts(input.db, input.outcome),
    ...createReviewLaunch(input),
  })
}

export { mountReviewRunRoutes } from '../inbound/http/reviewRunRoutes'
