import type {
  CapabilityGroupRevision,
  CapabilityGroupSummary,
  EvaluationFactsSnapshot,
  EvaluationList,
  EvaluationSummary,
} from '@agent-workflow/shared'
import type { Actor } from './actor'

/** Required port. No access to task storage, execution packages or dispatch. */
export interface EvaluationFacts {
  snapshot(actor: Actor, id: string, revision?: number): Promise<EvaluationFactsSnapshot>
  list(actor: Actor, query: EvaluationList): Promise<{ items: EvaluationSummary[]; total: number }>
}
import type { GroupRecord } from '../../domain/capabilityGroups'
export interface CapabilityStore {
  list(user: string, scope: string): Promise<CapabilityGroupSummary[]>
  get(user: string, scope: string, id: string): Promise<GroupRecord | null>
  save(
    row: CapabilityGroupRevision,
    expectedVersion: number,
    key: string,
    digest: string,
    priorGroups: string,
  ): Promise<CapabilityGroupRevision>
}
