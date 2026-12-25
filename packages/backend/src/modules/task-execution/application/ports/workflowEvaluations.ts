import type { EvaluationList, EvaluationPrice, EvaluationSummary } from '@agent-workflow/shared'
import type {
  EvaluationMaterial,
  EvaluationPackage,
  EvaluationSeries,
} from '../../domain/evaluationPreview'
import type { EvaluationRecord } from '../../domain/workflowEvaluation'
import type { createReviewRuns } from '../reviewRuns'
import type { Actor } from './actor'
import type { TaskActiveUserReads } from './taskMemberAdmission'

export interface EvaluationHistoryScope {
  workflowId: string
  owner: string
  datasetId: string
}
export interface EvaluationStore {
  get(id: string): Promise<EvaluationRecord | null>
  existing(request: string): Promise<EvaluationRecord | null>
  packages(id: string): Promise<EvaluationPackage>
  series(scope: EvaluationHistoryScope): Promise<EvaluationSeries[]>
  open(
    scope: EvaluationHistoryScope,
    request: string,
    create: (history: EvaluationSeries[]) => { row: EvaluationRecord; packages: EvaluationPackage },
  ): Promise<EvaluationRecord>
  update<T>(id: string, apply: (row: EvaluationRecord) => T): Promise<T>
  list(user: string, query: EvaluationList): Promise<{ items: EvaluationSummary[]; total: number }>
  pending(): Promise<string[]>
}
export interface EvaluationDependencies {
  store: EvaluationStore
  runs: Pick<ReturnType<typeof createReviewRuns>, 'plan' | 'target' | 'method' | 'reconcile'>
  price(runtime: string, model: string, at: number): Promise<EvaluationPrice>
  check(actor: Actor, id: string, revision: number, trialId?: string): Promise<EvaluationMaterial>
  /** A reviewer has to be an account that is in use. */
  accounts: Pick<TaskActiveUserReads, 'activeUserIds'>
}
