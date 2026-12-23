import { tablesOf } from '@/platform/persistence/sessionTables'

// RFC-053 PR-B P-1 — backend-side CAS wrapper for node_runs.status writes.
//
// Every site that needs to change `node_runs.status` should go through one of:
//
//   - transitionNodeRunStatus({ db, nodeRunId, event, extra? })
//     High-level API: looks up current status, computes next via
//     `nextNodeRunStatus(cur, event)`, then CAS-updates. Throws
//     ValidationError('illegal-node-run-transition') if the transition isn't
//     allowed (RFC-721: the shared refusal translated in task-execution's
//     domain), or ConcurrentNodeRunTransition if another writer raced us.
//
//   - setNodeRunStatus({ db, nodeRunId, to, allowedFrom, extra? })
//     Lower-level API for sites whose semantics don't fit the event ADT
//     (wrapper finalize collapses 4 different reasons into a single
//     "wrapper terminated"; runner exit chooses among done|failed at
//     runtime depending on envelope parsing). Caller supplies the
//     explicit `allowedFrom` allowlist. Still CAS-strict.
//
// RFC-317 T49（findings LC-07）—— 这里原本有一句：「某条 ESLint 规则强制
// `db.update(nodeRuns).set({ status: ... })` 只能出现在本文件内」，并点了那条规则的名字。
// **那条规则在全仓不存在**：`eslint.config.js` 只有 js/tseslint recommended、react 规则
// 与三个 `no-restricted-imports` 块，没有自定义插件、没有 rules 目录、没有本地规则包；
// 全仓搜那个名字，唯一命中就是那句注释自己。
//
// 这是最坏的一类过期断言：**审内核是否密封的人第一眼读到的就是它**，会据此认定存在
// 一条 lint 级、不可绕过的守卫，从而不再去查真正的防线。真正的防线是
// `packages/backend/tests/lifecycle-grep-guard.test.ts` 的源码扫描——它挡得住直写，
// 但**可被文件内的注释标记 opt out**（findings LC-02），强度与 lint 规则不是一回事。
//
// 直写 `db.update(nodeRuns).set({ status: ... })` 的约束由那个守卫承担；本文件是唯一
// 被授权这么做的地方。⚠️ 别再把那个规则名写回任何注释里：
// `tests/architecture/rfc317-allow-terminal-ledger.test.ts` 断言它在全仓零命中，
// 写回去会红——那是刻意的，避免同一句谎话被复述。
//
// Broadcast ordering rule (RFC-098 B3, audit S-28): write the DB FIRST, then
// broadcast. A `node.status` WS ping must always FOLLOW the CAS that produced
// the status it reports — listeners re-read the row synchronously on receipt
// (useTaskSync invalidation, the s07-s28 test harness), so an eager broadcast
// ahead of the write surfaces a status the DB doesn't hold yet and the chip
// snaps back on refresh. Callers of these helpers place their
// broadcastNodeStatus AFTER the helper returns; never the other way around.

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type { NodeRunStatus, NodeRunTransitionEvent } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { NodeRunLifecycleWrite as NodeRunStatusUpdateExtra } from '../application/ports/nodeRunWrites'
import type { TaskExecutionContextRef } from '../application/ports/taskExecutionTopology'
import { currentTaskExecutionContext } from '../application/taskExecutionContext'
import { lockNodeRunTaskRootInTx } from './nodeRunWriteProtocol'
import {
  setNodeRunStatusTx as setNodeRunStatusInTransaction,
  transitionNodeRunStatusTx as transitionNodeRunStatusInTransaction,
} from './nodeRunLifecycleTransition'
import { fenceTaskWrite, withTaskExecutionWrite } from './ownedTaskExecution'
export type { NodeRunLifecycleWrite as NodeRunStatusUpdateExtra } from '../application/ports/nodeRunWrites'

// RFC-359 W8 —— 转移判据 / 错误类型 / 字段白名单下沉到叶子
// `platform/persistence/nodeRunLifecycleCore.ts`，同步版与中立异步孪生都向下取用同一份。
// 这里继续 re-export，既有调用方的 import 路径一格不动（RFC-454 删了 `services/lifecycle` 这层转出）。
export {
  ConcurrentNodeRunTransition,
  assertNodeRunSourceTerminationAdmission,
} from '@/platform/persistence/nodeRunLifecycleCore'

/**
 * High-level transition by named event. The event determines both the
 * legal `from` set and the resulting `to` (via `nextNodeRunStatus`).
 *
 * Throws:
 *   - NotFoundError('node-run-not-found') — row doesn't exist
 *   - ValidationError('illegal-node-run-transition') — current status doesn't
 *     allow this event (e.g., trying to approve a row that is `done`; RFC-721:
 *     the shared state machine's refusal, translated by `nodeRunTransitionTarget`)
 *   - ConcurrentNodeRunTransition — CAS lost the race; another writer
 *     moved the row out of `expectedFrom` between our read and update
 */
export async function transitionNodeRunStatus(args: {
  // RFC-359 W8：体内已全部走中立原语（中立预读 + `withTaskExecutionWrite` + `fenceTaskWrite`
  // + 中立异步 CAS），不再有 bun:sqlite 独有的同步面——两个引擎都跑得动，签名随之放宽
  // （与 W4-D28b 放宽 `transitionMergeState` 同形）。
  db: PersistenceDb
  nodeRunId: string
  event: NodeRunTransitionEvent
  extra?: NodeRunStatusUpdateExtra
  executionContext?: TaskExecutionContextRef
}): Promise<{ from: NodeRunStatus; to: NodeRunStatus }> {
  const { nodeRuns } = tablesOf(args.db)
  const [row] = await args.db
    .select({ taskId: nodeRuns.taskId })
    .from(nodeRuns)
    .where(eq(nodeRuns.id, args.nodeRunId))
    .limit(1)
  if (!row) throw new NotFoundError('node-run-not-found', `node_run ${args.nodeRunId} not found`)
  const context = args.executionContext ?? currentTaskExecutionContext(row.taskId)
  return withTaskExecutionWrite(args.db, async (tx) => {
    await fenceTaskWrite(tx, { taskId: row.taskId, context })
    await lockNodeRunTaskRootInTx(tx, args.nodeRunId)
    return transitionNodeRunStatusInTransaction({ ...args, tx })
  })
}

/** Async companion; caller owns the transaction, owner fence and Task root lock. */
export const transitionNodeRunStatusTx = transitionNodeRunStatusInTransaction

/**
 * Lower-level CAS update for sites whose business decision about `to`
 * doesn't fit the event ADT. Caller passes:
 *   - `to`: the resulting status
 *   - `allowedFrom`: explicit allowlist of legal current statuses
 *
 * The helper:
 *   - Refuses if current is in TERMINAL_NODE_RUN_STATUSES (callers that
 *     genuinely need to rewrite terminal rows pass `allowTerminal: true`,
 *     intended for fixup scripts only)
 *   - Refuses if current is not in `allowedFrom` (throws IllegalTransition)
 *   - Otherwise CAS-updates; throws ConcurrentNodeRunTransition if the
 *     race lost
 *
 * Prefer `transitionNodeRunStatus()` when the transition has a clear name.
 */
export async function setNodeRunStatus(args: {
  // RFC-359 W8：同 `transitionNodeRunStatus`——体内两条分支都已中立，签名放宽到两个引擎共用。
  db: PersistenceDb
  nodeRunId: string
  to: NodeRunStatus
  allowedFrom: readonly NodeRunStatus[]
  extra?: NodeRunStatusUpdateExtra
  /**
   * 允许把**终态**行改写掉。默认 false。
   *
   * ⚠️ RFC-317 T49（findings LC-03）—— 这里原本写着「Set true ONLY for fixup scripts
   * — never in normal flows」。实测**不成立**：全仓 21 个生产站点传它，其中包含正常
   * 用户流程（review supersede 把 `done` 的 node_run 改写成 `canceled`、评审兄弟级联
   * 把 `done` 改回 `pending`）。共享表在这件事上是斩钉截铁的——`nextNodeRunStatus`
   * 对任何终态 `cur` 直接抛。
   *
   * 现状逐文件记在 `tests/architecture/rfc317-allow-terminal-ledger.test.ts`（只减不增，
   * 每条写清它改写的是哪种终态→X）。**新增站点前先去读那份账本**：文档说「五个持有者」
   * 而实际二十一个的时候，审第 22 个站点的人是没有基线的。
   */
  allowTerminal?: boolean
  /** Diagnostic label for errors — appears in the IllegalTransition message. */
  reason?: string
  executionContext?: TaskExecutionContextRef
}): Promise<{ from: NodeRunStatus; to: NodeRunStatus }> {
  const { nodeRuns } = tablesOf(args.db)
  const [row] = await args.db
    .select({ taskId: nodeRuns.taskId })
    .from(nodeRuns)
    .where(eq(nodeRuns.id, args.nodeRunId))
    .limit(1)
  if (!row) throw new NotFoundError('node-run-not-found', `node_run ${args.nodeRunId} not found`)
  const context = args.executionContext ?? currentTaskExecutionContext(row.taskId)
  return withTaskExecutionWrite(args.db, async (tx) => {
    await fenceTaskWrite(tx, { taskId: row.taskId, context })
    await lockNodeRunTaskRootInTx(tx, args.nodeRunId)
    return setNodeRunStatusInTransaction({ ...args, tx })
  })
}

/** Async companion; caller owns the transaction, owner fence and Task root lock. */
export const setNodeRunStatusTx = setNodeRunStatusInTransaction

// RFC-733: the second writer of `tasks.status` that lived here is deleted. Whoever has no transaction of their own writes
// through `TaskRuntimeLifecyclePersistence.trySet` (`taskRuntimeLifecyclePersistence.ts`); the named atoms that write
// inside their own transaction are listed one by one in the s14 source guard. They share this lost-race error.
export class ConcurrentTaskTransition extends ConflictError {
  constructor(taskId: string, expectedFrom: readonly string[], reason: string) {
    super(
      'concurrent-task-transition',
      `task ${taskId} status changed concurrently (expected one of [${expectedFrom.join(',')}]) — ${reason}`,
    )
  }
}
