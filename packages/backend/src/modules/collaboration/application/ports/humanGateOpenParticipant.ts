// RFC-333 — collaboration's offered, transaction-bound gate-open contract.

import type { NodeRunRole, NodeRunSyntheticKind } from '@/modules/task-execution/public/types'
import type { HumanGateIdentity } from '../../domain/gateReceipt'
import type { PreparedHumanGateRef } from '@/modules/task-execution/public/types'
import type { CollaborationPostCommitEventRef } from '../../domain/postCommitEventRef'
import type { RerunCause } from '@agent-workflow/shared'

/**
 * Narrow node-run mint capability consumed by collaboration while the task
 * owner already holds the provider transaction. Task Execution supplies the
 * provider-specific implementation; collaboration never receives a DB handle.
 */
export interface HumanGateNodeRunMintInput {
  readonly role: NodeRunRole
  readonly syntheticKind: NodeRunSyntheticKind | null
  readonly id: string
  readonly taskId: string
  readonly nodeId: string
  readonly status: 'awaiting_review' | 'awaiting_human'
  readonly cause: RerunCause
  /** RFC-354 — the frame the park row lives in (the asking / reviewed run's frame). */
  readonly containerRunId?: string | null
  readonly iteration: number
  readonly overrides?: Readonly<{
    identity?: Readonly<{
      reviewIteration?: number
      parentNodeRunId?: string | null
      shardKey?: string | null
      startedAt?: number | null
    }>
    inputs?: Readonly<{ consumedUpstreamRunsJson?: string | null }>
  }>
}

/**
 * RFC-359 W4-D25 —— 同样窄的 node-run 停靠能力：把一条既有 run 从其唯一合法源状态 CAS 到
 * 停靠态；提问的那次运行随它的那一轮一起收尾（`done`）。Task Execution 供给实现，collaboration
 * 仍然拿不到任何 DB 句柄。
 */
export interface HumanGateNodeRunLifecycleParticipantInTx {
  set(input: {
    readonly nodeRunId: string
    readonly to: 'awaiting_review' | 'awaiting_human' | 'done'
    readonly allowedFrom: readonly ('pending' | 'running')[]
    readonly extra?: Readonly<{
      identity?: Readonly<{ startedAt?: number | null; finishedAt?: number }>
      inputs?: Readonly<{ consumedUpstreamRunsJson?: string | null }>
    }>
    readonly reason?: string
  }): Promise<{ readonly from: string; readonly to: string }>
}

export interface HumanGateOpenParticipantResult {
  readonly gate: HumanGateIdentity
  readonly gateRevision: number
  readonly nodeProjectionDigest: string
  readonly committedEventRef: string
  readonly eventRefs: readonly CollaborationPostCommitEventRef[]
}

export interface HumanGateOpenParticipantInTx {
  consumePreparedGateTx(input: {
    readonly prepared: PreparedHumanGateRef
    readonly taskRevision: number
    readonly now: number
  }): Promise<HumanGateOpenParticipantResult>
  listPreparedManualQuestionParksTx(taskId: string): Promise<readonly string[]>
  /**
   * The prepared ones the task has to stop for now: their question can be dispatched. Its node owes no run to an earlier one
   * (`manualQuestionRefusedOn`), and is not at work (`nodesAtWork`).
   */
  listDueManualQuestionParksTx(taskId: string): Promise<readonly string[]>
  consumeManualQuestionParkTx(input: {
    readonly operationId: string
    readonly taskId: string
    readonly now: number
  }): Promise<
    Readonly<{
      outstanding: boolean
      nodeProjectionDigest: string
      committedEventRef: string
    }>
  >
}
