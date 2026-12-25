import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W1-T2c —— node_run 状态 CAS 的**一份**事务内实现，两个引擎共用：同一张转移表、同一个 MR/PR 围栏判定、同一个
// 终态覆写闸。没有自己事务的写者走 `NodeRunLifecyclePersistence`（`nodeRunLifecyclePersistence.ts`，它的 `set` 委托到这里）；
// 已经在别的事务里的写者（人工门、恢复、仓库准备的回填）直接调用这两个函数，owner 围栏与任务根锁由它们先拿。
//
// RFC-734：`infrastructure/taskLifecycle.ts` 里自己开事务的那一份（`transitionNodeRunStatus` / `setNodeRunStatus`）已删除，
// 生产里只剩仓库准备还在用它。那份文件头上仍然有效的两条搬到这里：
//
// · 广播顺序（RFC-098 B3，审计 S-28）：**先写库，再广播**。`node.status` 的 WS 通知必须跟在产生它的那次 CAS 之后——监听方
//   收到就同步重读该行（useTaskSync 的失效、s07-s28 的测试台），写之前先播，界面会显示一个库里还没有的状态，刷新后又弹回去。
//   本文件不广播：调用方提交后再发。
// · 没有哪条 lint 规则拦着直写 `node_runs.status`（RFC-317 T49 订正过一句说有的注释）。防线是
//   `packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts`：按类型认出每一处直写，与
//   `tests/helpers/directWrites.ts` 的清单逐文件核对；`rfc053-allow-direct-status-write` 这个标记只是说明，不放行。

import {
  isTerminalNodeRunStatus,
  type NodeRunStatus,
  type NodeRunTransitionEvent,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type { NodeRunLifecycleWrite as NodeRunStatusUpdateExtra } from '../application/ports/nodeRunWrites'
import { ConcurrentNodeRunTransition } from '../domain/concurrentNodeRunTransition'
import { assertNodeRunSourceTerminationAdmission } from '../domain/nodeRunSourceTermination'
import { nodeRunTransitionTarget } from '../domain/nodeRunTransitionRefusal'
import { compareAndWriteNodeRunInTx, nodeRunTableWrite } from './nodeRunWriteProtocol'

export interface SetNodeRunStatusTxInput {
  readonly tx: PersistenceTx
  readonly nodeRunId: string
  readonly to: NodeRunStatus
  readonly allowedFrom: readonly NodeRunStatus[]
  readonly extra?: NodeRunStatusUpdateExtra
  /** 允许改写终态行（RFC-317 T49 账本逐文件计数 `allowTerminal: true` 站点）。 */
  readonly allowTerminal?: boolean
  /** 只进错误信息的诊断标签。 */
  readonly reason?: string
}

export interface TransitionNodeRunStatusTxInput {
  readonly tx: PersistenceTx
  readonly nodeRunId: string
  readonly event: NodeRunTransitionEvent
  readonly extra?: NodeRunStatusUpdateExtra
}

async function currentRow(
  tx: PersistenceTx,
  nodeRunId: string,
): Promise<
  Readonly<{
    status: NodeRunStatus
    taskId: string
    sourceTerminationFence: 'closed' | 'merged' | null
  }>
> {
  const { nodeRuns, tasks } = tablesOf(tx)
  const row = (
    await tx
      .select({
        status: nodeRuns.status,
        taskId: nodeRuns.taskId,
        sourceTerminationFence: tasks.sourceTerminationFence,
      })
      .from(nodeRuns)
      .innerJoin(tasks, eq(tasks.id, nodeRuns.taskId))
      .where(eq(nodeRuns.id, nodeRunId))
      .limit(1)
  )[0]
  if (row === undefined) {
    throw new NotFoundError('node-run-not-found', `node_run ${nodeRunId} not found`)
  }
  return { ...row, status: row.status as NodeRunStatus }
}

/**
 * 显式 `to` + `allowedFrom` 的事务内 CAS（业务判定不落在事件 ADT 上的站点用它）。
 * 终态行默认拒绝改写；`allowTerminal: true` 的站点由 rfc317-allow-terminal-ledger 逐文件记账。
 */
export async function setNodeRunStatusTx(
  args: SetNodeRunStatusTxInput,
): Promise<{ from: NodeRunStatus; to: NodeRunStatus }> {
  const row = await currentRow(args.tx, args.nodeRunId)
  const from = row.status
  assertNodeRunSourceTerminationAdmission(row.taskId, row.sourceTerminationFence, args.to)
  if (isTerminalNodeRunStatus(from) && args.allowTerminal !== true) {
    throw new ConflictError(
      'illegal-node-run-transition',
      `node_run ${args.nodeRunId} is terminal ('${from}'); refuse to overwrite${args.reason ? ` (${args.reason})` : ''}`,
    )
  }
  if (!args.allowedFrom.includes(from)) {
    throw new ConflictError(
      'illegal-node-run-transition',
      `node_run ${args.nodeRunId} status='${from}' not in allowedFrom=[${args.allowedFrom.join(',')}]${args.reason ? ` (${args.reason})` : ''}`,
    )
  }
  await writeStatus(
    args.tx,
    args.nodeRunId,
    from,
    args.to,
    args.extra,
    args.reason ?? `setNodeRunStatusTx to=${args.to}`,
  )
  return { from, to: args.to }
}

/** 按具名事件走共享转移表（`nextNodeRunStatus`，RFC-721：非法事件经 `nodeRunTransitionTarget` 转成校验错误）的事务内 CAS。 */
export async function transitionNodeRunStatusTx(
  args: TransitionNodeRunStatusTxInput,
): Promise<{ from: NodeRunStatus; to: NodeRunStatus }> {
  const row = await currentRow(args.tx, args.nodeRunId)
  const from = row.status
  const to = nodeRunTransitionTarget(from, args.event)
  assertNodeRunSourceTerminationAdmission(row.taskId, row.sourceTerminationFence, to)
  await writeStatus(args.tx, args.nodeRunId, from, to, args.extra, args.event.kind)
  return { from, to }
}

/** Caller holds owner fence then Task root; root CAS and companions commit together. */
async function writeStatus(
  tx: PersistenceTx,
  id: string,
  from: NodeRunStatus,
  to: NodeRunStatus,
  extra: NodeRunStatusUpdateExtra | undefined,
  reason: string,
): Promise<void> {
  const { nodeRuns } = tablesOf(tx)
  try {
    await compareAndWriteNodeRunInTx(
      tx,
      id,
      eq(nodeRuns.status, from),
      { ...extra?.identity, status: to },
      nodeRunTableWrite(extra ?? {}),
    )
  } catch (error) {
    if (error instanceof ConflictError && error.code === 'concurrent-node-run-transition')
      throw new ConcurrentNodeRunTransition(id, from, reason)
    throw error
  }
}
