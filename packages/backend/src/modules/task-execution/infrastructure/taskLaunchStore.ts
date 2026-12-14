// RFC-695 (RFC-294 S15 batch 10) — the persistence adapters of the child task launch and the fusion engine task
// operations (`application/ports/taskLaunchSession.ts`; the use cases are `application/launch/childTaskLaunch.ts` and
// `application/launch/fusionEngineTasks.ts`), moved from `infrastructure/childExecutionLaunchOperations.ts` and
// `infrastructure/fusionEngineTaskOperations.ts` (HEAD 1ac7db6):
//   · the runner: forwards, inline, to HEAD's primitive (`withSerializableTaskExecution`) and opens the session on its
//     transaction; each session member is one call of HEAD's transaction callbacks, verbatim, on that transaction
//     (statements, the workspace hand-off protocol, the task creation participant, collaboration's member rows,
//     identity-access's active-user read and Resource Catalog's workflow read bound to the transaction);
//   · the fusion's reads on the root handle, and the publication handing committed events to the after-commit pump on
//     the root handle;
//   · the dependency factories the participants factory and the provider runtime call.
// It decides nothing: no business error is built or thrown here (the workspace hand-off protocol refuses a moved plan
// itself, as in HEAD).
import { eq, sql } from 'drizzle-orm'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { TaskDriveCoordinatorFactory } from '../application/drive/taskDriveCoordinatorFactory'
import type { TaskDriveCoordinator } from '../application/drive/taskDriveTypes'
import type { TaskCancellationCommand } from '../application/ports/taskCancellationCommand'
import type { TaskMemberAdmissionPorts } from '../application/ports/taskMemberAdmission'
import type {
  ChildExecutionLaunchDependencies,
  ChildWorkgroupLaunchResources,
  FusionEngineTaskDependencies,
  FusionLaunchReads,
  TaskLaunchCreatedEvent,
  TaskLaunchIntentRow,
  TaskLaunchSession,
  TaskLaunchTransactions,
  TaskLaunchTransferredWorkspace,
  TaskLaunchWorkgroupGate,
} from '../application/ports/taskLaunchSession'
import type { FusionWorkspaceEffects } from '@/modules/source-control/public/participants'
import type { WorkflowExecutionQueriesFactory } from './executionResourceReads'
import { createTaskCreationParticipantInTx } from './taskCreationParticipant'
import { lockTaskAggregateRoots } from './taskDefinitionWriteParticipant'
import {
  appendTaskCreatedCommittedEvent,
  type TaskCreatedCommittedEventInput,
} from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import { taskReadColumns } from './taskRepositorySql'
import {
  admitTransferredWorkspace,
  type TransferredWorkspaceArtifact,
} from './transferredWorkspaceAdmission'

// The port's rows and event are the protocols' shapes. The intent row names only columns of its table, each assignable
// to its insert type, and gives every column the insert requires; the created event equals the event helper's input
// (both ways, without the identity HEAD never passed); the hand-off is one of the protocol's artifacts.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type RequiredKeys<T> = {
  [K in keyof T]-?: Record<string, never> extends Pick<T, K> ? never : K
}[keyof T]
type IntentInsert = PersistenceTables['taskExecutionIntents']['$inferInsert']
type GateInsert = PersistenceTables['workgroupTaskState']['$inferInsert']
const intentRowIsTheInsert: [
  Exclude<keyof TaskLaunchIntentRow, keyof IntentInsert> extends never ? true : false,
  TaskLaunchIntentRow extends IntentInsert ? true : false,
  Exclude<RequiredKeys<IntentInsert>, keyof TaskLaunchIntentRow> extends never ? true : false,
  Exclude<keyof TaskLaunchWorkgroupGate, keyof GateInsert> extends never ? true : false,
  TaskLaunchWorkgroupGate extends Partial<GateInsert> ? true : false,
  Mutual<TaskLaunchCreatedEvent, Omit<TaskCreatedCommittedEventInput, 'identity'>>,
  TaskLaunchTransferredWorkspace extends TransferredWorkspaceArtifact ? true : false,
] = [true, true, true, true, true, true, true]
void intentRowIsTheInsert

/** What the session binds to the transaction besides its own statements (the owners' factories, as bootstrap hands them). */
interface TaskLaunchSessionBindings {
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly memberAdmission: TaskMemberAdmissionPorts
}

/** The launches' calls on their serializable transaction. Reads hand back the pending query (it runs when awaited). */
export function createTaskLaunchSession(
  tx: PersistenceTx,
  bindings: TaskLaunchSessionBindings,
): TaskLaunchSession {
  return Object.freeze<TaskLaunchSession>({
    ancestorLink(taskId) {
      const { tasks } = tablesOf(tx)
      return tx
        .select({ id: tasks.id, parentTaskId: tasks.parentTaskId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    lockTaskAggregateRoots(taskIds) {
      return lockTaskAggregateRoots(tx, taskIds)
    },
    parent(taskId) {
      const { tasks } = tablesOf(tx)
      return tx
        .select({
          id: tasks.id,
          status: tasks.status,
          ownerUserId: tasks.ownerUserId,
          launchOrigin: taskReadColumns(tx).launchOrigin,
          catalogVisibility: tasks.catalogVisibility,
          executionPurpose: tasks.executionPurpose,
          rootTaskId: tasks.rootTaskId,
          executionLineageId: taskReadColumns(tx).executionLineageId,
          lineageSlotPathJson: taskReadColumns(tx).lineageSlotPathJson,
          invocationDepth: tasks.invocationDepth,
          triggerContextJson: taskReadColumns(tx).triggerContextJson,
          sourceTerminationBinding: taskReadColumns(tx).sourceTerminationBinding,
          sourceTerminationLaunchRev: taskReadColumns(tx).sourceTerminationLaunchRev,
          sourceTerminationFence: tasks.sourceTerminationFence,
          sourceTerminationEffectRev: tasks.sourceTerminationEffectRev,
          gitUserName: taskReadColumns(tx).gitUserName,
          gitUserEmail: taskReadColumns(tx).gitUserEmail,
          repoGroupId: taskReadColumns(tx).repoGroupId,
          repoGroupName: taskReadColumns(tx).repoGroupName,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    parentRun(nodeRunId) {
      const { nodeRuns } = tablesOf(tx)
      return tx
        .select({
          taskId: nodeRuns.taskId,
          status: nodeRuns.status,
          childTaskId: nodeRuns.childTaskId,
          continuationSlotKey: nodeRuns.continuationSlotKey,
          lineageSlotPathJson: nodeRuns.lineageSlotPathJson,
          operationGeneration: nodeRuns.operationGeneration,
        })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, nodeRunId))
        .limit(1)
    },
    workflowAnchors(workflowIds) {
      // RFC-568: Resource Catalog's workflow read, on the mint transaction.
      return bindings.createWorkflowExecutionQueries(tx).summaries(workflowIds)
    },
    activeUserIds(userIds) {
      // RFC-658: identity-access's account status read, in the mint transaction.
      return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds)
    },
    admitTransferredWorkspace(artifact) {
      return admitTransferredWorkspace(tx, artifact)
    },
    createTask(input) {
      return createTaskCreationParticipantInTx(tx).create(input)
    },
    seedMembers(rows) {
      return bindings.memberAdmission.seedMembers(tx).seed(rows)
    },
    insertLaunchIntent(row) {
      const { taskExecutionIntents } = tablesOf(tx)
      return insertOne(tx, taskExecutionIntents, row)
    },
    resetWorkgroupGate(taskId, gate) {
      const { workgroupTaskState } = tablesOf(tx)
      return tx
        .update(workgroupTaskState)
        .set({
          gateStatus: gate.gateStatus,
          dwStateJson: gate.dwStateJson,
          updatedAt: gate.updatedAt,
        })
        .where(eq(workgroupTaskState.taskId, taskId))
    },
    advanceBranchStartedAt(taskId, occurredAt) {
      const { tasks } = tablesOf(tx)
      return tx
        .update(tasks)
        .set({
          // RFC-359 W11：「只前进不后退」的回填走能力矩阵——PG 渲染 `greatest(a, b)`，
          // SQLite 渲染两参数标量 `max(a, b)`。可空侧必须自己 COALESCE：SQLite 的多参数
          // max 对 NULL 传染（任一参数 NULL ⇒ 结果 NULL），PG 的 GREATEST 忽略 NULL，
          // 这一格分歧矩阵没有抹平（`rfc359-w11-dialect-ledger-conformance` 双引擎钉死）。
          branchStartedAt: engineOf(tx).greatest(
            sql`coalesce(${tasks.branchStartedAt}, 0)`,
            sql`${occurredAt}`,
          ),
        })
        .where(eq(tasks.id, taskId))
    },
    appendTaskCreated(input) {
      return appendTaskCreatedCommittedEvent(tx, input)
    },
  })
}

/** The launches' runner: forwards inline to HEAD's serializable primitive and opens the session on its transaction. */
export function createTaskLaunchTransactions(
  db: PersistenceDb,
  bindings: TaskLaunchSessionBindings,
): TaskLaunchTransactions {
  return Object.freeze<TaskLaunchTransactions>({
    serializable: <T>(body: (session: TaskLaunchSession) => Promise<T>): Promise<T> =>
      withSerializableTaskExecution(db, async (tx) => body(createTaskLaunchSession(tx, bindings))),
  })
}

/** The fusion's reads on the root handle. */
export function createFusionLaunchReads(
  db: PersistenceDb,
  bindings: TaskLaunchSessionBindings,
): FusionLaunchReads {
  return Object.freeze<FusionLaunchReads>({
    workflowDocuments(workflowIds) {
      // RFC-568: Resource Catalog's workflow read factory (the fusion workflow's stored document).
      return bindings.createWorkflowExecutionQueries(db).documents(workflowIds)
    },
    activeUserIds(userIds) {
      // RFC-658: identity-access's account status read (before the launch transaction, as before).
      return bindings.memberAdmission.activeUsers(db).activeUserIds(userIds)
    },
    task(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({
          status: tasks.status,
          errorSummary: tasks.errorSummary,
          worktreePath: taskReadColumns(db).worktreePath,
          baseCommit: taskReadColumns(db).baseCommit,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
  })
}

/** What the participants factory hands the child launch (the HEAD dependency record, without its unused persistence). */
export interface ChildExecutionLaunchBinding {
  /** RFC-359 AC-1: the neutral handle — both engines share this one child mint. */
  readonly db: PersistenceDb
  /** RFC-568: Resource Catalog's workflow read factory (the anchor is read on the mint transaction). */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  /** RFC-386: the session factory owns the provider lifecycle and live configuration. */
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly workgroup: ChildWorkgroupLaunchResources
  /** RFC-658: identity-access's active-user read and collaboration's member rows, bound to the mint transaction. */
  readonly memberAdmission: TaskMemberAdmissionPorts
  readonly id?: () => string
  readonly now?: () => number
}

/** RFC-695: the child launch's dependencies on one root handle — the runner, the publication and the given ports. */
export function createChildExecutionLaunchDependencies(
  input: ChildExecutionLaunchBinding,
): ChildExecutionLaunchDependencies {
  return Object.freeze<ChildExecutionLaunchDependencies>({
    transactions: createTaskLaunchTransactions(input.db, input),
    coordinatorFactory: input.coordinatorFactory,
    workgroup: input.workgroup,
    publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),
    ...(input.id === undefined ? {} : { id: input.id }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

/** What the provider runtime hands the fusion engine task operations (the HEAD dependency record). */
export interface FusionEngineTaskBinding {
  readonly db: PersistenceDb
  /** RFC-568: Resource Catalog's workflow read factory (the fusion workflow's stored document), handed over by bootstrap. */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly coordinator: TaskDriveCoordinator
  readonly cancellation: TaskCancellationCommand
  readonly workspaces: FusionWorkspaceEffects
  /** RFC-658: identity-access's active-user read and collaboration's member rows (bootstrap hands them over). */
  readonly memberAdmission: TaskMemberAdmissionPorts
}

/** RFC-695: the fusion engine task operations' dependencies on one root handle. */
export function createFusionEngineTaskDependencies(
  input: FusionEngineTaskBinding,
): FusionEngineTaskDependencies {
  return Object.freeze<FusionEngineTaskDependencies>({
    reads: createFusionLaunchReads(input.db, input),
    transactions: createTaskLaunchTransactions(input.db, input),
    coordinator: input.coordinator,
    cancellation: input.cancellation,
    workspaces: input.workspaces,
    publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),
  })
}
