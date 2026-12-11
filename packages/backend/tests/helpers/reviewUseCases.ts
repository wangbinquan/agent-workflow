// RFC-685 (RFC-294 S15 batch 6a) — the review use cases that moved to collaboration's application layer, under the
// signatures the suites called at HEAD 84fe72f50 (`infrastructure/review.ts`): each wrapper builds the production
// dependencies with the production factory (`infrastructure/review/reviewDecisionSession.ts`) for the call, then runs the
// use case. RFC-686 / RFC-687 add their wrappers here.
import type { ContentStore } from '@/platform/content/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CollaborationTaskRolePolicy } from '@/modules/collaboration/application/ports/collaborationTaskRolePolicy'
import type { CommittedReviewArtifactReader } from '@/modules/collaboration/application/ports/committedReviewArtifactReader'
import type { WorkspaceRollbackSnapshotInspector } from '@/modules/collaboration/application/prepareWorkspaceRollbackPlan'
import {
  submitReviewDecision as submitReviewDecisionUseCase,
  type SubmitReviewDecisionArgs as SubmitReviewDecisionInput,
  type SubmitReviewDecisionResult,
} from '@/modules/collaboration/application/review/reviewDecision'
import type {
  HumanGateTaskLockPort,
  ReviewUpstreamAgentPort,
} from '@/modules/collaboration/composition/required-ports'
import { createReviewDecisionDependencies } from '@/modules/collaboration/infrastructure/review/reviewDecisionSession'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'

export type {
  ReviewBatchComment,
  SubmitReviewDecisionResult,
} from '@/modules/collaboration/application/review/reviewDecision'

/** HEAD's `SubmitReviewDecisionArgs`: the decision's business input plus the handles and ports it was given. */
export interface SubmitReviewDecisionArgs extends SubmitReviewDecisionInput {
  readonly taskExecutionParticipants: TaskExecutionParticipantBindings
  upstreamAgents: ReviewUpstreamAgentPort
  taskRolePolicy: CollaborationTaskRolePolicy
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  content?: ContentStore
  reviewReader?: CommittedReviewArtifactReader
  rollbackSnapshots?: WorkspaceRollbackSnapshotInspector
  db: PersistenceDb
  appHome: string
}

/** HEAD's `submitReviewDecision(args)`: the node-keyed lock is taken in the call, before any await. */
export function submitReviewDecision(
  args: SubmitReviewDecisionArgs,
): Promise<SubmitReviewDecisionResult> {
  const {
    taskExecutionParticipants,
    upstreamAgents,
    taskRolePolicy,
    taskLock,
    historyRestrictions,
    content,
    reviewReader,
    rollbackSnapshots,
    db,
    appHome,
    ...input
  } = args
  return submitReviewDecisionUseCase(
    createReviewDecisionDependencies({
      db,
      appHome,
      taskExecutionParticipants,
      taskRolePolicy,
      taskLock,
      historyRestrictions,
      upstreamAgents,
      ...(content === undefined ? {} : { content }),
      ...(reviewReader === undefined ? {} : { reviewReader }),
      ...(rollbackSnapshots === undefined ? {} : { rollbackSnapshots }),
    }),
    input,
  )
}
