import { nodeRunReadColumns } from './nodeRunQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-350 —— 不活跃超时收割的持久化实现。
//
// **一份实现，两个 provider 共用**（RFC-359 W4-B1 起两个 provider 具名工厂只是
// `composition/taskIdleTimeout.ts` 里的绑定别名）。可以这么做是因为本
// adapter 只有纯读 + 两条单语句写、**没有事务**：SQLite 的 `dbTxSync` 与 PostgreSQL 的
// 异步事务那道真正的分歧在这里不存在，而 `DbClient` 与 `PostgresqlDatabaseClient` 都是
// drizzle 的 `PersistenceDb`，同一套 query builder 在 `await` 下行为一致。
// 抄成两份只会制造漂移——RFC-350 的 provider 一致性（AC-15）由此在**结构上**成立，
// 而不是靠一条跑不进常规 CI 的对拍测试（PostgreSQL 侧要真实 server）。
//
// 活动时刻（`TaskActivityRecord.activityAt`）的合成规则见
// `domain/idleTimeoutPolicy.ts` 头注释。这里只补两条**成本**上的取舍：
//
//   · 已终态成员只用 `max(started_at, finished_at)`：终态行不会再产出事件，
//     `finished_at` 就是它停下的那一刻。于是逐 run 的事件查询只发生在**非终态**成员上，
//     一棵有几百个已完成子任务的大树不会把一拍撑爆。
//   · 每个 run 的最新事件用 `ORDER BY id DESC LIMIT 1` 而不是 `max(ts)`：前者走
//     `idx_events_node(node_run_id, id)` 一行就停，后者要扫完该 run 的全部事件行
//     （单个 run 有几万行事件是常态）。id 单调递增，两者取到的是同一行。

import { first } from '@/platform/persistence/queryHelpers'

import { insertOne } from '@/platform/persistence/singleInsert'
import { taskFactsChangedAfterCommit } from './taskFactChanges'
import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { ulid } from 'ulid'

import {
  CANCELABLE_TASK_STATUSES,
  TERMINAL_NODE_RUN_STATUSES,
  TERMINAL_TASK_STATUSES,
  type TaskStatus,
} from '@agent-workflow/shared'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { bumpRecoveryCounter } from '@/platform/health/recoveryCounters'
import { createLogger } from '@/platform/logging/logger'
import { chunkedAll } from '@/platform/persistence/sqlChunk'

import type {
  IdleTimeoutAuditRecord,
  IdleTimeoutRunSnapshot,
  IdleTimeoutTreeSnapshot,
  TaskIdleTimeoutPersistence,
} from '../application/ports/taskIdleTimeoutPersistence'
import type { TaskActivityRecord } from '../domain/idleTimeoutPolicy'

const log = createLogger('task-idle-timeout-persistence')

/**
 * 两个 provider 客户端的公共基类型。`DbClient`（bun:sqlite，同步）与
 * `PostgresqlDatabaseClient`（remote，异步）都可赋值给它，于是同一段查询代码
 * `await` 之后在两边行为一致。
 */
export type TaskIdleTimeoutDb = PersistenceDb

/**
 * 取消写进 `error_summary` 的两个默认值；覆盖原因时按它们认领「这行是我们取消的」。
 *
 * RFC-359 AC-1（第 11 刀）补上第二个：`cancel` 两份实现合一之后，**级联取消的子任务**
 * 的摘要从「canceled by user」变成了更诚实的「canceled by parent task」
 *（退役那份无论谁取消都写前者，把级联这件事只放在 `error_message` 里）。
 *
 * 少了第二个的后果是用户可见的：**整棵树因长时间无活动被收割时，子任务拿不到那条原因**
 *（认领门匹配不上，「因长时间无活动被自动终结」只落在根任务上）——
 * `rfc350-idle-timeout-integration` 的整树用例实撞。
 *
 * 风险面没变：这两条都是「我们自己刚取消的」形状，认领窗口仍然只在收割器自己那一拍里。
 */
export const CANCEL_DEFAULT_SUMMARY = 'canceled by user'
export const CANCEL_CASCADE_SUMMARY = 'canceled by parent task'
const CLAIMABLE_CANCEL_SUMMARIES = [CANCEL_DEFAULT_SUMMARY, CANCEL_CASCADE_SUMMARY]

const TERMINAL_TASK_SET: ReadonlySet<string> = new Set(TERMINAL_TASK_STATUSES)
const TERMINAL_RUN_SET: ReadonlySet<string> = new Set(TERMINAL_NODE_RUN_STATUSES)
/** 与归档器 `collectTree` 同款的深度上限。 */
const MAX_TREE_DEPTH = 64

export function createTaskIdleTimeoutPersistence(
  db: TaskIdleTimeoutDb,
): TaskIdleTimeoutPersistence {
  return Object.freeze({
    async listIdleCandidateRoots(limit: number): Promise<readonly string[]> {
      if (limit <= 0) return []
      const { tasks } = tablesOf(db)
      // 起手式只要活任务的三列，走 status 索引；软删除行整体不参与（AC-14）。
      const live = await db
        .select({
          id: tasks.id,
          parentTaskId: tasks.parentTaskId,
          rootTaskId: tasks.rootTaskId,
          startedAt: tasks.startedAt,
        })
        .from(tasks)
        .where(and(isNull(tasks.deletedAt), inArray(tasks.status, [...CANCELABLE_TASK_STATUSES])))
      // 最老的活任务优先——一拍收不完时先收积压最久的那些。
      const ordered = [...live].sort((a, b) => a.startedAt - b.startedAt)
      const roots: string[] = []
      const seen = new Set<string>()
      for (const row of ordered) {
        if (roots.length >= limit) break
        const root =
          row.rootTaskId ?? (row.parentTaskId === null ? row.id : await resolveRoot(db, row.id))
        if (seen.has(root)) continue
        seen.add(root)
        roots.push(root)
      }
      return Object.freeze(roots)
    },

    async loadTreeActivity(rootTaskId: string): Promise<IdleTimeoutTreeSnapshot | null> {
      const taskIds = await collectTree(db, rootTaskId)
      const taskRows = await chunkedAll(taskIds, (chunk) => {
        const { tasks } = tablesOf(db)
        return db
          .select({
            id: tasks.id,
            status: tasks.status,
            startedAt: tasks.startedAt,
            finishedAt: tasks.finishedAt,
            deletedAt: tasks.deletedAt,
          })
          .from(tasks)
          .where(inArray(tasks.id, chunk))
      })
      if (taskRows.length === 0) return null
      // 树里混进软删除行 ⇒ 整棵树本拍不动（AC-14 的树级表达）。
      if (taskRows.some((row) => row.deletedAt !== null)) return null

      const liveTaskIds = taskRows
        .filter((row) => !TERMINAL_TASK_SET.has(row.status))
        .map((row) => row.id)
      const runRows =
        liveTaskIds.length === 0
          ? []
          : await chunkedAll(liveTaskIds, (chunk) => {
              const { nodeRuns } = tablesOf(db)
              const nodeRunColumns = nodeRunReadColumns(db)
              return db
                .select({
                  id: nodeRuns.id,
                  taskId: nodeRuns.taskId,
                  status: nodeRuns.status,
                  startedAt: nodeRuns.startedAt,
                  pid: nodeRunColumns.pid,
                  spawnBinaryPath: nodeRunColumns.spawnBinaryPath,
                  spawnLaunchNonce: nodeRunColumns.spawnLaunchNonce,
                })
                .from(nodeRuns)
                .where(inArray(nodeRuns.taskId, chunk))
            })
      const gateRows =
        liveTaskIds.length === 0
          ? []
          : await chunkedAll(liveTaskIds, (chunk) => {
              const { collaborationGateOperations } = tablesOf(db)
              return db
                .select({
                  taskId: collaborationGateOperations.taskId,
                  committedAt: collaborationGateOperations.committedAt,
                })
                .from(collaborationGateOperations)
                .where(
                  and(
                    inArray(collaborationGateOperations.taskId, chunk),
                    eq(collaborationGateOperations.operationKind, 'decide'),
                    isNotNull(collaborationGateOperations.committedAt),
                  ),
                )
            })

      const runActivity = new Map<string, number>()
      const liveRuns: IdleTimeoutRunSnapshot[] = []
      for (const run of runRows) {
        bump(runActivity, run.taskId, run.startedAt ?? 0)
        const latest = await latestEventTsForRun(db, run.id)
        if (latest !== null) bump(runActivity, run.taskId, latest)
        if (TERMINAL_RUN_SET.has(run.status)) continue
        liveRuns.push(
          Object.freeze({
            nodeRunId: run.id,
            taskId: run.taskId,
            pid: run.pid,
            startedAt: run.startedAt,
            spawnBinaryPath: run.spawnBinaryPath,
            spawnLaunchNonce: run.spawnLaunchNonce,
          }),
        )
      }
      const gateActivity = new Map<string, number>()
      for (const gate of gateRows) bump(gateActivity, gate.taskId, gate.committedAt ?? 0)

      const members: TaskActivityRecord[] = taskRows.map((row) =>
        Object.freeze({
          taskId: row.id,
          status: row.status as TaskStatus,
          activityAt: Math.max(
            row.startedAt,
            row.finishedAt ?? 0,
            runActivity.get(row.id) ?? 0,
            gateActivity.get(row.id) ?? 0,
          ),
        }),
      )
      return Object.freeze({
        rootTaskId,
        members: Object.freeze(members),
        liveRuns: Object.freeze(liveRuns),
      })
    },

    async writeIdleTimeoutReason(input: {
      readonly taskId: string
      readonly summary: string
      readonly message: string
    }): Promise<boolean> {
      const { tasks } = tablesOf(db)
      await db
        .update(tasks)
        .set({ errorSummary: input.summary, errorMessage: input.message })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, 'canceled'),
            inArray(tasks.errorSummary, CLAIMABLE_CANCEL_SUMMARIES),
          ),
        )
      // 用一次回读判「认领成功没有」，而不是读 driver 的 changes 计数：两个 provider
      // 的 mutation 结果形状不同（bun:sqlite 给 {changes}，remote 给 rows/count），
      // 回读是同一段代码在两边都成立的唯一判据，代价是每个被收割任务一次窄查询。
      const row = await first(
        db
          .select({ status: tasks.status, errorSummary: tasks.errorSummary })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1),
      )
      return row?.status === 'canceled' && row.errorSummary === input.summary
    },

    async recordReapAudit(input: IdleTimeoutAuditRecord): Promise<void> {
      bumpRecoveryCounter('idle-timeout-reap')
      try {
        const { recoveryEvents } = tablesOf(db)
        await insertOne(db, recoveryEvents, {
          id: ulid(),
          taskId: input.taskId,
          nodeRunId: null,
          actor: 'system',
          kind: 'idle-timeout-reap',
          reason: input.reason,
          beforeJson: JSON.stringify({
            silentMs: input.silentMs,
            thresholdMs: input.thresholdMs,
          }),
          afterJson: JSON.stringify({
            status: 'canceled',
            killOutcomes: input.killOutcomes,
          }),
          createdAt: input.now,
        })
        taskFactsChangedAfterCommit(db, [input.taskId], 'transition')
      } catch (error) {
        log.warn('idle-timeout recovery audit dropped', { error: String(error) })
      }
    },
  })
}

function bump(into: Map<string, number>, key: string, value: number): void {
  const current = into.get(key)
  if (current === undefined || value > current) into.set(key, value)
}

async function latestEventTsForRun(
  db: TaskIdleTimeoutDb,
  nodeRunId: string,
): Promise<number | null> {
  const { nodeRunEvents } = tablesOf(db)
  const row = await first(
    db
      .select({ ts: nodeRunEvents.ts })
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
      .orderBy(desc(nodeRunEvents.id))
      .limit(1),
  )
  return row?.ts ?? null
}

/** legacy 行（`root_task_id` 为 NULL，migration 0183 之前铸的）沿父链上溯。 */
async function resolveRoot(db: TaskIdleTimeoutDb, taskId: string): Promise<string> {
  let current = taskId
  for (let depth = 0; depth < MAX_TREE_DEPTH; depth += 1) {
    const { tasks } = tablesOf(db)
    const row = await first(
      db
        .select({ parentTaskId: tasks.parentTaskId })
        .from(tasks)
        .where(eq(tasks.id, current))
        .limit(1),
    )
    if (row === undefined || row.parentTaskId === null) return current
    current = row.parentTaskId
  }
  return current
}

/** 与归档器 `collectTree` 同形，保证「树」在两个功能里是同一个东西。 */
async function collectTree(db: TaskIdleTimeoutDb, rootTaskId: string): Promise<string[]> {
  const out = [rootTaskId]
  const seen = new Set(out)
  let frontier = [rootTaskId]
  for (let depth = 0; frontier.length > 0 && depth < MAX_TREE_DEPTH; depth += 1) {
    const children = await chunkedAll(frontier, (chunk) => {
      const { tasks } = tablesOf(db)
      return db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.parentTaskId, chunk))
    })
    const next: string[] = []
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      next.push(child.id)
    }
    frontier = next
    out.push(...next)
  }
  return out
}
