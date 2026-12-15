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
export interface CheckDependencies {
  store: CheckStore
  designTargets?(
    actor: Actor,
    repoId: string,
    term: string,
  ): Promise<Array<{ id: string; title: string; revision: number }>>
  watchDestination?(
    actor: Actor,
    repoId: string,
    ref: Pick<ReviewWatchDestination, 'designId' | 'revision' | 'watchId'>,
    marker: string,
  ): Promise<ReviewWatchDestination | null>
  source(actor: Actor, ref: ReviewCheckSourceRef): Promise<ReviewCheckSource | null>
  visible(actor: Actor, taskId: string): Promise<boolean>
  snapshot?(
    actor: Actor,
    ref: ReviewTargetRef,
  ): Promise<{ target: ReviewTarget; files: ReviewSample['files'] }>
  target(actor: Actor, ref: ReviewTargetRef): Promise<ReviewTarget>
  method(actor: Actor, ref: ReviewMethodRef): Promise<ReviewMethod>
  prepare(
    actor: Actor,
    input: ReviewTrialPreviewRequest,
    method: ReviewMethodRef,
    example: string,
    trialId: string,
  ): Promise<ReviewRunPlan>
  reconcile(intent: ReviewRunIntent): Promise<ReviewRunReceipt>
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
