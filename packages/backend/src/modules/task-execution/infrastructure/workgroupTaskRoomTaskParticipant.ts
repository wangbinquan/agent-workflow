import { createRunSelectionReader } from './runSelection/table/reader'
import { nodeRunReadColumns } from './nodeRunQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { taskReadColumns } from './taskRepositorySql'
// RFC-349 — TaskExecution-owned half of the workgroup task room's atoms (RFC-678: the room itself is task-execution's).

import {
  CANCELABLE_TASK_STATUSES,
  type FailureCode,
  type NodeRunStatus,
  type TaskStatus,
} from '@agent-workflow/shared'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { ulid } from 'ulid'
import { taskSubjectFromDefinition, type TaskDefinitionSubject } from '../domain/taskSubject'
import { projectWorkgroupRunSelections } from './runSelection/workgroupProjection'
import { createTaskDefinitionWriteParticipantInTx } from './taskDefinitionWriteParticipant'
import { taskWorkgroupConfigSelection } from './taskWorkgroupConfig'

import type { WorkgroupTaskRoomClarifyParticipantInTx } from '../public/commands'
import type {
  WorkgroupTaskRoomHolderClose,
  WorkgroupTaskRoomHostRunSnapshot,
  WorkgroupTaskRoomTaskParticipantInTx,
  WorkgroupTaskRoomTaskSnapshot,
} from '../application/ports/workgroupTaskRoom'
import type { TaskMembershipSeed } from '../application/ports/taskMemberAdmission'
import { createNodeRunLifecycleParticipantInTx } from './nodeRunLifecyclePersistence'
import { assertTaskOwnerlessTx, type TaskExecutionTransaction } from './ownedTaskExecution'
import {
  createTaskAuthorizationParticipantInTx,
  type TaskMembershipSubquery,
} from './taskAuthorization'
import { submitTaskContinuation } from './taskContinuationAdmission'
import { terminalizeTaskExecutionIntentsInTx } from './taskExecutionIntentTerminalPersistence'
import { appendTaskLifecycleTransitionCommittedEvent } from './taskLifecycleCommittedEvents'
import { taskFactsChangedAfterCommit } from './taskFactChanges'

const HOST_NODE_IDS = ['__wg_leader__', '__wg_member__'] as const

function taskSnapshot(
  row: Omit<WorkgroupTaskRoomTaskSnapshot, 'status' | 'subject'> &
    TaskDefinitionSubject & { readonly status: string },
): WorkgroupTaskRoomTaskSnapshot {
  return Object.freeze({
    ...row,
    subject: taskSubjectFromDefinition(row),
    status: row.status as TaskStatus,
  })
}

function hostRunSnapshot(
  row: Omit<WorkgroupTaskRoomHostRunSnapshot, 'status' | 'failureCode' | 'selection'> & {
    readonly status: string
    readonly failureCode: string | null
  },
): Omit<WorkgroupTaskRoomHostRunSnapshot, 'selection'> {
  return Object.freeze({
    ...row,
    status: row.status as NodeRunStatus,
    failureCode: row.failureCode as FailureCode | null,
  })
}

const taskProjection = (db: object) => {
  const { tasks } = tablesOf(db)
  return {
    id: tasks.id,
    name: tasks.name,
    ownerUserId: tasks.ownerUserId,
    status: tasks.status,
    workgroupId: taskReadColumns(db).workgroupId,
    workflowId: taskReadColumns(db).workflowId,
    subjectKind: taskReadColumns(db).subjectKind,
    sourceId: taskReadColumns(db).sourceId,
    sourceName: taskReadColumns(db).sourceName,
    codeRoundId: taskReadColumns(db).codeRoundId,
    sourceAgentId: taskReadColumns(db).sourceAgentId,
    sourceAgentName: taskReadColumns(db).sourceAgentName,
    workgroupConfig: taskWorkgroupConfigSelection(db),
    workflowSnapshot: taskReadColumns(db).workflowSnapshot,
    triggerContextJson: taskReadColumns(db).triggerContextJson,
  }
}

async function closeHolders(
  tx: TaskExecutionTransaction,
  taskId: string,
  close: WorkgroupTaskRoomHolderClose | undefined,
  occurredAt: number,
): Promise<readonly { readonly id: string; readonly nodeId: string }[]> {
  if (close === undefined) return []
  const { nodeRuns } = tablesOf(tx)

  return await tx
    .update(nodeRuns)
    .set({ status: 'done', finishedAt: occurredAt, errorMessage: null })
    .where(
      and(
        eq(nodeRuns.taskId, taskId),
        eq(nodeRuns.rerunCause, close.rerunCause),
        eq(nodeRuns.status, 'awaiting_review'),
      ),
    )
    .returning({ id: nodeRuns.id, seq: nodeRuns.seq, nodeId: nodeRuns.nodeId })
}

export function createWorkgroupTaskRoomTaskParticipantInTx(
  tx: TaskExecutionTransaction,
  clarify: WorkgroupTaskRoomClarifyParticipantInTx,
  /** RFC-658: collaboration's member rows, bound to the same transaction. */
  membership: TaskMembershipSeed,
  /** RFC-676: collaboration's member task ids subquery (the room's visibility checks compose it in this transaction). */
  memberTaskIds: TaskMembershipSubquery,
): WorkgroupTaskRoomTaskParticipantInTx {
  const authorization = createTaskAuthorizationParticipantInTx(tx, memberTaskIds)

  function authorizationSubject(
    authority: Parameters<WorkgroupTaskRoomTaskParticipantInTx['loadVisible']>[0],
  ) {
    return Object.freeze({
      userId: authority.userId,
      canReadAllTasks: authority.permissions.has('tasks:read:all'),
    })
  }

  /**
   * 空工作组的短路探针：没有任何工作组任务时，不去扫 `tasks`。
   *
   * RFC-359 AC-11 —— **这条谓词必须是常量，不能带绑定参数**。原本写的是
   * `workgroup_id >= ${''}`，drizzle 把那个空串编译成 `$1`；于是 PostgreSQL 的
   * 前 5 次执行用 custom plan（知道实参，走 `Index Only Scan`），第 6 次起换 generic
   * plan（不知道实参，`>= $1` 按默认选择率估成命中很多行，又有 `LIMIT 1`，于是判定
   * 「顺序扫一下马上就能凑够一行」）——可实际每一行的 `workgroup_id` 都是 NULL，
   * 谁都不匹配，那一趟就成了**把整张表读完**的 `Seq Scan`。
   *
   * 实测（真 PG，10 万行语料，全 NULL）：custom plan `Index Only Scan` 0.03ms，
   * generic plan `Seq Scan` + `Rows Removed by Filter: 100000` 4.49ms。CI 上
   * `/api/workgroup-tasks/pending-count` 因此从第 5 个请求起 2.5ms → 24.8ms 并**再不回落**
   * （run `34836852462`，20 个样本的后 16 个全在 23ms 以上）。
   *
   * `IS NOT NULL` 表达的是同一件事（text 列里任何非 NULL 值都 `>= ''`），但它是常量谓词，
   * 两种计划都走 `Index Only Scan`；SQLite 侧 `EXPLAIN QUERY PLAN` 与原写法逐字相同
   * （都是 `SEARCH tasks USING COVERING INDEX idx_tasks_workgroup`）。
   * 改回带参数的写法会让这个悬崖原样复发——判据见 `rfc359-ac11-generic-plan-probe`。
   */
  async function listActive(): Promise<readonly WorkgroupTaskRoomTaskSnapshot[]> {
    const { tasks, taskDefinitions } = tablesOf(tx)
    const rows = await tx
      .select(taskProjection(tx))
      .from(
        sql`(SELECT 1 AS workgroup_present FROM ${taskDefinitions} WHERE ${taskDefinitions.subjectKind} = 'workgroup' LIMIT 1) AS nonempty_workgroup_scan`,
      )
      .crossJoin(tasks)
      .where(
        and(
          isNotNull(taskReadColumns(tx).workgroupId),
          inArray(tasks.status, [...CANCELABLE_TASK_STATUSES]),
        ),
      )
    return Object.freeze(rows.map(taskSnapshot))
  }

  return Object.freeze({
    async load(taskId: string) {
      const { tasks } = tablesOf(tx)
      const row = (
        await tx.select(taskProjection(tx)).from(tasks).where(eq(tasks.id, taskId)).limit(1)
      )[0]
      return row === undefined ? null : taskSnapshot(row)
    },
    async loadVisible(
      authority: Parameters<WorkgroupTaskRoomTaskParticipantInTx['loadVisible']>[0],
      taskId: string,
    ) {
      const visible = await authorization.canViewTask({
        subject: authorizationSubject(authority),
        taskId,
      })
      if (!visible) return null
      const { tasks } = tablesOf(tx)
      const row = (
        await tx.select(taskProjection(tx)).from(tasks).where(eq(tasks.id, taskId)).limit(1)
      )[0]
      return row === undefined ? null : taskSnapshot(row)
    },
    listActive,
    async listVisibleActive(
      authority: Parameters<WorkgroupTaskRoomTaskParticipantInTx['listVisibleActive']>[0],
    ) {
      const active = await listActive()
      const visible = await authorization.visibleTaskIds({
        subject: authorizationSubject(authority),
        taskIds: active.map((task) => task.id),
      })
      return Object.freeze(active.filter((task) => visible.has(task.id)))
    },
    async loadClarifyProjection(taskId: string) {
      return await clarify.loadProjection(taskId)
    },
    async listHostRuns(taskId: string) {
      const { nodeRuns } = tablesOf(tx)
      const nodeRunColumns = nodeRunReadColumns(tx)
      const rows = await tx
        .select({
          id: nodeRuns.id,
          seq: nodeRuns.seq,
          nodeId: nodeRuns.nodeId,
          shardKey: nodeRuns.shardKey,
          status: nodeRuns.status,
          rerunCause: nodeRuns.rerunCause,
          startedAt: nodeRuns.startedAt,
          finishedAt: nodeRuns.finishedAt,
          failureCode: nodeRuns.failureCode,
          agentOverrideName: nodeRunColumns.agentOverrideName,
          agentOverrideId: nodeRunColumns.agentOverrideId,
          wgRound: nodeRuns.wgRound,
        })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), inArray(nodeRuns.nodeId, [...HOST_NODE_IDS])))
      return Object.freeze(
        await projectWorkgroupRunSelections(
          rows.map(hostRunSnapshot),
          createRunSelectionReader(tx),
          taskId,
        ),
      )
    },
    async replaceConfig(
      input: Parameters<WorkgroupTaskRoomTaskParticipantInTx['replaceConfig']>[0],
    ) {
      const changed = await createTaskDefinitionWriteParticipantInTx(
        tx,
      ).replaceWorkgroupRuntimeConfig({
        taskId: input.taskId,
        expectedRevision: input.expectedConfigJson,
        nextConfig: input.nextConfigJson,
      })
      if (!changed) return false
      if (input.newCollaborators.length > 0) {
        await membership.addCollaborators(
          input.newCollaborators.map((collaborator) => ({
            taskId: input.taskId,
            userId: collaborator.userId,
            role: 'collaborator' as const,
            addedBy: collaborator.addedBy,
            addedAt: collaborator.addedAt,
          })),
        )
      }
      // RFC-633 §2.3 / D8: the room's roster and the task's collaborators changed (no committed
      // event carries either); announced once the room's transaction commits.
      taskFactsChangedAfterCommit(tx, [input.taskId])
      return true
    },
    async dismissOpenClarifyParksForAutonomous(
      input: Parameters<
        WorkgroupTaskRoomTaskParticipantInTx['dismissOpenClarifyParksForAutonomous']
      >[0],
    ) {
      const dismissed = await clarify.dismissOpenSelfClarifies(input)
      const canceledParkRuns: Array<{ nodeRunId: string; nodeId: string }> = []
      const assignmentShardKeys = new Set<string>()
      for (const park of dismissed.parks) {
        const { nodeRuns } = tablesOf(tx)

        const parked = (
          await tx
            .select({ status: nodeRuns.status })
            .from(nodeRuns)
            .where(and(eq(nodeRuns.id, park.nodeRunId), eq(nodeRuns.taskId, input.taskId)))
            .limit(1)
        )[0]
        if (parked?.status === 'awaiting_human') {
          await createNodeRunLifecycleParticipantInTx(tx).set({
            nodeRunId: park.nodeRunId,
            to: 'canceled',
            allowedFrom: ['awaiting_human'],
            extra: {
              identity: {
                finishedAt: input.occurredAt,
                errorMessage: 'wg-clarify-disabled',
              },
            },
            reason: 'wg-clarify-disabled',
          })
          canceledParkRuns.push({ nodeRunId: park.nodeRunId, nodeId: park.nodeId })
        }
        if (park.assignmentShardKey !== null) assignmentShardKeys.add(park.assignmentShardKey)
      }
      return Object.freeze({
        dismissedSessions: dismissed.dismissedSessions,
        canceledParkRuns: Object.freeze(canceledParkRuns),
        assignmentShardKeys: Object.freeze([...assignmentShardKeys]),
      })
    },
    async continueTask(input: Parameters<WorkgroupTaskRoomTaskParticipantInTx['continueTask']>[0]) {
      await assertTaskOwnerlessTx(tx, input.taskId)
      const { tasks } = tablesOf(tx)
      const task = (
        await tx
          .select({ status: tasks.status, lifecycleEventRevision: tasks.lifecycleEventRevision })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      )[0]
      if (task === undefined || task.status !== input.expectedStatus) return null
      const closed = await closeHolders(tx, input.taskId, input.closeHolder, input.occurredAt)
      const nextRevision = task.lifecycleEventRevision + 1
      const changed = await createTaskDefinitionWriteParticipantInTx(tx).continueWorkgroupTask({
        taskId: input.taskId,
        expectedStatus: input.expectedStatus,
        expectedLifecycleRevision: task.lifecycleEventRevision,
        snapshot: input.workflowSnapshot,
      })
      if (!changed) return null
      const intentId = ulid()
      // RFC-359 W4-D19b —— 意图类别必须是 `gate-continuation`：两个部署形态的续跑驱动方
      // （单进程的 `human-gate-continuation` worker、多进程 daemon 的同名 worker）都只认这一类，
      // 写成 `resume` 的意图落库后没有任何人来跑，任务会停在 pending。类别与 legacy 的
      // `resumeTaskWithAtomicSideEffects`（`services/task.ts` 的 resumeKick，intentKind 同为
      // `gate-continuation`）一致，`advanceOperationGeneration` 也随之取 false——门决策不推进
      // 操作代际，人工门的节点投影据此判新鲜度。
      //
      // 载荷必须恰好是 `{v,event}` 两键：`gate-continuation` 这一类里还住着 RFC-333 人工门
      // （评审 / 反问 / 澄清）的富载荷——门引用、节点投影摘要、lineage、工作区回滚计划——驱动链会
      // 用 `decodeHumanGateContinuationPayload` 解它。房间的继续执行没有这些东西，靠
      // `isLegacyTaskGateContinuationPayload` 的两键判据被识别成「由准入方自己驱动」而跳过那几步
      // （多一个键就会被当成富载荷去解，当场 `invalid-human-gate-continuation-payload`）。
      await submitTaskContinuation(tx, {
        taskId: input.taskId,
        intentId,
        kind: 'gate-continuation',
        source: 'rest',
        actorUserId: input.actorUserId,
        payload: { v: 1, event: 'resume' },
        now: input.occurredAt,
        advanceOperationGeneration: false,
      })
      // RFC-605: the event is appended in the room's transaction and reaches consumers through durable delivery; the result
      // no longer carries its reference (the transaction owner never nudged it).
      await appendTaskLifecycleTransitionCommittedEvent(tx, {
        taskId: input.taskId,
        lifecycleRevision: nextRevision,
        previousStatus: input.expectedStatus,
        status: 'pending',
        errorSummary: null,
        nodeChanges: closed.map((holder) => ({
          nodeRunId: holder.id,
          nodeId: holder.nodeId,
          status: 'done',
          cause: input.closeHolder?.reason ?? 'workgroup-task-room-continued',
        })),
        occurredAt: input.occurredAt,
        identity: input.identity,
      })
      return Object.freeze({
        intentId,
        closedHolderIds: Object.freeze(closed.map((holder) => holder.id)),
      })
    },
    async failTask(input: Parameters<WorkgroupTaskRoomTaskParticipantInTx['failTask']>[0]) {
      await assertTaskOwnerlessTx(tx, input.taskId)
      const { tasks } = tablesOf(tx)
      const task = (
        await tx
          .select({ status: tasks.status, lifecycleEventRevision: tasks.lifecycleEventRevision })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      )[0]
      if (task === undefined || task.status !== input.expectedStatus) return null
      const closed = await closeHolders(tx, input.taskId, input.closeHolder, input.occurredAt)
      const nextRevision = task.lifecycleEventRevision + 1
      const changed = await tx
        .update(tasks)
        .set({
          status: 'failed',
          finishedAt: input.occurredAt,
          errorSummary: input.errorSummary,
          errorMessage: input.errorMessage,
          lifecycleEventRevision: nextRevision,
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, input.expectedStatus),
            eq(tasks.lifecycleEventRevision, task.lifecycleEventRevision),
          ),
        )
        .returning({ id: tasks.id })
      if (changed[0] === undefined) return null
      await terminalizeTaskExecutionIntentsInTx(tx, {
        taskId: input.taskId,
        state: 'failed',
        failureCode: input.errorSummary,
        now: input.occurredAt,
      })
      await appendTaskLifecycleTransitionCommittedEvent(tx, {
        taskId: input.taskId,
        lifecycleRevision: nextRevision,
        previousStatus: input.expectedStatus,
        status: 'failed',
        errorSummary: input.errorSummary,
        nodeChanges: closed.map((holder) => ({
          nodeRunId: holder.id,
          nodeId: holder.nodeId,
          status: 'done',
          cause: input.closeHolder?.reason ?? 'workgroup-task-room-failed',
        })),
        occurredAt: input.occurredAt,
        identity: input.identity,
      })
      return Object.freeze({
        closedHolderIds: Object.freeze(closed.map((holder) => holder.id)),
      })
    },
  })
}
