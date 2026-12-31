// RFC-675 (RFC-294 S15 batch 2) — `TaskRepairStore` over Task Execution's own tables. The statements are the former
// `infrastructure/taskRouteRepairOperations.ts` ones, verbatim (`loadAlert`, `loadTask`, `loadNodeRun(s)`, the U1 read,
// S1's wrapper-run read, `writeAudit`, `openAlerts` and the alert resolution with its fact signal); the decisions moved
// to `application/taskRepair.ts`. The handle is provider-neutral: both deployments bind this one store.
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'

import type { TaskRepairStore } from '../application/ports/taskRepairStore'
import { recordValue } from '../domain/repairOptions'
import { createNodeRunQueries } from './nodeRunQueries'
import { taskFactsChangedAfterCommit } from './taskFactChanges'
import { taskReadColumns } from './taskRepositorySql'
import { taskWorkgroupConfigSelection } from './taskWorkgroupConfig'

export function createTaskRepairStore(db: PersistenceDb): TaskRepairStore {
  return Object.freeze({
    async findAlert(alertId) {
      const { lifecycleAlerts } = tablesOf(db)
      return await first(
        db.select().from(lifecycleAlerts).where(eq(lifecycleAlerts.id, alertId)).limit(1),
      )
    },

    async findTask(taskId) {
      const { tasks } = tablesOf(db)
      return await first(
        db
          .select({
            id: tasks.id,
            status: tasks.status,
            workflowSnapshot: taskReadColumns(db).workflowSnapshot,
            worktreePath: taskReadColumns(db).worktreePath,
            workflowId: taskReadColumns(db).workflowId,
            subjectKind: taskReadColumns(db).subjectKind,
            sourceId: taskReadColumns(db).sourceId,
            sourceName: taskReadColumns(db).sourceName,
            codeRoundId: taskReadColumns(db).codeRoundId,
            sourceAgentName: taskReadColumns(db).sourceAgentName,
            workgroupId: taskReadColumns(db).workgroupId,
            workgroupConfig: taskWorkgroupConfigSelection(db),
          })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .limit(1),
      )
    },

    async findNodeRun(taskId, nodeRunId) {
      const { nodeRuns } = tablesOf(db)
      const row = await first(
        db
          .select({
            id: nodeRuns.id,
            seq: nodeRuns.seq,
            taskId: nodeRuns.taskId,
            nodeId: nodeRuns.nodeId,
            status: nodeRuns.status,
            containerRunId: nodeRuns.containerRunId,
            iteration: nodeRuns.iteration,
            reviewIteration: nodeRuns.reviewIteration,
            shardKey: nodeRuns.shardKey,
          })
          .from(nodeRuns)
          .where(and(eq(nodeRuns.id, nodeRunId), eq(nodeRuns.taskId, taskId)))
          .limit(1),
      )
      return row ?? null
    },

    async listNodeRuns(taskId) {
      const { nodeRuns } = tablesOf(db)
      return await db
        .select({
          id: nodeRuns.id,
          seq: nodeRuns.seq,
          taskId: nodeRuns.taskId,
          nodeId: nodeRuns.nodeId,
          status: nodeRuns.status,
          containerRunId: nodeRuns.containerRunId,
          iteration: nodeRuns.iteration,
          reviewIteration: nodeRuns.reviewIteration,
          shardKey: nodeRuns.shardKey,
        })
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId))
    },

    async listNodeRunStates(taskId, ids) {
      const { nodeRuns } = tablesOf(db)
      return await db
        .select({
          id: nodeRuns.id,
          nodeId: nodeRuns.nodeId,
          seq: nodeRuns.seq,
          status: nodeRuns.status,
        })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), inArray(nodeRuns.id, [...ids])))
    },

    async latestRunWorkspace(taskId, nodeId) {
      const [run] = await createNodeRunQueries(db).listFields(
        {
          taskId,
          nodeId,
          order: 'seq-desc',
          limit: 1,
        },
        ['id', 'seq', 'isoWorktreePath'],
      )
      return run
    },

    async writeAudit(input) {
      // Automatic S4 history predates the route's task-id snapshots. Preserve its
      // persisted JSON format while both callers use this same audit writer.
      const automaticKick = input.actorUserId === null && input.optionId === 'S4.kick-task'
      const staleAutomaticTask =
        automaticKick &&
        input.outcome === 'preflight-stale' &&
        (input.outcomeMessage === 'diagnose.repair.S4.unavailable.taskNotPending' ||
          input.outcomeMessage === 'task is no longer pending')
      const snapshot = (value: Readonly<Record<string, unknown>>) =>
        automaticKick && input.outcome === 'success'
          ? { task: { status: recordValue(value['task'], 'status') } }
          : value
      const { lifecycleRepairAudit } = tablesOf(db)
      await insertOne(db, lifecycleRepairAudit, {
        id: input.id,
        taskId: input.alert.taskId,
        alertId: input.alert.id,
        alertRule: input.alert.rule,
        alertDetailJson: JSON.stringify(input.alert.detail),
        optionId: input.optionId,
        actorUserId: input.actorUserId,
        beforeSnapshotJson: JSON.stringify(
          staleAutomaticTask ? { task: { status: 'pending' } } : snapshot(input.before),
        ),
        afterSnapshotJson: JSON.stringify(staleAutomaticTask ? {} : snapshot(input.after)),
        outcome: input.outcome,
        outcomeMessage: staleAutomaticTask
          ? 'task is no longer pending'
          : (input.outcomeMessage ?? null),
        appliedAt: input.appliedAt,
      })
    },

    async openAlerts(taskId) {
      const { lifecycleAlerts } = tablesOf(db)
      return await db
        .select({ id: lifecycleAlerts.id, rule: lifecycleAlerts.rule })
        .from(lifecycleAlerts)
        .where(and(eq(lifecycleAlerts.taskId, taskId), isNull(lifecycleAlerts.resolvedAt)))
        .orderBy(asc(lifecycleAlerts.detectedAt))
    },

    async resolveAlert({ taskId, alertId, resolvedAt }) {
      const { lifecycleAlerts } = tablesOf(db)
      await db
        .update(lifecycleAlerts)
        .set({ resolvedAt })
        .where(and(eq(lifecycleAlerts.id, alertId), isNull(lifecycleAlerts.resolvedAt)))
      // RFC-633 §2.3: the repaired alert is resolved; its task's facts changed.
      taskFactsChangedAfterCommit(db, [taskId])
    },
  } satisfies TaskRepairStore)
}
