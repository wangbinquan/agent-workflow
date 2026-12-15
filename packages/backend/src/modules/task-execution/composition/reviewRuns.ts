import {
  isKnownRuntimeKind,
  runtimeDriverCapabilities,
} from '@/modules/runtime-management/public/queries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionOutcomeReadModel } from '../public/types'
import { createReviewRuns } from '../application/reviewRuns'
import { createReviewRunFacts } from '../infrastructure/reviewRuns'
import { createReviewLaunch, type ReviewLaunchInput } from '../application/reviewRunLaunch'

function supportsToolFreeReview(protocol: string): boolean {
  return isKnownRuntimeKind(protocol) && runtimeDriverCapabilities(protocol).toolFreeReview === true
}

export function composeReviewRuns(
  input: ReviewLaunchInput & {
    caseRepository?(caseId: string): Promise<string | null>
    db: PersistenceDb
    outcome: TaskExecutionOutcomeReadModel
  },
) {
  return createReviewRuns({
    ...input,
    facts: createReviewRunFacts(input.db, input.outcome),
    ...createReviewLaunch(input, supportsToolFreeReview),
  })
}

export { mountReviewRunRoutes } from '../inbound/http/reviewRunRoutes'
