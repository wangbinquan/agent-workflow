import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { EvaluationDependencies } from '../application/ports/workflowEvaluations'
import { createWorkflowEvaluations } from '../application/workflowEvaluations'
import { createWorkflowEvaluationStore } from '../infrastructure/workflowEvaluationStore'

export function composeWorkflowEvaluations(
  input: Omit<EvaluationDependencies, 'store'> & { db: PersistenceDb },
) {
  return createWorkflowEvaluations({ ...input, store: createWorkflowEvaluationStore(input.db) })
}
export { mountWorkflowEvaluationRoutes } from '../inbound/http/workflowEvaluationRoutes'
