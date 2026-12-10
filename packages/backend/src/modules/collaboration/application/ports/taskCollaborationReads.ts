import type { ClarifyRoundStatus, DocVersionDecision } from '@agent-workflow/shared'

export interface RecoveryHumanGateFacts {
  designerParkEntries(taskId: string): Promise<
    readonly {
      readonly dispatchedAt: number | null
      readonly triggerRunId: string | null
      readonly defaultTargetNodeId: string | null
      readonly overrideTargetNodeId: string | null
    }[]
  >
  lifecycleClarifyRounds(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly id: string
      readonly kind: string
      readonly status: string
      readonly directive: string | null
      readonly clarifyNodeRunId: string
      readonly clarifyNodeId: string
    }[]
  >
  hasOpenClarifyRound(taskId: string): Promise<boolean>
  /** RFC-654: the review document versions the lifecycle invariant snapshot reads, per task. */
  lifecycleDocumentVersions(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly id: string
      readonly reviewNodeRunId: string
      readonly reviewNodeId: string
      readonly versionIndex: number
      readonly decision: string
    }[]
  >
  /** RFC-654: the clarify questions the lifecycle invariant snapshot reads, per task. */
  lifecycleQuestions(taskIds: readonly string[]): Promise<
    readonly {
      readonly taskId: string
      readonly originNodeRunId: string
      readonly sourceKind: string
      readonly roleKind: string
      readonly confirmation: string
      readonly dispatchedAt: number | null
      readonly triggerRunId: string | null
      readonly defaultTargetNodeId: string | null
      readonly overrideTargetNodeId: string | null
    }[]
  >
  /** RFC-654: whether the task has a review document still awaiting a decision. */
  hasPendingDocVersion(taskId: string): Promise<boolean>
  /** RFC-654: committed `decide` gate operations of the tasks — the idle-timeout reaper's human activity. */
  committedDecisionTimes(
    taskIds: readonly string[],
  ): Promise<readonly { readonly taskId: string; readonly committedAt: number | null }[]>
}

/** RFC-654: the task's membership rows, read for task-execution (its drive snapshot and port-artifact probe). */
export interface TaskMembershipFacts {
  hasMembership(taskId: string, userId: string): Promise<boolean>
  taskMembers(
    taskId: string,
  ): Promise<readonly { readonly userId: string; readonly role: string }[]>
}

export interface NodeRunClarifyNav {
  latestRoundStatusByRun(taskId: string): Promise<ReadonlyMap<string, ClarifyRoundStatus>>
  /** RFC-682: the task's review document versions for task-execution's node-run projection (the pending query). */
  reviewDocumentVersions(taskId: string): PromiseLike<readonly NodeRunReviewDocumentVersion[]>
}

/** RFC-682: the nine `doc_versions` columns the node-run projection reads. */
export interface NodeRunReviewDocumentVersion {
  readonly reviewNodeRunId: string
  readonly createdAt: number
  readonly versionIndex: number
  readonly decision: DocVersionDecision
  readonly decidedAt: number | null
  readonly decidedBy: string | null
  readonly itemIndex: number | null
  readonly roundGeneration: number | null
  readonly reviewIteration: number
}
