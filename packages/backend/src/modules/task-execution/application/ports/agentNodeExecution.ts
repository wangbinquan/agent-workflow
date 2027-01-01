import type {
  Agent,
  ClarifyDirective,
  ClarifyRoundStatus,
  MergeStateTransitionEvent,
  ResourceRefAst,
  ReviewPromptContext,
  TriggerContext,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'
import type { TaskAgentResourceMaterial } from '@/modules/resource-catalog/public/participants'
import type {
  TaskExecutionAgentSnapshot,
  TaskExecutionMcpSnapshot,
} from '@/modules/resource-catalog/public/types'
import type { TaskAgentRuntimeBindings } from '@/modules/runtime-management/public/participants'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { IsoHandle, MergeBackConflict } from './isolationHandle'
import type { Semaphore } from '@/platform/contracts/semaphore'
import type * as agentRunHistory from '../agentRunHistory'
import type { PortValidationFailure } from '../portOutputValidation'
import type { TaskClarifyDirectiveReads } from './taskClarifyDirectivePersistence'
import type { AgentRunSettledObserver } from './agentRunSettledObserver'
import type { AgentClarifyGateReceipt, AgentClarifyGateRequest } from './collaborationNodeGate'
import type { Logger, MergeSettleOutcome } from './executionKernel'
import type { InterruptedMergeCompletion } from './isolationMechanics'
import type { MergeConflictResolution, MergeConflictResolver } from './mergeConflictResolution'
import type { NodeExecutionPersistence, NodeExecutionSnapshot } from './nodeExecutionPersistence'
import type { ExecutionDiagnostics, NodeStatusEvents } from './nodeExecutionSupport'
import type { RunSelectionReader } from './runSelection'
import type { ScriptInputPort, ScriptRunLedger } from './scriptNodeExecution'
import type { RunResult, TaskAgentRunPolicy } from './taskAgentRun'
import type { TaskAgentRunScope } from './taskAgentRunFamily'

// RFC-405 / RFC-406 — explicit capabilities of the agent-single executor's two lanes (the DAG body and
// the workgroup host). Every value is read when a body asks for it; nothing is frozen when the gateway
// is built.

type WithoutContext<T> = Omit<T, 'executionContext'>
/** A run-history read with the current persistence already bound. */
type BoundHistory<F> = F extends (
  persistence: NodeExecutionPersistence,
  ...rest: infer A
) => infer R
  ? (...rest: A) => R
  : never

/** Task facts the agent body reads (getters bound to the running task). */
export interface AgentTaskFacts {
  readonly taskId: string
  readonly definition: WorkflowDefinition
  readonly triggerContext: TriggerContext | null
  /** The task row's repository path, read only as the `{{__repo_path__}}` fallback (RFC-728: a prompt value). */
  readonly repoPath: string
  readonly baseBranch: string
  /** RFC-728: the task root as the drive loaded it. */
  readonly worktreePath: WorkspaceRef
  readonly gitUserName: string | null
  readonly gitUserEmail: string | null
  readonly platformInputPathsJson: string | null
  /** RFC-248 / RFC-406: canonical repositories' mount paths, in task order (host templates render these). */
  readonly repoMounts: readonly string[]
}

export interface AgentExecutionPolicy {
  readonly appHome: string
  readonly defaultPerNodeTimeoutMs?: number
  readonly defaultNodeRetries?: number
  readonly sessionRestartBudget?: number
  readonly defaultRuntime?: string
}

/**
 * The collaboration capabilities the agent body uses, owned by task-execution: the binding hands in the
 * collaboration runtime, so the compiler checks it satisfies these signatures. `openAgentClarify`
 * takes the required gate port's request; the binding adds the current execution context.
 */
export interface AgentCollaborationPort {
  resolveBorrowForNode(input: {
    readonly taskId: string
    readonly nodeId: string
    readonly iteration: number
    readonly definition: WorkflowDefinition
  }): Promise<string | null>
  buildReviewPromptContext(input: {
    readonly appHome: string
    readonly upstreamNodeId: string
    readonly taskId: string
    readonly iteration: number
  }): Promise<ReviewPromptContext | undefined>
  buildClarifyQueueContext(input: {
    readonly definition: WorkflowDefinition
    readonly taskId: string
    readonly consumerNodeId: string
    readonly dispatchedRunId: string
    readonly shardKey?: string | null
    readonly iteration: number
    readonly envelopeNonce?: string
    readonly currentRunOnly?: boolean
  }): Promise<{ readonly block: string; readonly sourceRunIds: readonly string[] } | undefined>
  openAgentClarify(request: AgentClarifyGateRequest): Promise<AgentClarifyGateReceipt>
  /** Where the round `openAgentClarify` stored stands now; null when there is none. */
  clarifyRoundStatus(receipt: AgentClarifyGateReceipt): Promise<ClarifyRoundStatus | null>
  /** RFC-181 C / RFC-406: the workgroup host's live ask-back suppression read. */
  isTaskClarifySuppressed(input: {
    readonly taskId: string
    readonly nodeId?: string
    readonly shardKey?: string | null
  }): Promise<boolean>
  /** RFC-181 C / RFC-406: dismiss open ask-back parks once the task turned autonomous. */
  dismissOpenClarifyParksForAutonomous(input: {
    readonly taskId: string
    readonly mode?: string
  }): Promise<{ readonly dismissedSessions: number }>
}

/**
 * Pure clarify / session / envelope rules the body applies. Their implementations still live in
 * `services/` and `@agent-workflow/shared`; the binding hands them in, so the compiler checks they
 * satisfy these signatures without this contract depending on the legacy layer.
 */
export interface AgentRules {
  agentRefOfNode(node: { readonly agentId?: unknown }): ResourceRefAst | null
  findClarifyNode(definition: WorkflowDefinition, clarifyNodeId: string): WorkflowNode | undefined
  computeRemaining(
    definition: WorkflowDefinition,
    consumerNodeId: string,
    targetIteration: number,
  ): string
  resolveEffectiveClarifyChannel(args: {
    readonly hasClarifyChannel: boolean
    readonly contextDirective?: ClarifyDirective
    readonly nodeStopOverride: boolean
    readonly reviewActive: boolean
    readonly isClarifyRerun: boolean
  }): boolean
  shouldInjectStopNotice(args: {
    readonly nodeStopOverride: boolean
    readonly contextDirective?: ClarifyDirective
  }): boolean
  parsePortValidationFailuresJson(raw: string | null): PortValidationFailure[] | null
  isClarifyRerunCause(cause: string | null | undefined): boolean
  continuesClarifyLineage(causesNewestFirst: ReadonlyArray<string | null | undefined>): boolean
  /** The error-message prefix of a suppressed ask-back (`workflowOutputEnvelope` in shared). */
  readonly clarifyForbiddenPrefix: string
  /** RFC-098 B3 / RFC-407: a fan-out shard value's cross-generation reuse identity (sha256 hex). */
  shardValueHash(value: string): string
  decideResumeSessionId(input: {
    readonly sessionMode: 'isolated' | 'inline'
    readonly sourceSessionId: string | null | undefined
    readonly supportsSessionResume?: boolean
  }): {
    readonly resumeSessionId?: string
    readonly fallbackReason?: agentRunHistory.ClarifyInlineFallbackReason
    readonly inlineMode: boolean
  }
}

/** RFC-345 T4a — the agent's frozen resource injection: catalog snapshots plus owner-bound material. */
export type AgentInjection =
  | {
      readonly kind: 'ok'
      readonly spec: {
        readonly agent: TaskExecutionAgentSnapshot
        readonly dependents: readonly TaskExecutionAgentSnapshot[]
        readonly mcps: readonly TaskExecutionMcpSnapshot[]
        readonly material: TaskAgentResourceMaterial
      }
      readonly notices: readonly []
    }
  | { readonly kind: 'failed'; readonly summary: string; readonly message: string }

export interface AgentResources {
  injection(agentId: string): Promise<AgentInjection>
  /** An agent the platform declares itself (the orchestrator): no catalog row, and no resources of its own. */
  syntheticInjection(agent: Agent): AgentInjection
  /** RFC-060 D.T7 / RFC-407: the declared kind of a fan-out source port (null when unknown). */
  sourcePortKind(nodeId: string, portName: string): Promise<string | null>
}

export interface AgentRunHistoryPort {
  countAgentTextEvents: BoundHistory<typeof agentRunHistory.countAgentTextEvents>
  priorDoneGenerationsForRun: BoundHistory<typeof agentRunHistory.priorDoneGenerationsForRun>
  lineageCausesNewestFirst: BoundHistory<typeof agentRunHistory.lineageCausesNewestFirst>
  readPriorAgentSession: BoundHistory<typeof agentRunHistory.readPriorAgentSession>
  freshestPriorRunWithOutput: BoundHistory<typeof agentRunHistory.freshestPriorRunWithOutput>
  composePriorOutputBlock: BoundHistory<typeof agentRunHistory.composePriorOutputBlock>
  readStderrText: BoundHistory<typeof agentRunHistory.readStderrText>
  recordClarifyInlineEvent: BoundHistory<typeof agentRunHistory.recordClarifyInlineEvent>
}

/** Task-level run fields the binding supplies; the body assembles everything else. */
type TaskLevelRunFields =
  | 'persistence'
  | 'observationInvocations'
  | 'runtimeRegistry'
  | 'runtimeSessionLeases'
  | 'signal'
  | 'memorySnapshots'
  | 'memoryInjectionQueries'
  | 'subagentLiveCapture'
export type AgentRunRequest = Omit<TaskAgentRunPolicy, TaskLevelRunFields>
export type AgentRunLaunch = Omit<TaskAgentRunScope, 'taskId' | 'nodeRunId' | 'taskMountRefs'>

type FrozenAgentRuntime = Awaited<ReturnType<TaskAgentRuntimeBindings['resolve']>>
export interface AgentRuntimePort {
  ofSession: TaskAgentRuntimeBindings['ofSession']
  resolve: TaskAgentRuntimeBindings['resolve']
  runAgent(request: AgentRunRequest, launch: AgentRunLaunch): Promise<RunResult>
  /** The selected runtime driver's own session-not-found detector; undefined when it has none. */
  detectSessionNotFound(
    protocol: FrozenAgentRuntime['protocol'],
    stderr: string,
  ): boolean | undefined
}

/** RFC-407: the fan-out lines log through their own child logger; the other lanes use the task log. */
export interface AgentWorkspacePort {
  createIsoUnderLock(isoKeyRunId: string, log?: Logger): Promise<IsoHandle>
  /** RFC-130 D19: the folder of an earlier run whose session goes on; `null` when that folder is gone. */
  takeOverNodeIso(run: {
    readonly nodeRunId: string
    readonly earlierRunId: string
  }): Promise<IsoHandle | null>
  persistIsoBase(nodeRunId: string, handle: IsoHandle): Promise<void>
  mergeBackAndSettle(input: {
    handle: IsoHandle
    nodeRunId: string
    via: 'live'
    extraForcedContainerPaths?: string[]
    conflictResolver(
      conflicts: MergeBackConflict[],
      containerPath: IsoHandle['containerPath'],
    ): Promise<MergeConflictResolution>
    log?: Logger
  }): Promise<MergeSettleOutcome>
  markMergeFailed(nodeRunId: string, message: string, log?: Logger): Promise<void>
  /** RFC-167 / RFC-187 T8: close this run's merge state as abandoned (its delta never reaches canonical). */
  abandonMerge(
    nodeRunId: string,
    reason: Extract<MergeStateTransitionEvent, { kind: 'abandon' }>['reason'],
  ): Promise<boolean>
  discardNodeIso(handle: IsoHandle, log?: Logger): Promise<void>
  /** RFC-193 K1: this run's own port files, relative to the port fallback mount. */
  portFileContainerPaths(portFilePaths: readonly string[]): string[]
  /** RFC-370 / RFC-407: finish a fan-out row's interrupted merge-back before it can be reused. */
  completeInterruptedMerge(
    run: NodeExecutionSnapshot,
    log: Logger,
  ): Promise<InterruptedMergeCompletion>
  /** RFC-407: whether this iso adopted a still-running execution (its delta must not be undone). */
  adoptedExecution(handle: IsoHandle): boolean
  /** RFC-130 D9 / RFC-407: undo a shard's previously merged delta inside its fresh iso. */
  undoShard(
    handle: IsoHandle,
    input: {
      readonly workspaceRef: IsoHandle['repos'][number]['isoWorktreePath']
      readonly priorNodeCommit: string | undefined
      readonly priorBaseCommit: string | undefined
      readonly log: Logger
      readonly forcedRelativePaths: IsoHandle['repos'][number]['forcedRepoRelPaths']
    },
  ): boolean | Promise<boolean>
}

export interface AgentNodeExecutionPorts {
  readonly task: AgentTaskFacts
  readonly policy: AgentExecutionPolicy
  readonly log: Logger
  readonly agentSem: Semaphore
  /** RFC-407: the fan-out subprocess pool (shards and aggregators hold it with the agent pool). */
  readonly subprocessSem: Semaphore
  readonly resources: AgentResources
  readonly collaboration: AgentCollaborationPort
  /** RFC-482: the node's clarify directive, read from Task Execution's own table (not through collaboration). */
  readonly clarifyDirectives: TaskClarifyDirectiveReads
  readonly rules: AgentRules
  readonly input: ScriptInputPort
  readonly ledger: Pick<
    ScriptRunLedger,
    | 'listNodeRuns'
    | 'resolveSchedulerRunRow'
    | 'mintNodeRun'
    | 'setNodeRunStatus'
    | 'transitionNodeRunStatus'
    | 'loadEnvelopeNonce'
    | 'appendEvent'
  > & {
    read: NodeExecutionPersistence['read']
    patch(input: WithoutContext<Parameters<NodeExecutionPersistence['patch']>[0]>): Promise<boolean>
    /** RFC-407: a run's captured port outputs (fan-out replay). */
    listOutputs: NodeExecutionPersistence['listOutputs']
    /** RFC-098 B3 / RFC-407: the fan-out candidate selection over a wrapper generation. */
    shardSet: RunSelectionReader['shardSet']
  }
  readonly history: AgentRunHistoryPort
  readonly runtime: AgentRuntimePort
  readonly workspace: AgentWorkspacePort
  readonly observer: AgentRunSettledObserver
  readonly status: NodeStatusEvents
  readonly diagnostics: ExecutionDiagnostics & {
    /** The drive was stopped while it waited to open a workspace: nothing went wrong with the run. */
    isWorkspaceOpeningStopped(error: unknown): boolean
  }
  readonly conflicts: MergeConflictResolver
}
