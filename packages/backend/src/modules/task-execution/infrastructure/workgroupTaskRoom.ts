// RFC-679 (RFC-294 S15 batch 3) — the workgroup task room's persistence: the transaction runner (one serializable
// transaction, replayed whole on PostgreSQL, handing the use case the room session and Task Execution's participant) and
// the room session over the room's four tables. Each session member is one statement of HEAD 0f5f7719's room
// (`workgroupTaskRoom.ts` / `workgroupTaskRoomCommands.ts` / `workgroupTaskRoomQueries.ts`), verbatim; the use cases that
// decide which of them run live in `application/workgroup/`.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { DwStateSchema, type DwState } from '@agent-workflow/shared'
import { and, asc, eq, inArray } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  WorkgroupTaskRoomAgentVisibilityInTx,
  WorkgroupTaskRoomCommandDependencies,
  WorkgroupTaskRoomSession,
  WorkgroupTaskRoomState,
  WorkgroupTaskRoomTaskParticipantInTx,
  WorkgroupTaskRoomTransactionRunner,
} from '../application/ports/workgroupTaskRoom'
import { withTaskExecutionSerializable, type TaskExecutionTransaction } from './ownedTaskExecution'

export interface WorkgroupTaskRoomTaskParticipantFactory {
  inTransaction(transaction: TaskExecutionTransaction): WorkgroupTaskRoomTaskParticipantInTx
}

/** What bootstrap composes the room from (the commands take their part of it, the runner the rest). */
export interface WorkgroupTaskRoomDependencies extends WorkgroupTaskRoomCommandDependencies {
  readonly db: PersistenceDb
  readonly taskParticipantFactory: WorkgroupTaskRoomTaskParticipantFactory
  /** RFC-678: Resource Catalog's agent visibility check, bound to the room's transaction by its session. */
  readonly agentVisibility: WorkgroupTaskRoomAgentVisibilityInTx
}

function parseState(
  row: PersistenceTables['workgroupTaskState']['$inferSelect'] | undefined,
): WorkgroupTaskRoomState {
  let dw: DwState | null = null
  if (row?.dwStateJson != null) {
    try {
      const parsed = DwStateSchema.safeParse(JSON.parse(row.dwStateJson))
      if (parsed.success) dw = parsed.data
    } catch {
      // Corrupt optional checkpoint is projected as absent, matching SQLite.
    }
  }
  return {
    gateStatus: row?.gateStatus ?? 'idle',
    gateSummary: row?.gateSummary ?? null,
    gateRejectedComment: row?.gateRejectedComment ?? null,
    pauseReason: row?.pauseReason ?? null,
    dw,
  }
}

/** The room's statements on one transaction. Reads hand back the pending query (it runs when awaited). */
export function createWorkgroupTaskRoomSession(
  transaction: TaskExecutionTransaction,
  agentVisibility: WorkgroupTaskRoomAgentVisibilityInTx,
): WorkgroupTaskRoomSession {
  return Object.freeze<WorkgroupTaskRoomSession>({
    async loadState(taskId) {
      const { workgroupTaskState } = tablesOf(transaction)
      return parseState(
        (
          await transaction
            .select()
            .from(workgroupTaskState)
            .where(eq(workgroupTaskState.taskId, taskId))
            .limit(1)
        )[0],
      )
    },
    findAssignment(taskId, assignmentId) {
      const { workgroupAssignments } = tablesOf(transaction)
      return transaction
        .select()
        .from(workgroupAssignments)
        .where(
          and(eq(workgroupAssignments.id, assignmentId), eq(workgroupAssignments.taskId, taskId)),
        )
        .limit(1)
    },
    listAssignments(taskId) {
      const { workgroupAssignments } = tablesOf(transaction)
      return transaction
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.taskId, taskId))
    },
    listAssignmentsOrdered(taskId) {
      const { workgroupAssignments } = tablesOf(transaction)
      return transaction
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.taskId, taskId))
        .orderBy(asc(workgroupAssignments.id))
    },
    listMessages(taskId) {
      const { workgroupMessages } = tablesOf(transaction)
      return transaction
        .select()
        .from(workgroupMessages)
        .where(eq(workgroupMessages.taskId, taskId))
        .orderBy(asc(workgroupMessages.id))
    },
    listMessageIds(taskId) {
      const { workgroupMessages } = tablesOf(transaction)
      return transaction
        .select({ id: workgroupMessages.id })
        .from(workgroupMessages)
        .where(eq(workgroupMessages.taskId, taskId))
        .orderBy(asc(workgroupMessages.id))
    },
    listGateStatuses(taskIds) {
      const { workgroupTaskState } = tablesOf(transaction)
      return transaction
        .select({
          taskId: workgroupTaskState.taskId,
          gateStatus: workgroupTaskState.gateStatus,
        })
        .from(workgroupTaskState)
        .where(inArray(workgroupTaskState.taskId, [...taskIds]))
    },
    listDispatchedCards(taskIds) {
      const { workgroupAssignments } = tablesOf(transaction)
      return transaction
        .select({
          taskId: workgroupAssignments.taskId,
          assigneeMemberId: workgroupAssignments.assigneeMemberId,
        })
        .from(workgroupAssignments)
        .where(
          and(
            inArray(workgroupAssignments.taskId, [...taskIds]),
            eq(workgroupAssignments.status, 'dispatched'),
          ),
        )
    },
    async insertAssignment(row) {
      const { workgroupAssignments } = tablesOf(transaction)
      return insertOne(transaction, workgroupAssignments, row)
    },
    async insertMessage(row) {
      const { workgroupMessages } = tablesOf(transaction)
      return insertOne(transaction, workgroupMessages, row)
    },
    async insertJoinCursor(input) {
      const { workgroupMemberCursors } = tablesOf(transaction)
      return transaction
        .insert(workgroupMemberCursors)
        .values({
          taskId: input.taskId,
          memberId: input.memberId,
          lastConsumedMessageId: input.messageId,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
    },
    async transitionAssignment(input) {
      const { workgroupAssignments } = tablesOf(transaction)
      const changed = await transaction
        .update(workgroupAssignments)
        .set({ ...input.patch, status: input.to, updatedAt: input.now })
        .where(
          and(
            eq(workgroupAssignments.id, input.id),
            eq(workgroupAssignments.taskId, input.taskId),
            eq(workgroupAssignments.status, input.from),
          ),
        )
        .returning({ id: workgroupAssignments.id })
      return changed.length === 1
    },
    async cancelOpenAssignment(input) {
      const { workgroupAssignments } = tablesOf(transaction)
      const canceled = await transaction
        .update(workgroupAssignments)
        .set({ status: 'canceled', updatedAt: input.now })
        .where(
          and(
            eq(workgroupAssignments.id, input.id),
            eq(workgroupAssignments.taskId, input.taskId),
            inArray(workgroupAssignments.status, ['open', 'dispatched']),
          ),
        )
        .returning({ id: workgroupAssignments.id })
      return canceled.length === 1
    },
    async requeueAwaitingHuman(input) {
      const { workgroupAssignments } = tablesOf(transaction)
      const changed = await transaction
        .update(workgroupAssignments)
        .set({
          status: input.status,
          nodeRunId: null,
          ...(input.clearAssignee ? { assigneeMemberId: null } : {}),
          updatedAt: input.now,
        })
        .where(
          and(
            eq(workgroupAssignments.taskId, input.taskId),
            eq(workgroupAssignments.status, 'awaiting_human'),
            inArray(workgroupAssignments.id, [...input.assignmentIds]),
          ),
        )
        .returning({ id: workgroupAssignments.id })
      return changed.map((row) => row.id)
    },
    async decideGate(input) {
      const { workgroupTaskState } = tablesOf(transaction)
      const changed = await transaction
        .update(workgroupTaskState)
        .set({
          gateStatus: input.gateStatus,
          gateRejectedComment: input.gateRejectedComment,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(workgroupTaskState.taskId, input.taskId),
            eq(workgroupTaskState.gateStatus, 'awaiting_confirmation'),
          ),
        )
        .returning({ taskId: workgroupTaskState.taskId })
      return changed.length === 1
    },
    async writeDynamicWorkflowState(input) {
      const { workgroupTaskState } = tablesOf(transaction)
      return transaction
        .update(workgroupTaskState)
        .set({ dwStateJson: input.dwStateJson, updatedAt: input.now })
        .where(eq(workgroupTaskState.taskId, input.taskId))
    },
    async resolveAddedAgents(authority, ids) {
      return agentVisibility(transaction).resolveAddedAgents(authority, ids)
    },
  })
}

export function createWorkgroupTaskRoomTransactionRunner(
  dependencies: Pick<
    WorkgroupTaskRoomDependencies,
    'db' | 'taskParticipantFactory' | 'agentVisibility'
  >,
): WorkgroupTaskRoomTransactionRunner {
  return async <T>(
    body: (
      room: WorkgroupTaskRoomSession,
      participant: WorkgroupTaskRoomTaskParticipantInTx,
    ) => Promise<T>,
  ): Promise<T> =>
    withTaskExecutionSerializable(dependencies.db, async (transaction) =>
      body(
        createWorkgroupTaskRoomSession(transaction, dependencies.agentVisibility),
        dependencies.taskParticipantFactory.inTransaction(transaction),
      ),
    )
}
