import type {
  ReviewRunPlan,
  ReviewRunReceipt,
  ReviewSample,
  ReviewTaskOption,
  ReviewTargetSearch,
  ReviewTarget,
} from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { Actor } from './actor'
import type { FrozenReviewMethod, ReviewWorkflow } from '../../domain/reviewExperiment'

export interface ReviewTaskSource {
  taskId: string
  name: string
  input: unknown
  repoId: string
  baseline: string | null
  ancestry: string[]
  sourceRef: string | null
  root: string | null
  /** RFC-726: the mount's workspace reference (branded by the row mapper; `null` when unbound). */
  workspace: WorkspaceRef | null
  mount: string
}
export interface ReviewRunFacts {
  /** The case whose document this task reviewed, for a task that reviewed one. */
  reviewCase(id: string): Promise<{ caseId: string; name: string; startedAt: number } | null>
  choices(search: ReviewTargetSearch): Promise<ReviewTaskOption[]>
  production(taskId: string): Promise<boolean>
  source(taskId: string, repoId: string): Promise<ReviewTaskSource | null>
  existing(taskId: string): Promise<{
    purpose: string
    owner: string | null
    startedAt: number
    finishedAt: number | null
    generation: number | null
    status: string
    error: string | null
    raw: string | null
  } | null>
}
export interface ReviewFileSnapshot {
  target: ReviewTarget
  files: ReviewSample['files']
}
export type ReviewUsage = Pick<
  ReviewRunReceipt,
  'models' | 'inputTokens' | 'outputTokens' | 'modelCost' | 'toolCost' | 'priceRevision'
>
export interface ReviewRunDependencies {
  facts: ReviewRunFacts
  /** The repository a case's design is about. */
  caseRepository(caseId: string): Promise<string | null>
  visible(actor: Actor, taskId: string): Promise<boolean>
  read(taskId: string, path: string): Promise<{ content: string; oversized: boolean; size: number }>
  diff(workspace: WorkspaceRef, from: string): Promise<string>
  available(actor: Actor): Promise<readonly ReviewWorkflow[]>
  method(actor: Actor, id: string): Promise<FrozenReviewMethod>
  launch(
    userId: string,
    plan: ReviewRunPlan,
    workflow: ReviewWorkflow,
    sample: ReviewSample,
  ): Promise<void>
  cancel(taskId: string): Promise<unknown>
  usage(taskId: string): Promise<ReviewUsage>
}
