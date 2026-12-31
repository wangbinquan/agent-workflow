// RFC-481 — Task Execution's required port for the collaboration mechanics a running DAG node uses (review dispatch,
// clarify, borrowing, prompt context). Declared here, moved from collaboration `application/ports/`: Task Execution owns
// the contract and collaboration implements it (RFC-294 design §3.1 — task-execution does not import collaboration).
import type {
  ClarifyQuestion,
  ClarifyRoundStatus,
  ClarifyTruncationWarning,
  ReviewPromptContext,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'

import type { TaskExecutionContextRef } from './taskExecutionTopology'

export interface CollaborationReviewDispatchInput {
  readonly taskId: string
  readonly appHome: string
  readonly definition: WorkflowDefinition
  readonly node: WorkflowNode
  /**
   * RFC-354 — the frame the review node is dispatched in; its park row lives
   * there. Optional only for legacy fixtures; production always passes it.
   */
  readonly containerRunId?: string | null
  readonly iteration: number
  /**
   * RFC-733: the root of the scope the review node sits in, as Source Control's reference (the task's working copy, or a
   * wrapper body's iso container). The scheduler's is bound; a repair hands over the task's stored spelling (`''`:
   * unbound). Read only as the fallback of rows written before RFC-193.
   */
  readonly scopeRoot: WorkspaceRef | ''
  readonly repoDirName?: string
  readonly executionContext?: TaskExecutionContextRef
}

export interface CollaborationReviewDispatchResult {
  readonly kind: 'ok' | 'failed' | 'canceled' | 'awaiting_review'
  readonly summary: string
  readonly message: string
}

export interface CollaborationCrossClarifyInspectInput {
  readonly taskId: string
  readonly crossClarifyNodeId: string
  readonly nodeRunId: string
  readonly definition: WorkflowDefinition
  readonly executionContext?: TaskExecutionContextRef
}

export interface CollaborationCrossClarifyInspectResult {
  readonly kind: 'short-circuit-stop' | 'awaiting' | 'no-questioner'
}

interface CollaborationAgentClarifyOpenBase {
  readonly taskId: string
  readonly askingNodeId: string
  readonly askingNodeRunId: string
  /**
   * RFC-354 — the asking run's FRAME: the wrapper generation row it hangs off
   * (`containerRunId`, null at the top scope) and its round inside that frame
   * (`iteration`). The park row is minted in the same frame, so the
   * frame-scoped frontier finds it after the answer instead of visiting an
   * "empty" gate and settling it idle. Optional only for legacy fixtures
   * (⇒ top scope, round 0); production always passes it.
   */
  readonly frame?: { readonly containerRunId: string | null; readonly iteration: number }
  readonly intermediaryNodeId: string
  readonly questions: readonly ClarifyQuestion[]
  readonly truncationWarnings?: readonly ClarifyTruncationWarning[]
  readonly executionContext?: TaskExecutionContextRef
}

export type CollaborationAgentClarifyOpenInput =
  | Readonly<
      CollaborationAgentClarifyOpenBase & {
        kind: 'self'
        askingShardKey: string | null
        iteration: number
        parentNodeRunId?: string | null
      }
    >
  | Readonly<
      CollaborationAgentClarifyOpenBase & {
        kind: 'cross'
        targetConsumerNodeId: string | null
        loopIter: number
      }
    >

export interface CollaborationAgentClarifyOpenReceipt {
  readonly intermediaryNodeRunId: string
}

export interface CollaborationBorrowResolutionInput {
  readonly taskId: string
  readonly nodeId: string
  readonly iteration: number
  readonly definition: WorkflowDefinition
}

export interface CollaborationReviewPromptInput {
  readonly appHome: string
  readonly upstreamNodeId: string
  readonly taskId: string
  readonly iteration: number
}

export interface CollaborationClarifyQueueInput {
  readonly definition: WorkflowDefinition
  readonly taskId: string
  readonly consumerNodeId: string
  readonly dispatchedRunId: string
  readonly shardKey?: string | null
  readonly iteration: number
  readonly envelopeNonce?: string
  readonly currentRunOnly?: boolean
}

export interface CollaborationClarifyQueueContext {
  readonly block: string
  readonly sourceRunIds: readonly string[]
}

export interface CollaborationClarifySuppressionInput {
  readonly taskId: string
  readonly nodeId?: string
  readonly shardKey?: string | null
}

export interface CollaborationGateCallOffInput {
  readonly taskId: string
  /** Runs of reviews and question gates in a body that a wrapper has given up. */
  readonly gateRunIds: readonly string[]
  /** Kept with a document that is taken back. */
  readonly reason: string
  readonly executionContext?: TaskExecutionContextRef
}

export interface CollaborationAutonomousDismissalInput {
  readonly taskId: string
  readonly mode?: string
}

export interface CollaborationAutonomousDismissalResult {
  readonly dismissedSessions: number
  readonly canceledParkRuns: readonly Readonly<{ nodeRunId: string; nodeId: string }>[]
  readonly requeuedAssignments: readonly Readonly<{ id: string; to: string }>[]
}

/**
 * Collaboration's provider-selected mechanics used by Task Execution while a
 * DAG node is running. The contract contains business identities and immutable
 * workflow values only; provider clients and transactions remain captured by
 * the SQLite/PostgreSQL infrastructure factory.
 */
export interface CollaborationRuntimeMechanics {
  dispatchReviewNode(
    input: CollaborationReviewDispatchInput,
  ): Promise<CollaborationReviewDispatchResult>
  inspectCrossClarify(
    input: CollaborationCrossClarifyInspectInput,
  ): Promise<CollaborationCrossClarifyInspectResult>
  openAgentClarify(
    input: CollaborationAgentClarifyOpenInput,
  ): Promise<CollaborationAgentClarifyOpenReceipt>
  resolveBorrowForNode(input: CollaborationBorrowResolutionInput): Promise<string | null>
  buildReviewPromptContext(
    input: CollaborationReviewPromptInput,
  ): Promise<ReviewPromptContext | undefined>
  buildClarifyQueueContext(
    input: CollaborationClarifyQueueInput,
  ): Promise<CollaborationClarifyQueueContext | undefined>
  /** Where the clarify round of one gate run stands now; null when there is none. */
  clarifyRoundStatus(
    input: CollaborationAgentClarifyOpenReceipt,
  ): Promise<ClarifyRoundStatus | null>
  isTaskClarifySuppressed(input: CollaborationClarifySuppressionInput): Promise<boolean>
  /** Takes back what these gates have asked: nobody can decide or answer it any more. Leaves their runs as they are. */
  callOffGates(input: CollaborationGateCallOffInput): Promise<void>
  dismissOpenClarifyParksForAutonomous(
    input: CollaborationAutonomousDismissalInput,
  ): Promise<CollaborationAutonomousDismissalResult>
}
