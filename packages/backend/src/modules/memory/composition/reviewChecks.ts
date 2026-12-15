import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createReviewCheckStore } from '../infrastructure/reviewCheckStore'
import { createReviewChecks } from '../application/reviewChecks'
import type { CheckDependencies } from '../application/ports/reviewChecks'
import { createCheckSources, type CheckSourcesInput } from '../application/reviewCheckSources'

export function composeReviewChecks(
  input: CheckSourcesInput &
    Pick<
      CheckDependencies,
      'method' | 'prepare' | 'reconcile' | 'snapshot' | 'designTargets' | 'watchDestination'
    > & {
      db: PersistenceDb
    },
) {
  return createReviewChecks({
    ...input,
    store: createReviewCheckStore(input.db),
    ...createCheckSources(input),
  })
}

export { mountReviewCheckRoutes } from '../inbound/http/reviewCheckRoutes'
