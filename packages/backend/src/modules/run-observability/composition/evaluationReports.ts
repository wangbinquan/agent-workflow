import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createEvaluationReports } from '../application/evaluationReports'
import { createCapabilityGroupStore } from '../infrastructure/capabilityGroupStore'
export function composeEvaluationReports(
  db: PersistenceDb,
  input: Omit<Parameters<typeof createEvaluationReports>[0], 'store'>,
) {
  return createEvaluationReports({ ...input, store: createCapabilityGroupStore(db) })
}
export { mountEvaluationReports } from '../inbound/http/evaluationRoutes'
