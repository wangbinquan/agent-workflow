import type { Agent, WorkflowDefinition, WorkflowEdge, WorkflowNode } from '@agent-workflow/shared'
import type { FailureCode } from '@agent-workflow/shared'
import type { ShardScope } from '../../domain/fanoutScope'

export interface FanoutShardSpec {
  readonly shardKey: string
  readonly value: string
}

export interface FanoutShardAttemptResult {
  readonly kind: 'ok' | 'failed' | 'canceled'
  readonly shardKey: string
  readonly outputs: Record<string, string>
  readonly message: string
  readonly retry?: {
    readonly retryIndex: number
    readonly failureCode: FailureCode | null
    readonly processUnreaped?: true
  }
  /** As for a node (`NodeStepOutcome.brokeOff`): what it has done is kept, and it is taken up from there. */
  readonly brokeOff?: true
}

export interface FanoutAggregatorAttemptResult {
  readonly kind: 'ok' | 'failed' | 'canceled' | 'awaiting_human' | 'awaiting_review'
  readonly summary: string
  readonly message: string
  readonly outputs: Record<string, string>
  readonly aggRunId?: string
  /** As for a part. */
  readonly brokeOff?: true
}

export interface FanoutAttemptPort {
  dispatchShard(input: {
    readonly wrapperId: string
    readonly wrapperRunId: string
    /** The runs of the fan-out in its place, this one among them: what they have done may be used again. */
    readonly generations: readonly string[]
    readonly innerNode: WorkflowNode
    readonly innerAgent: Agent
    readonly iteration: number
    readonly shard: FanoutShardSpec | null
    readonly shardSourcePortName: string
    readonly boundaryEdges: readonly WorkflowEdge[]
    readonly broadcastInputs: Readonly<Record<string, string>>
    readonly reuseDisabled: boolean
  }): Promise<FanoutShardAttemptResult>

  dispatchAggregator(input: {
    readonly wrapperId: string
    readonly wrapperRunId: string
    /** As for a part. */
    readonly generations: readonly string[]
    readonly node: WorkflowNode
    readonly agent: Agent
    readonly iteration: number
    readonly shards: readonly FanoutShardSpec[]
    readonly definition: WorkflowDefinition
    readonly scope: ShardScope
    readonly reuseDisabled: boolean
  }): Promise<FanoutAggregatorAttemptResult>
}
