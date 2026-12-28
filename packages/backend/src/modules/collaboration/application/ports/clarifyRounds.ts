// RFC-684 (RFC-294 S15 batch 5b) — the ports of the clarify round use cases (`application/clarify/`: `openRound.ts`,
// `designerReadiness.ts`, `crossClarifyShortCircuit.ts`, `workgroupClarify.ts`), implemented in
// `infrastructure/clarify/roundStore.ts`:
//   · the reads on the root handle — one member per HEAD 752ef5deb statement or task-execution participant call, handed
//     back as is; the round projection (row read → answer projection → `rowToRound`) hands back the DTO whole;
//   · the transaction runner — two members (the cross-clarify short circuit, the autonomous dismissal), each forwarding
//     inline to `databaseSessionFor(db).transaction`, opened with the transaction-scoped sessions below, whose members are
//     one HEAD call each;
//   · the use cases' dependencies (the gate park, `./humanGatePark.ts`; the command context factory; the broadcast).
// The use cases read, decide and throw inside the runner's callbacks; the members decide nothing.
import type {
  ClarifyAnswer,
  ClarifyDirective,
  ClarifyQuestion,
  ClarifyRoundKind,
  ClarifyRoundStatus,
  ClarifyTerminatedAs,
  ClarifyTruncationWarning,
  TaskWsMessage,
} from '@agent-workflow/shared'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type {
  HumanGateNodeRunSetRequest,
  WorkgroupAssignmentRequeueRequest,
} from '@/modules/task-execution/public/participants'
import type { NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'
import type { TaskWorkgroupConfig } from '@/modules/task-execution/public/types'
import type { CollaborationCommandContext } from '../../public/types'
import type { HumanGateParkPort } from './humanGatePark'

/** Service-layer round DTO — unified column vocabulary, parsed JSON fields. */
export interface ClarifyRoundDto {
  id: string
  taskId: string
  kind: ClarifyRoundKind
  /** Asking agent (self: source agent; cross: questioner). */
  askingNodeId: string
  askingNodeRunId: string
  askingShardKey: string | null
  /** Human-gate node (self: clarify node; cross: cross-clarify node). */
  intermediaryNodeId: string
  intermediaryNodeRunId: string
  /** Cross only: designer resolved from the to_designer edge. NULL for self. */
  targetConsumerNodeId: string | null
  loopIter: number
  iteration: number
  questions: ClarifyQuestion[]
  answers?: ClarifyAnswer[]
  directive: ClarifyDirective | null
  status: ClarifyRoundStatus
  truncationWarnings?: ClarifyTruncationWarning[]
  designerRunTriggeredAt: number | null
  createdAt: number
  answeredAt: number | null
  answeredBy: string | null
  abandonedAt: number | null
  /** T9: normalized terminal discriminator ('canceled' self / 'abandoned' cross). */
  terminatedAs: ClarifyTerminatedAs | null
}

/** The clarify round use cases' reads on the root handle: each member is one HEAD statement or call, handed back as is. */
export interface ClarifyRoundReads {
  /** The self rounds of one (clarify node, asking shard, round index) in the frame, oldest first: their gate runs. */
  selfGateRounds(
    input: Readonly<{
      taskId: string
      intermediaryNodeId: string
      shardKey: string | null
      iteration: number
      containerRunId: string | null
    }>,
  ): PromiseLike<readonly Readonly<{ intermediaryNodeRunId: string }>[]>
  /** One gate run (task-execution's node-run read, `limit: 1`). */
  gateRuns(runId: string): Promise<readonly NodeRunFactSnapshot[]>
  /** The status of the round one gate run holds (`LIMIT 1`). */
  gateRoundStatuses(
    gateRunId: string,
  ): PromiseLike<readonly Readonly<{ status: ClarifyRoundStatus }>[]>
  /** The latest cross round's iteration of one (cross-clarify node, loop iteration) in the frame (`LIMIT 1`). */
  latestCrossIterations(
    input: Readonly<{
      taskId: string
      intermediaryNodeId: string
      loopIter: number
      containerRunId: string | null
    }>,
  ): PromiseLike<readonly Readonly<{ iteration: number }>[]>
  /** The task's name, frozen workflow and lifecycle revision (task-execution's definition context; empty when gone). */
  taskDefinitionContexts(taskId: string): Promise<
    readonly Readonly<{
      name: string
      workflowSnapshot: string
      lifecycleEventRevision: number
    }>[]
  >
  /** The round projection of one round id (row, answer projection, DTO); undefined when the row is not there. */
  roundById(roundId: string): Promise<ClarifyRoundDto | undefined>
  /**
   * The round projection of the latest cross round of one (cross-clarify node, loop iteration); `containerRunId`
   * undefined = not frame-scoped. Undefined when there is none.
   */
  latestCrossRound(
    input: Readonly<{
      taskId: string
      intermediaryNodeId: string
      loopIter: number
      containerRunId?: string | null
    }>,
  ): Promise<ClarifyRoundDto | undefined>
  /** The questioner node's clarify directive row (task-execution's directive persistence `getRow(taskId, nodeId)`). */
  questionerDirective(
    taskId: string,
    questionerNodeId: string,
  ): Promise<Readonly<{ directive: ClarifyDirective }> | undefined>
  /** The task's workgroup configuration (task-execution's dispatch context; empty when the task is gone). */
  dispatchContexts(
    taskId: string,
  ): Promise<readonly Readonly<{ config: TaskWorkgroupConfig | null }>[]>
  /** One asker's clarify directive (the directive store's `get`; null when there is none). */
  askerDirective(
    input: Readonly<{ taskId: string; nodeId: string; shardKey: string }>,
  ): Promise<Readonly<{ directive: ClarifyDirective }> | null>
  /** The asking node and shard of every self round of the task. */
  selfRoundAskers(
    taskId: string,
  ): PromiseLike<readonly Readonly<{ nodeId: string; shardKey: string | null }>[]>
  /**
   * RFC-693: one asker's clarify directive as the workgroup ask gate reads it (task-execution's directive persistence
   * `get`, built on this handle at the read; undefined when there is none).
   */
  askGateDirective(
    taskId: string,
    nodeId: string,
    askerKey: string,
  ): Promise<ClarifyDirective | undefined>
}

/** The cross-clarify short circuit's statements on its one write transaction: each member is one HEAD call. */
export interface CrossClarifyShortCircuitSession {
  /** The task write fence (explicit context > ambient context > ownerless). */
  fence(
    input: Readonly<{ taskId: string; context?: TaskExecutionContextRef; now: number }>,
  ): Promise<void>
  /** The human-gate node-run status CAS (task-execution's participant on this transaction). */
  setNodeRunStatus(input: HumanGateNodeRunSetRequest): Promise<unknown>
}

/** The autonomous dismissal's statements on its one transaction: each member is one HEAD call. */
export interface AutonomousDismissalSession {
  /** The task's open self rounds (no `ORDER BY`). */
  openSelfRounds(taskId: string): PromiseLike<
    readonly Readonly<{
      id: string
      nodeRunId: string
      nodeId: string
      shardKey: string | null
    }>[]
  >
  /** The parked gate run's status (task-execution's node-run read on this transaction). */
  parkRunStatus(nodeRunId: string): Promise<Readonly<{ status: string }> | null>
  /** The human-gate node-run status CAS (task-execution's participant on this transaction). */
  setNodeRunStatus(input: HumanGateNodeRunSetRequest): Promise<unknown>
  /** The answer write port's `awaiting_human` → `canceled` transition of the round, on this transaction. */
  cancelRound(roundId: string): Promise<boolean>
  /** The workgroup assignments' requeue (task-execution's participant on this transaction); the ids that changed. */
  requeueAssignments(input: WorkgroupAssignmentRequeueRequest): Promise<readonly string[]>
}

/** The two write transactions, each a `databaseSessionFor(db).transaction`. A throw rolls back. */
export interface ClarifyRoundTransactions {
  /** The cross-clarify short circuit's. */
  shortCircuit<T>(body: (session: CrossClarifyShortCircuitSession) => Promise<T>): Promise<T>
  /** The autonomous dismissal's. */
  dismissal<T>(body: (session: AutonomousDismissalSession) => Promise<T>): Promise<T>
}

/** What opening a round takes: the reads, the gate park and the command context factory (built where HEAD built it). */
export interface ClarifyRoundOpenDependencies {
  readonly reads: ClarifyRoundReads
  readonly park: HumanGateParkPort
  /** The collaboration command context the gate open preparation runs on (HEAD built it per call, before preparing). */
  commandContext(): CollaborationCommandContext
}

/** What the cross-clarify short circuit takes. */
export interface CrossClarifyShortCircuitDependencies {
  readonly reads: ClarifyRoundReads
  readonly transactions: ClarifyRoundTransactions
}

/** The frames the autonomous dismissal sends after its transaction commits. */
export type AutonomousDismissalFrame = Extract<
  TaskWsMessage,
  { type: 'node.status' } | { type: 'wg.assignment.updated' }
>

/** RFC-693: the workgroup turn's ask gate input (the turn snapshot's members and budget, the asker's node and shard). */
export interface WorkgroupClarifyAskInput {
  readonly taskId: string
  readonly nodeId: string
  readonly shardKey: string | null
  readonly members: ReadonlyArray<{ readonly memberType: 'agent' | 'human' }>
  readonly clarifyBudget: number | undefined
}

/** RFC-693: may this workgroup asker ask a human now (RFC-207 §3.7.2's one decision point; the binding is infrastructure's). */
export interface WorkgroupClarifyAskGate {
  allowed(input: WorkgroupClarifyAskInput): Promise<boolean>
}

/** What the workgroup clarify use cases (the live permit and the autonomous dismissal) take. */
export interface WorkgroupClarifyDependencies {
  readonly reads: ClarifyRoundReads
  readonly transactions: ClarifyRoundTransactions
  /** The application's task topic (RFC-669); called after the transaction returns. */
  readonly broadcast: (taskId: string, frame: AutonomousDismissalFrame) => void
}
