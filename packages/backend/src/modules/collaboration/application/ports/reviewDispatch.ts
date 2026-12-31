// RFC-687 (RFC-294 S15 batch 6c) — the ports of the review dispatch (`application/review/reviewDispatch.ts`), implemented
// in `infrastructure/review/reviewDispatchStore.ts`:
//   · the reads on the root handle — one member per HEAD 2dbd602 statement or task-execution participant call, handed
//     back as is (the use case maps and filters what they return);
//   · the store on the root handle — the legacy path's mint (task-execution's mint operations, its own transaction) and
//     the document version insert, which announces its task to RFC-633's statistics after commit, as HEAD did;
//   · the transaction runner — two members, each forwarding inline to its primitive: the upstream's
//     `databaseSessionFor(db).snapshotRead` and the dispatch's `databaseSessionFor(db).transaction` (three call sites), opened with
//     the sessions below, whose members are one HEAD call each (the empty-source refresh's comment delete and document
//     supersede stay one member, with the one RFC-633 hint HEAD gave them);
//   · the dependencies: the task-keyed review mutation FIFO, the reads, the store, the runner, the gate park, the command
//     context factory, the port artifact read, the document file write and the upstream agent profiles.
// The use case reads, decides and throws inside the runner's callbacks; the members decide nothing.
import type {
  HumanGateNodeRunMintOperations,
  HumanGateNodeRunMintParticipantInTx,
  HumanGateNodeRunStateParticipantInTx,
  HumanGatePersistenceParticipantInTx,
  HumanGateTaskTransitionParticipantInTx,
} from '@/modules/task-execution/public/participants'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type { PortArtifactReader } from '@/modules/task-execution/public/queries'
import type {
  TaskGateQueries,
  TaskNodeOutputReads,
  TaskNodeRunReads,
  TaskRunSelectionReads,
} from '@/modules/task-execution/public/types'
import type { ReviewCommentRow, ReviewDocumentRow } from '../../domain/reviewDocumentRows'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import type { CollaborationCommandContext } from '../../public/types'
import type { HumanGateParkPort } from './humanGatePark'
import type { TaskReviewMutationLock } from './taskReviewMutationLock'

/**
 * Where a review is asked: in one body of the wrapper around it, in one round of that body. A wrapper that starts anew
 * begins a new body, and what was decided in the one before says nothing about the documents of this one.
 */
export type ReviewPlace = Readonly<{
  taskId: string
  nodeId: string
  /** The run of the wrapper around the review; null = outside every wrapper. */
  containerRunId: string | null
  iteration: number
}>

/** The dispatch's reads on the root handle: each member is one HEAD statement or call, handed back as is. */
export interface ReviewDispatchReads {
  /** The task's gate context (task-execution's task-gate read; empty when the task is gone). */
  taskContexts(taskId: string): ReturnType<TaskGateQueries['listContexts']>
  /** One node run (task-execution's node-run read), for the review frame's container chain. */
  run(nodeRunId: string): ReturnType<TaskNodeRunReads['read']>
  /** The upstream run's output port (task-execution's node-output read; null when it is not there). */
  sourcePort(sourceRunId: string, portName: string): ReturnType<TaskNodeOutputReads['readPort']>
  /** The review node's runs in its place (task-execution's node-run read; no `ORDER BY` given). */
  reviewRuns(input: ReviewPlace): ReturnType<TaskNodeRunReads['list']>
  /** The upstream runs a review run recorded consuming (task-execution's run selection). */
  consumed(nodeRunId: string): ReturnType<TaskRunSelectionReads['consumed']>
  /** The run's documents on the source port, any decision (no `ORDER BY`). */
  runPortDocuments(
    reviewNodeRunId: string,
    sourcePortName: string,
  ): PromiseLike<readonly ReviewDocumentRow[]>
  /** The ids of the same runs (task-execution's node-run field read), for the prior round. */
  priorRunIds(input: ReviewPlace): Promise<readonly Readonly<{ id: string }>[]>
  /** The review node's documents on those runs (no `ORDER BY`). */
  priorRoundDocuments(
    reviewNodeId: string,
    reviewNodeRunIds: readonly string[],
  ): PromiseLike<readonly ReviewDocumentRow[]>
  /** The documents the gate open committed (no `ORDER BY`). */
  documents(ids: readonly string[]): PromiseLike<readonly ReviewDocumentRow[]>
  /** The run's pending documents on the source port (no `ORDER BY`). */
  pendingDocuments(
    reviewNodeRunId: string,
    sourcePortName: string,
  ): PromiseLike<readonly ReviewDocumentRow[]>
  /** The newest version index of the run's port (and item: NULL for a single document), `ORDER BY … DESC LIMIT 1`. */
  latestVersionIndex(
    input: Readonly<{
      reviewNodeRunId: string
      sourcePortName: string
      itemIndex: number | undefined
    }>,
  ): PromiseLike<readonly Readonly<{ versionIndex: number }>[]>
}

/** A document version the dispatch archives, with the id, clock and path the use case drew or got for it. */
export type ReviewDocumentVersionInsert = Readonly<{
  id: string
  taskId: string
  reviewNodeId: string
  reviewNodeRunId: string
  sourceNodeId: string
  sourcePortName: string
  versionIndex: number
  reviewIteration: number
  /** Where the body file was written (the content reference the row carries). */
  bodyPath: string
  /** The body itself, for the content reference's digest and size. */
  body: string
  promptSnapshot: string | null
  sourceFilePath: string | null
  itemIndex: number | null
  selection: ReviewDocumentRow['selection']
  itemPath: string | null
  selectionStale: boolean | null
  roundGeneration: number | null
  createdAt: number
}>

/** The dispatch's writes on the root handle (each owns its statement or transaction). */
export interface ReviewDispatchStore {
  /** Mints the awaiting review run (task-execution's mint operations, in their own transaction). */
  mintNodeRun(input: Parameters<HumanGateNodeRunMintOperations['mint']>[0]): Promise<string>
  /** Inserts one pending document version and announces its task after commit (RFC-633). */
  insertDocumentVersion(row: ReviewDocumentVersionInsert): Promise<void>
}

/** The upstream's statements in the dispatch's snapshot read: each member is one HEAD call. */
export interface ReviewSourceSnapshotSession {
  /** task-execution's run selection: the current run of the source slot. */
  current(
    ...args: Parameters<TaskRunSelectionReads['current']>
  ): ReturnType<TaskRunSelectionReads['current']>
  /** One node run (task-execution's node-run read on this snapshot). */
  run(nodeRunId: string): ReturnType<TaskNodeRunReads['read']>
}

/** The task-execution human-gate persistence the dispatch writes through, as one participant on the transaction. */
export type ReviewDispatchHumanGate = Pick<
  HumanGatePersistenceParticipantInTx,
  'lockTask' | 'writeReviewOutput' | 'appendTextEvent'
>

/**
 * The dispatch's statements inside one write transaction: each member is one call of HEAD's transaction callback,
 * verbatim (a statement, a task-execution participant call or a shared helper). A task-execution participant is built
 * by a getter, where HEAD built it — before the call's arguments are evaluated (one of them draws the clock) — and the
 * use case calls it as HEAD did (`humanGate()` once for several calls where HEAD reused one). Reads hand back the pending
 * query itself. The members decide nothing: the use case picks the rows and the values.
 */
export interface ReviewDispatchSession {
  /** The owner fence (explicit > ambient > ownerless), with or without the clock HEAD gave it. */
  fence(
    input: Readonly<{ taskId: string; context?: TaskExecutionContextRef; now?: number }>,
  ): Promise<void>
  /** task-execution's human-gate persistence participant on this transaction (the task lock, the outputs, the event). */
  humanGate(): ReviewDispatchHumanGate
  /** task-execution's human-gate node-run state participant on this transaction. */
  nodeRunState(): Pick<HumanGateNodeRunStateParticipantInTx, 'transitionNodeRunStatus'>
  /** task-execution's human-gate node-run mint participant on this transaction. */
  nodeRunMint(): Pick<HumanGateNodeRunMintParticipantInTx, 'mint'>
  /** task-execution's human-gate task transition participant on this transaction. */
  taskTransition(): Pick<HumanGateTaskTransitionParticipantInTx, 'transition'>
  /** One node run (task-execution's node-run read on this transaction). */
  run(nodeRunId: string): ReturnType<TaskNodeRunReads['read']>
  /** The run's pending document ids on the source port (no `ORDER BY`). */
  pendingDocumentIds(
    reviewNodeRunId: string,
    sourcePortName: string,
  ): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The comments of those documents (no `ORDER BY`). */
  documentComments(docVersionIds: readonly string[]): PromiseLike<readonly ReviewCommentRow[]>
  /** Releases the content publications of the given comment rows. */
  releaseComments(rows: readonly ReviewCommentRow[], now: number): Promise<void>
  /**
   * Drops the documents' comments, supersedes the documents (`upstream-refreshed`) and announces the task to RFC-633's
   * statistics once this transaction commits — HEAD's one block, with its one hint.
   */
  supersedePendingDocuments(
    taskId: string,
    docVersionIds: readonly string[],
    decidedAt: number,
  ): Promise<void>
  /** Records the run's consumed upstream runs (task-execution's consumed-inputs participant, given this transaction). */
  recordConsumed(nodeRunId: string, legacyJson: string): Promise<void>
}

/** The two primitives: each member forwards, inline, to the one HEAD called. A throw rolls back. */
export interface ReviewDispatchTransactions {
  /** The upstream's `databaseSessionFor(db).snapshotRead`. */
  snapshotRead<T>(body: (session: ReviewSourceSnapshotSession) => Promise<T>): Promise<T>
  /** The dispatch's `databaseSessionFor(db).transaction`. */
  write<T>(body: (session: ReviewDispatchSession) => Promise<T>): Promise<T>
}

/** Where a document version's body is written, and the write (before the version's id and clock are drawn). */
export interface ReviewDocumentFiles {
  /** Writes the body under the app home at the version's path and hands the path back. */
  write(
    input: Readonly<{
      taskId: string
      reviewNodeId: string
      sourcePortName: string
      versionIndex: number
      itemIndex: number | undefined
      body: string
    }>,
  ): string
}

/** Everything the review dispatch takes from persistence, task-execution, the file system and the deployment. */
export interface ReviewDispatchDependencies {
  /** The task-keyed review mutation FIFO (requested in the call, before the use case's first await). */
  readonly lock: TaskReviewMutationLock
  readonly reads: ReviewDispatchReads
  readonly store: ReviewDispatchStore
  readonly transactions: ReviewDispatchTransactions
  /** The gate park (task-execution's `parkPreparedHumanGate`, with HEAD's argument object and no clock). */
  readonly park: HumanGateParkPort
  /** The selected port artifact reader's read (selected where HEAD selected it, at the read). */
  readArtifacts(
    input: Parameters<PortArtifactReader['read']>[0],
  ): ReturnType<PortArtifactReader['read']>
  readonly files: ReviewDocumentFiles
  readonly upstreamAgents: ReviewUpstreamAgentPort
  /** Whether the deployment gave a review artifact selection (an awaiting round with no pending document refreshes). */
  readonly reviewArtifactsSelected: boolean
  /** The collaboration command context the gate open and the prior round's body reads run on (built where HEAD built it). */
  commandContext(): CollaborationCommandContext
}
