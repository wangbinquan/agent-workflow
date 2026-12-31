import type { WRAPPER_NODE_KINDS } from '@agent-workflow/shared'
import type {
  NodeRunIdentitySnapshot,
  NodeRunRuntimeStateView,
  NodeRunCheckpointView,
  NodeRunInputView,
} from './nodeRunSnapshot'
import type { NodeStepOutcome, NodeStepRequest } from './nodeExecution'
import type { WrapperScopeDescriptor } from './executionScope'
import type { ListedRun } from './gitWrapperList'

export type WrapperNodeKind = (typeof WRAPPER_NODE_KINDS)[number]

export type WrapperExecutionRequest<K extends WrapperNodeKind = WrapperNodeKind> = Omit<
  NodeStepRequest<K>,
  'scope'
> & {
  readonly scope: WrapperScopeDescriptor<K>
}

export interface WrapperRunSnapshot
  extends
    Pick<NodeRunIdentitySnapshot, 'id'>,
    Pick<NodeRunRuntimeStateView, 'wrapperProgressJson'>,
    Pick<NodeRunCheckpointView, 'checkpoints'>,
    NodeRunInputView {
  readonly status: string
  /** A historical base in either storage shape keeps the wrapper progress reusable. */
  readonly hasIsolationBase: boolean
  readonly mergeState: string | null
}

export interface OpenWrapperGeneration<K extends WrapperNodeKind = WrapperNodeKind> {
  readonly kind: K
  readonly runId: string
  readonly resumed: boolean
  readonly enteredRunning: boolean
  readonly previous: WrapperRunSnapshot | null
  readonly body: WrapperBody
}

/** The body that a run of a wrapper works on (`wrapperBody.ts`), and what it takes over from the runs before it. */
export interface WrapperBody {
  /** The run whose id the runs in the body carry: this one, unless it goes on from another. */
  readonly runId: string
  /** The round that the run began with; only a loop goes further. */
  readonly firstRound: number
  /** What the wrapper looks like now (`wrapperStructure`); kept with the progress. */
  readonly structure: string
  /** For a git run that has written nothing yet: the lists that it takes over (`gitWrapperList.ts`), the oldest first. */
  readonly listedBefore: readonly ListedRun[]
}

export type WrapperRowSettlementStatus =
  | 'done'
  | 'failed'
  | 'canceled'
  | 'exhausted'
  | 'awaiting_human'
  | 'awaiting_review'
  | 'interrupted'
  | 'pending'

export type WrapperSettlement =
  | {
      readonly rowStatus: Exclude<WrapperRowSettlementStatus, 'interrupted'>
      readonly outcome: NodeStepOutcome
      readonly errorMessage?: string
    }
  | {
      readonly rowStatus: 'interrupted'
      readonly outcome: Readonly<{ kind: 'handoff' }> | NodeStepOutcome
      readonly errorMessage?: string
    }

export type WrapperPreparation<K extends WrapperNodeKind = WrapperNodeKind> =
  | { readonly kind: 'rejected'; readonly outcome: NodeStepOutcome }
  | {
      readonly kind: 'ready'
      execute(generation: OpenWrapperGeneration<K>): Promise<WrapperSettlement>
      /**
       * Only brings back what the run has in its folder, with the merge agent and a person as at the end. Ends with
       * 'pending' then: the same run goes on later, in a new folder.
       */
      handOver(generation: OpenWrapperGeneration<K>): Promise<WrapperSettlement>
    }

export interface WrapperStrategy<K extends WrapperNodeKind = WrapperNodeKind> {
  readonly kind: K
  prepare(request: WrapperExecutionRequest<K>): Promise<WrapperPreparation<K>>
}

export type WrapperStrategyMap = {
  readonly [K in WrapperNodeKind]: WrapperStrategy<K>
}

/**
 * The folder of an open run is not there any more: the hourly clean-up takes those of ended tasks, or somebody deleted it.
 * The run is given up, and whoever starts the wrapper next starts it anew.
 */
export class WrapperFolderGone extends Error {
  constructor(readonly runId: string) {
    super(`the folder of wrapper run ${runId} is gone`)
    this.name = 'WrapperFolderGone'
  }
}

/**
 * A legal external terminal winner is carried to the one runtime boundary.
 * Illegal transitions and infrastructure failures continue to throw normally.
 */
export class WrapperSupersededSignal extends Error {
  constructor(readonly outcome: NodeStepOutcome) {
    super(outcome.message)
    this.name = 'WrapperSupersededSignal'
  }
}
