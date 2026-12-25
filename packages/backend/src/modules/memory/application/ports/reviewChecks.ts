import type {
  ReviewCheckContent,
  ReviewWatchDestination,
  ReviewCheckSource,
  ReviewCheckSourceRef,
  ReviewMethod,
  ReviewMethodRef,
  ReviewRunIntent,
  ReviewRunPlan,
  ReviewRunReceipt,
  ReviewTarget,
  ReviewSample,
  ReviewTargetRef,
  ReviewTaskOption,
  ReviewTrialPreviewRequest,
} from '@agent-workflow/shared'
import type { Actor } from './actor'
import type { CheckRecord } from '../../domain/reviewCheck'

export interface CheckStore {
  byId(id: string): Promise<CheckRecord | null>
  bySource(key: string, repoId: string): Promise<CheckRecord | null>
  open(record: CheckRecord, request: string): Promise<CheckRecord>
  list(repoId: string): Promise<CheckRecord[]>
  pending(): Promise<string[]>
  update<T>(
    id: string,
    apply: (row: CheckRecord, other: CheckRecord | null) => T,
    lockOther?: string,
  ): Promise<T>
}
/**
 * RFC-739: what a review check needs of the review runs, which Task Execution owns — which tasks a person may see, what a
 * task's repository holds now, a workflow's current method, one trial from its plan to its receipt, and the case behind a
 * comment on a case's document.
 */
export interface CheckReviewRuns {
  visible(actor: Actor, taskId: string): Promise<boolean>
  target(
    actor: Actor,
    ref: ReviewTargetRef,
  ): Promise<{ readonly target: ReviewTarget; readonly files: ReviewSample['files'] }>
  method(actor: Actor, ref: ReviewMethodRef): Promise<{ readonly method: ReviewMethod }>
  planTrial(
    actor: Actor,
    request: ReviewTrialPreviewRequest,
    method: ReviewMethodRef,
    example: string,
    trialId: string,
  ): Promise<ReviewRunPlan>
  reconcile(intent: ReviewRunIntent): Promise<ReviewRunReceipt>
  commentOrigin(actor: Actor, taskId: string, repoId: string): Promise<ReviewTaskOption | undefined>
}

export interface CheckDependencies {
  store: CheckStore
  runs: CheckReviewRuns
  /** The designs of a repository this person may link a check to. */
  designTargets(
    actor: Actor,
    repoId: string,
    term: string,
  ): Promise<Array<{ id: string; title: string; revision: number }>>
  /** The saved watch a reconsideration points at; null when it cannot be verified. */
  watchDestination(
    actor: Actor,
    repoId: string,
    ref: Pick<ReviewWatchDestination, 'designId' | 'revision' | 'watchId'>,
    marker: string,
  ): Promise<ReviewWatchDestination | null>
  source(actor: Actor, ref: ReviewCheckSourceRef): Promise<ReviewCheckSource | null>
  suggest(
    source: ReviewCheckSource,
    revision: number,
    requestId: string,
  ): Promise<Partial<ReviewCheckContent>>
  handoff(
    actor: Actor,
    options: { repoId: string; title: string; body: string; candidateId: string },
  ): Promise<string>
  memoryStatus(id: string): Promise<string | null>
}
