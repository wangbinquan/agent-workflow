// RFC-694 (RFC-294 S15 batch 9) — the task resume's and the repository preparation retry's persistence, workspace and
// process adapters (`application/ports/taskResume.ts`; the use cases are `application/taskResume.ts` and
// `application/repositoryPreparationRetry.ts`), moved from `infrastructure/childTaskLifecycleParticipant.ts` and the
// deleted `infrastructure/repositoryPreparationRetryCommand.ts` (HEAD c5d064a):
//   · the runner: `serializable` forwards, inline, to HEAD's `withSerializableTaskExecution` and opens the admission
//     session (the history executable fragment, the intent read, the ownerless fence, the aggregate lock, the operation
//     generation, the two compare-and-set writes, the continuation submit and the lifecycle event: one HEAD call each);
//     `snapshotRead` forwards to `databaseSessionFor(db).snapshotRead` and opens the rollback snapshot session;
//   · the reads on the root handle (the resume's task, call row, preparation row, rollback target snapshot and held
//     leases; the retry's task and latest attempt);
//   · the resume's workspace and process effects, built with the resume's own logger
//     (`task-execution.postgresql-child-lifecycle`, HEAD's participant logger; RFC-681's continuation effects write under
//     the task routes' logger and are not reused);
//   · the resume's dependency factory (lazy: every runtime-side dependency is read when the use case uses it, so the
//     admission never touches the runtime session leases or the coordinator factory) and the retry's store; the
//     publication hands committed events to the after-commit pump on the root handle.
// It decides nothing: no business error is built or thrown here (the write protocols refuse themselves, as in HEAD).
import { REPO_PREP_NODE_ID } from '@agent-workflow/shared'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { killStaleRunProcessTree } from '@/platform/execution/local/process'
import { createLogger } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  RepositoryPreparationRetryReads,
  RepositoryPreparationRetryStore,
  TaskContinuationAdmissionSession,
  TaskContinuationLifecycleTransitionEvent,
  TaskContinuationTransactions,
  TaskResumeDependencies,
  TaskResumeEffects,
  TaskResumeReads,
  TaskResumeSnapshotSession,
} from '../application/ports/taskResume'
import { loadRollbackTargetFrom, rollbackNodeRunWorktrees } from './nodeRollback'
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import { createNodeRunQueries } from './nodeRunQueries'
import { assertTaskOwnerlessTx } from './ownedTaskExecution'
import { createRunSelectionReader } from './runSelection/table/reader'
import { submitTaskContinuation } from './taskContinuationAdmission'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { resolveTaskExecutionGenerationInTx } from './taskExecutionGeneration'
import { createTaskHistoryExecutableSession } from './taskHistoryExecutableSession'
import {
  appendTaskLifecycleTransitionCommittedEvent,
  type TaskLifecycleTransitionCommittedEventInput,
} from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import {
  taskReadColumns,
  taskRequestedSourceColumns,
  taskWorkspaceUnboundSql,
} from './taskRepositorySql'
import { DrizzleTaskRollbackQueries } from './taskRollbackQueries'

const log = createLogger('task-execution.postgresql-child-lifecycle')

// The port's shapes and the statements' shapes are the same, both ways.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const lifecycleEventShape: Mutual<
  TaskContinuationLifecycleTransitionEvent,
  Omit<
    TaskLifecycleTransitionCommittedEventInput,
    'nodeChanges' | 'workspacePruneClaim' | 'sourceTerminationEffectRef' | 'continuationHandoff'
  >
> = true
void lifecycleEventShape

/**
 * The continuation admission's statements on one serializable transaction (the resume's admission and drive intent
 * read, the retry's admission). Reads hand back the pending query (it runs when awaited).
 */
export function createTaskContinuationSession(
  tx: PersistenceTx,
  historyRestrictions: HistoryRestrictionPort,
): TaskContinuationAdmissionSession {
  return Object.freeze<TaskContinuationAdmissionSession>({
    ...createTaskHistoryExecutableSession(tx, historyRestrictions),
    findIntent(intentId) {
      const { taskExecutionIntents } = tablesOf(tx)
      return tx
        .select()
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.id, intentId))
        .limit(1)
    },
    assertOwnerless(taskId) {
      return assertTaskOwnerlessTx(tx, taskId)
    },
    lockTaskAggregate(taskId) {
      return taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)
    },
    openOperationGeneration(taskId, request) {
      return resolveTaskExecutionGenerationInTx(tx, taskId, request)
    },
    admitResume(input) {
      const { tasks } = tablesOf(tx)
      return tx
        .update(tasks)
        .set({
          status: 'pending',
          finishedAt: null,
          errorSummary: null,
          errorMessage: null,
          failedNodeId: null,
          lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 1`,
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, input.expectedStatus),
            eq(tasks.lifecycleEventRevision, input.expectedLifecycleRevision),
            isNull(tasks.workspacePruningAt),
            isNull(tasks.workspacePrunedAt),
            isNull(tasks.sourceTerminationFence),
          ),
        )
        .returning({ lifecycleEventRevision: tasks.lifecycleEventRevision })
    },
    admitRepositoryPreparationRetry(input) {
      const { tasks } = tablesOf(tx)
      return tx
        .update(tasks)
        .set({
          status: 'pending',
          finishedAt: null,
          errorSummary: null,
          errorMessage: null,
          failedNodeId: null,
          lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 1`,
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, input.expectedStatus),
            eq(tasks.lifecycleEventRevision, input.expectedLifecycleRevision),
            taskWorkspaceUnboundSql(tasks.workspaceRootRef),
            isNull(tasks.workspacePruningAt),
            isNull(tasks.workspacePrunedAt),
            isNull(tasks.sourceTerminationFence),
          ),
        )
        .returning({ revision: tasks.lifecycleEventRevision })
    },
    submitContinuation(input) {
      return submitTaskContinuation(tx, input)
    },
    appendLifecycleTransition(input) {
      return appendTaskLifecycleTransitionCommittedEvent(tx, input)
    },
  })
}

/** The resume's rollback snapshot read on one snapshot transaction. */
export function createTaskResumeSnapshotSession(tx: PersistenceTx): TaskResumeSnapshotSession {
  return Object.freeze<TaskResumeSnapshotSession>({
    listRunsWithCheckpoints(taskId) {
      return createNodeRunQueries(tx).listWithCheckpoints({ taskId })
    },
    runSelection: () => createRunSelectionReader(tx),
  })
}

/** The continuation runner: each member forwards inline to HEAD's primitive and opens its session. */
export function createTaskContinuationTransactions(
  dependencies: Readonly<{ db: PersistenceDb; historyRestrictions: HistoryRestrictionPort }>,
): TaskContinuationTransactions {
  return Object.freeze<TaskContinuationTransactions>({
    serializable: <T>(
      body: (session: TaskContinuationAdmissionSession) => Promise<T>,
    ): Promise<T> =>
      withSerializableTaskExecution(dependencies.db, async (tx) =>
        body(createTaskContinuationSession(tx, dependencies.historyRestrictions)),
      ),
    snapshotRead: <T>(body: (session: TaskResumeSnapshotSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(dependencies.db).snapshotRead(async (tx) =>
        body(createTaskResumeSnapshotSession(tx)),
      ),
  })
}

/** The resume's reads on the root handle. */
export function createTaskResumeReads(db: PersistenceDb): TaskResumeReads {
  return Object.freeze<TaskResumeReads>({
    findTask(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({
          id: tasks.id,
          status: tasks.status,
          lifecycleEventRevision: tasks.lifecycleEventRevision,
          parentTaskId: tasks.parentTaskId,
          parentNodeRunId: taskReadColumns(db).parentNodeRunId,
          workflowSnapshot: taskReadColumns(db).workflowSnapshot,
          refClosureJson: taskReadColumns(db).refClosureJson,
          triggerContextJson: taskReadColumns(db).triggerContextJson,
          worktreePath: taskReadColumns(db).worktreePath,
          workspacePruningAt: tasks.workspacePruningAt,
          workspacePrunedAt: tasks.workspacePrunedAt,
          sourceTerminationFence: tasks.sourceTerminationFence,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    callRowStatus(nodeRunId) {
      const { nodeRuns } = tablesOf(db)
      return db
        .select({ status: nodeRuns.status })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, nodeRunId))
        .limit(1)
    },
    findRepositoryPreparationRun(taskId) {
      const { nodeRuns } = tablesOf(db)
      return db
        .select({ id: nodeRuns.id })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, REPO_PREP_NODE_ID)))
        .limit(1)
    },
    rollbackTargetSnapshot(taskId) {
      return new DrizzleTaskRollbackQueries(db).load(taskId)
    },
    listHeldLeaseRuns(taskId) {
      const { runtimeSessionLeases } = tablesOf(db)
      return db
        .select({ nodeRunId: runtimeSessionLeases.leaseNodeRunId })
        .from(runtimeSessionLeases)
        .where(
          and(
            eq(runtimeSessionLeases.taskId, taskId),
            isNotNull(runtimeSessionLeases.leaseNodeRunId),
          ),
        )
    },
  })
}

/**
 * The resume's workspace and process effects (HEAD's rollback target loader: no database handle on the target).
 * RFC-725: the snapshot check and the rollback run on the deployment's workspace git operations.
 */
export function createTaskResumeEffects(
  db: PersistenceDb,
  git: WorkspaceGitOperations,
): TaskResumeEffects {
  return Object.freeze<TaskResumeEffects>({
    loadRollbackTarget: (taskId) =>
      loadRollbackTargetFrom(new DrizzleTaskRollbackQueries(db), taskId),
    checkRollbackBaseline: (target, run) =>
      rollbackNodeRunWorktrees(target, run.rollback, { checkOnly: true }, log, git),
    killRunProcessTree: (run) => killStaleRunProcessTree(run),
    rollbackRunWorktrees: (target, run) =>
      rollbackNodeRunWorktrees(target, run.rollback, {}, log, git),
  })
}

/** What the resume's dependency factory takes (HEAD's resume dependencies: the participant's own, less the stop surface). */
export interface TaskResumeStoreInput {
  readonly db: PersistenceDb
  readonly historyRestrictions: HistoryRestrictionPort
  readonly workspacePresence: TaskResumeDependencies['workspacePresence']
  readonly persistence: TaskResumeDependencies['persistence']
  readonly runtimeSessionLeases: TaskResumeDependencies['runtimeSessionLeases']
  readonly log: TaskResumeDependencies['log']
  readonly activity: TaskResumeDependencies['activity']
  readonly coordinatorFactory: TaskResumeDependencies['coordinatorFactory']
  /** RFC-725: the deployment's workspace git operations (the resume's node rollback). */
  readonly workspaceGitOperations: WorkspaceGitOperations
}

/**
 * RFC-694 —— the resume's dependencies on one root handle. Lazy: the reads, the runner, the effects and the publication
 * are bound to the handle (and the runner to the history restriction port) here; every other dependency is read from the
 * input only when the use case uses it (a getter), as HEAD read `dependencies.x` at the call — the admission never reads
 * the runtime session leases or the coordinator factory.
 */
export function createTaskResumeDependencies(input: TaskResumeStoreInput): TaskResumeDependencies {
  return Object.freeze<TaskResumeDependencies>({
    reads: createTaskResumeReads(input.db),
    transactions: createTaskContinuationTransactions(input),
    effects: createTaskResumeEffects(input.db, input.workspaceGitOperations),
    get activity() {
      return input.activity
    },
    get workspacePresence() {
      return input.workspacePresence
    },
    get persistence() {
      return input.persistence
    },
    get runtimeSessionLeases() {
      return input.runtimeSessionLeases
    },
    get log() {
      return input.log
    },
    get coordinatorFactory() {
      return input.coordinatorFactory
    },
    publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),
  })
}

/** The retry's reads on the root handle. */
export function createRepositoryPreparationRetryReads(
  db: PersistenceDb,
): RepositoryPreparationRetryReads {
  return Object.freeze<RepositoryPreparationRetryReads>({
    findTask(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({
          id: tasks.id,
          name: tasks.name,
          workflowId: taskReadColumns(db).workflowId,
          subjectKind: taskReadColumns(db).subjectKind,
          sourceId: taskReadColumns(db).sourceId,
          sourceName: taskReadColumns(db).sourceName,
          status: tasks.status,
          inputs: taskReadColumns(db).inputs,
          maxDurationMs: taskReadColumns(db).maxDurationMs,
          maxTotalTokens: taskReadColumns(db).maxTotalTokens,
          finishedAt: tasks.finishedAt,
          errorSummary: tasks.errorSummary,
          errorMessage: tasks.errorMessage,
          failedNodeId: tasks.failedNodeId,
          gitUserName: taskReadColumns(db).gitUserName,
          gitUserEmail: taskReadColumns(db).gitUserEmail,
          workingBranch: taskReadColumns(db).workingBranch,
          autoCommitPush: taskReadColumns(db).autoCommitPush,
          ...taskRequestedSourceColumns(db),
          worktreePath: taskReadColumns(db).worktreePath,
          lifecycleEventRevision: tasks.lifecycleEventRevision,
          workspacePruningAt: tasks.workspacePruningAt,
          workspacePrunedAt: tasks.workspacePrunedAt,
          sourceTerminationFence: tasks.sourceTerminationFence,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    latestAttempt(taskId) {
      return createNodeRunQueries(db).listFields(
        {
          taskId,
          nodeId: REPO_PREP_NODE_ID,
          order: 'retry-desc',
          limit: 1,
        },
        ['id', 'status', 'retryIndex'],
      )
    },
  })
}

/** The retry's store on one root handle: its reads, the continuation runner and the publication. */
export function createRepositoryPreparationRetryStore(
  input: Readonly<{ db: PersistenceDb; historyRestrictions: HistoryRestrictionPort }>,
): RepositoryPreparationRetryStore {
  return Object.freeze<RepositoryPreparationRetryStore>({
    reads: createRepositoryPreparationRetryReads(input.db),
    transactions: createTaskContinuationTransactions(input),
    publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),
  })
}
