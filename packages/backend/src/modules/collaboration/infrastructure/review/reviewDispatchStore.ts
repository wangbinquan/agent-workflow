// RFC-687 (RFC-294 S15 batch 6c) — the review dispatch's persistence adapter (`application/ports/reviewDispatch.ts`; the
// use case is `application/review/reviewDispatch.ts`), from HEAD 2dbd602's `infrastructure/review.ts` (deleted):
//   · the reads on the root handle — one member per statement or task-execution participant call of the dispatch,
//     verbatim, handed back as is;
//   · the store on the root handle — the legacy path's mint (task-execution's mint operations) and the document version
//     insert, which announces its task after commit (RFC-633, the hint HEAD's `createDocVersion` gave it);
//   · the transaction runner — its two members forward, inline, to the primitives HEAD called
//     (`databaseSessionFor(db).snapshotRead` for the upstream, `withTaskExecutionWrite` for the three writes) and open
//     the sessions on those transactions: each member is one call of HEAD's callbacks, verbatim, building the
//     task-execution participant it calls where HEAD built it (the empty-source refresh's comment delete and document
//     supersede stay one member with HEAD's one hint);
//   · the document body file (HEAD's path convention and local write) and the dependencies' factory: the task-keyed
//     mutation lock, the gate park (RFC-684's port, with no clock), the command context with HEAD's input and the port
//     artifact read through the selected reader.
// It decides nothing: no business error is built or thrown here.
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { SYSTEM_DECIDER } from '@agent-workflow/shared'
import {
  fenceTaskWrite,
  selectPortArtifactReader,
  withTaskExecutionWrite,
} from '@/modules/task-execution/public/participants'
import type { PortArtifactReader } from '@/modules/task-execution/public/queries'
import { legacyContentRef } from '@/platform/content/contentRef'
import type { ContentStore } from '@/platform/content/contentStore'
import {
  contentRowColumns,
  releaseContentRowsInTx,
} from '@/platform/content/infrastructure/contentStore'
import { reviewBodyPath } from '@/platform/content/locations/review'
import { sha256Hex } from '@/platform/contracts/hash'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { CollaborationTaskRolePolicy } from '../../application/ports/collaborationTaskRolePolicy'
import type { ReviewArtifactSelection } from '../../application/ports/reviewArtifactSelection'
import type {
  ReviewDispatchDependencies,
  ReviewDispatchReads,
  ReviewDispatchSession,
  ReviewDispatchStore,
  ReviewDispatchTransactions,
  ReviewDocumentFiles,
  ReviewSourceSnapshotSession,
} from '../../application/ports/reviewDispatch'
import type {
  HumanGateTaskLockPort,
  ReviewUpstreamAgentPort,
} from '../../composition/required-ports'
import { createHumanGateParkPort } from '../clarify/roundStore'
import { collaborationFactsChangedAfterCommit } from '../collaborationFactChanges'
import { createCollaborationCommandContext } from '../collaborationCommandContext'
import { writeLegacyReviewBody } from '../local/fileReviewArtifactContent'
import { createTaskReviewMutationLock } from '../reviewMutationLock'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'

/** The dispatch's reads on the root handle. Reads hand back the query or the participant call itself. */
export function createReviewDispatchReads(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewDispatchReads {
  return Object.freeze<ReviewDispatchReads>({
    taskContexts(taskId) {
      return taskExecutionParticipants.createTaskGateQueries(db).listContexts([taskId])
    },
    run(nodeRunId) {
      return taskExecutionParticipants.createNodeRunQueries(db).read(nodeRunId)
    },
    sourcePort(sourceRunId, portName) {
      return taskExecutionParticipants.createNodeOutputQueries(db).readPort(sourceRunId, portName)
    },
    reviewRuns({ taskId, nodeId, iteration }) {
      return taskExecutionParticipants.createNodeRunQueries(db).list({
        taskId: taskId,
        nodeId: nodeId,
        iteration: iteration,
      })
    },
    consumed(nodeRunId) {
      return taskExecutionParticipants.createRunSelectionReader(db).consumed(nodeRunId)
    },
    runPortDocuments(reviewNodeRunId, sourcePortName) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeRunId, reviewNodeRunId),
            eq(docVersions.sourcePortName, sourcePortName),
          ),
        )
    },
    priorRunIds({ taskId, nodeId, iteration }) {
      return taskExecutionParticipants.createNodeRunQueries(db).listFields(
        {
          taskId: taskId,
          nodeId: nodeId,
          iteration: iteration,
        },
        ['id'],
      )
    },
    priorRoundDocuments(reviewNodeId, reviewNodeRunIds) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeId, reviewNodeId),
            inArray(docVersions.reviewNodeRunId, [...reviewNodeRunIds]),
          ),
        )
    },
    documents(ids) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(inArray(docVersions.id, [...ids]))
    },
    pendingDocuments(reviewNodeRunId, sourcePortName) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeRunId, reviewNodeRunId),
            eq(docVersions.sourcePortName, sourcePortName),
            eq(docVersions.decision, 'pending'),
          ),
        )
    },
    latestVersionIndex({ reviewNodeRunId, sourcePortName, itemIndex }) {
      const { docVersions } = tablesOf(db)
      return db
        .select({ versionIndex: docVersions.versionIndex })
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeRunId, reviewNodeRunId),
            eq(docVersions.sourcePortName, sourcePortName),
            itemIndex !== undefined
              ? eq(docVersions.itemIndex, itemIndex)
              : isNull(docVersions.itemIndex),
          ),
        )
        .orderBy(desc(docVersions.versionIndex))
        .limit(1)
    },
  })
}

/** The dispatch's writes on the root handle. */
export function createReviewDispatchStore(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewDispatchStore {
  return Object.freeze<ReviewDispatchStore>({
    mintNodeRun(request) {
      return taskExecutionParticipants.createHumanGateNodeRunMintOperations(db).mint(request)
    },
    async insertDocumentVersion(row) {
      const { docVersions } = tablesOf(db)
      await insertOne(db, docVersions, {
        id: row.id,
        taskId: row.taskId,
        reviewNodeId: row.reviewNodeId,
        reviewNodeRunId: row.reviewNodeRunId,
        sourceNodeId: row.sourceNodeId,
        sourcePortName: row.sourcePortName,
        versionIndex: row.versionIndex,
        reviewIteration: row.reviewIteration,
        ...contentRowColumns(
          legacyContentRef('review-body-path', 'local-file', row.bodyPath, {
            sha256: sha256Hex(Buffer.from(row.body)),
            size: Buffer.byteLength(row.body),
            mediaType: 'text/markdown',
          }),
        ),
        commentsJson: '[]',
        decision: 'pending',
        decisionReason: null,
        promptSnapshot: row.promptSnapshot,
        sourceFilePath: row.sourceFilePath,
        itemIndex: row.itemIndex,
        selection: row.selection,
        itemPath: row.itemPath,
        selectionStale: row.selectionStale,
        roundGeneration: row.roundGeneration,
        decidedAt: null,
        decidedBy: null,
        createdAt: row.createdAt,
      })
      // RFC-633 §2.3: gate-round document version writes announce their task after commit.
      collaborationFactsChangedAfterCommit(db, [row.taskId])
    },
  })
}

/** The upstream's statements on the dispatch's snapshot read. */
export function createReviewSourceSnapshotSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewSourceSnapshotSession {
  return Object.freeze<ReviewSourceSnapshotSession>({
    current(...args) {
      return taskExecutionParticipants.createRunSelectionReader(tx).current(...args)
    },
    run(nodeRunId) {
      return taskExecutionParticipants.createNodeRunQueries(tx).read(nodeRunId)
    },
  })
}

/** The dispatch's statements on one `withTaskExecutionWrite`. Reads hand back the pending query itself. */
export function createReviewDispatchSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewDispatchSession {
  const participants = taskExecutionParticipants
  return Object.freeze<ReviewDispatchSession>({
    fence(input) {
      return fenceTaskWrite(tx, input)
    },
    humanGate() {
      return participants.createHumanGatePersistenceParticipantInTx(tx)
    },
    nodeRunState() {
      return participants.createHumanGateNodeRunStateParticipantInTx(tx)
    },
    nodeRunMint() {
      return participants.createHumanGateNodeRunMintParticipantInTx(tx)
    },
    taskTransition() {
      return participants.createHumanGateTaskTransitionParticipantInTx(tx)
    },
    run(nodeRunId) {
      return participants.createNodeRunQueries(tx).read(nodeRunId)
    },
    pendingDocumentIds(reviewNodeRunId, sourcePortName) {
      const { docVersions } = tablesOf(tx)
      return tx
        .select({ id: docVersions.id })
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeRunId, reviewNodeRunId),
            eq(docVersions.sourcePortName, sourcePortName),
            eq(docVersions.decision, 'pending'),
          ),
        )
    },
    documentComments(docVersionIds) {
      const { reviewComments } = tablesOf(tx)
      return tx
        .select()
        .from(reviewComments)
        .where(inArray(reviewComments.docVersionId, [...docVersionIds]))
    },
    releaseComments(rows, now) {
      return releaseContentRowsInTx(tx, 'review-comment', rows, now)
    },
    async supersedePendingDocuments(taskId, docVersionIds, decidedAt) {
      const { docVersions, reviewComments } = tablesOf(tx)
      await tx
        .delete(reviewComments)
        .where(inArray(reviewComments.docVersionId, [...docVersionIds]))
      await tx
        .update(docVersions)
        .set({
          decision: 'superseded',
          decisionReason: 'upstream-refreshed',
          decidedBy: SYSTEM_DECIDER,
          decidedAt,
        })
        .where(inArray(docVersions.id, [...docVersionIds]))
      // RFC-633 §2.3: the empty-source refresh retires the pending round without a
      // committed event; announced once this transaction commits.
      collaborationFactsChangedAfterCommit(tx, [taskId])
    },
    recordConsumed(nodeRunId, legacyJson) {
      return participants.createConsumedInputsParticipantInTx().record(tx, nodeRunId, {
        legacyJson: legacyJson,
      })
    },
  })
}

/** The runner on the root handle: each member forwards inline to HEAD's primitive and opens its session. */
export function createReviewDispatchTransactions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewDispatchTransactions {
  return Object.freeze<ReviewDispatchTransactions>({
    snapshotRead: <T>(body: (session: ReviewSourceSnapshotSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).snapshotRead(async (tx) =>
        body(createReviewSourceSnapshotSession(tx, taskExecutionParticipants)),
      ),
    write: <T>(body: (session: ReviewDispatchSession) => Promise<T>): Promise<T> =>
      withTaskExecutionWrite(db, async (tx) =>
        body(createReviewDispatchSession(tx, taskExecutionParticipants)),
      ),
  })
}

/**
 * Relative path (anchored at app home) for a doc_version body. Used both for
 * the DB index and the file on disk. Returns POSIX-style separators so paths
 * round-trip through SQLite cleanly on Windows / macOS / Linux.
 * (RFC-686: no longer exported — its one caller is the document body write below.)
 */
function docVersionRelativePath(
  taskId: string,
  reviewNodeId: string,
  portName: string,
  versionIndex: number,
  // RFC-079: in multi-document mode each list item gets its own version
  // sequence under an `item_{i}` segment, so item bodies never collide.
  // Undefined (single-document) keeps the legacy path byte-for-byte.
  itemIndex?: number,
): string {
  return reviewBodyPath({
    taskId,
    reviewNodeId,
    sourcePortName: portName,
    versionIndex,
    itemIndex,
  })
}

/** The document body file under `appHome`: HEAD's path convention and local write. */
export function createReviewDocumentFiles(appHome: string): ReviewDocumentFiles {
  return Object.freeze<ReviewDocumentFiles>({
    write(input) {
      const bodyPath = docVersionRelativePath(
        input.taskId,
        input.reviewNodeId,
        input.sourcePortName,
        input.versionIndex,
        input.itemIndex,
      )
      writeLegacyReviewBody(appHome, bodyPath, input.body)
      return bodyPath
    },
  })
}

/** What the runtime mechanics adapter hands the dependency factory: the handles, ports and readers of one call. */
export type ReviewDispatchDependencyInput = Readonly<{
  db: PersistenceDb
  appHome: string
  taskExecutionParticipants: TaskExecutionParticipantBindings
  taskRolePolicy: CollaborationTaskRolePolicy
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  content?: ContentStore
  upstreamAgents: ReviewUpstreamAgentPort
  reviewArtifacts?: ReviewArtifactSelection
  /** Selected by the collaboration factory, outside the public dispatch business input (RFC-526: required). */
  portArtifactReader: PortArtifactReader
}>

/** The review dispatch's dependencies on the root handle, built per call. */
export function createReviewDispatchDependencies(
  input: ReviewDispatchDependencyInput,
): ReviewDispatchDependencies {
  const db = input.db
  return Object.freeze<ReviewDispatchDependencies>({
    lock: createTaskReviewMutationLock(input.taskExecutionParticipants.reviewMutationQueue),
    reads: createReviewDispatchReads(db, input.taskExecutionParticipants),
    store: createReviewDispatchStore(db, input.taskExecutionParticipants),
    transactions: createReviewDispatchTransactions(db, input.taskExecutionParticipants),
    park: createHumanGateParkPort(input),
    readArtifacts(request) {
      return selectPortArtifactReader(input.portArtifactReader).read(request)
    },
    files: createReviewDocumentFiles(input.appHome),
    upstreamAgents: input.upstreamAgents,
    reviewArtifactsSelected: input.reviewArtifacts !== undefined,
    commandContext: () =>
      createCollaborationCommandContext({
        taskExecutionParticipants: input.taskExecutionParticipants,
        db: input.db,
        taskRolePolicy: input.taskRolePolicy,
        taskLock: input.taskLock,
        historyRestrictions: input.historyRestrictions,
        content: input.content,
        appHome: input.appHome,
        reviewArtifacts: input.reviewArtifacts,
      }),
  })
}
