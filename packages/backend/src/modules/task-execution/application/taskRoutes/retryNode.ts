// RFC-681 (RFC-294 S15 batch 4a) — `POST /api/tasks/:id/node-runs/:nodeRunId/retry` and the continuation safety the
// retry and the workflow sync share, moved from `infrastructure/taskRouteOperations.ts` (HEAD 68a8a1b0). The bodies are
// HEAD's; each statement became a call of the commands' ports (`application/ports/taskRouteCommands.ts`): the three
// transactions are the runner's, each callback inline with its session (every 404 / 409 still thrown inside it, so the
// transaction rolls back), the reads outside them and the workspace effects are the store's.
//
// The continuation safety (the source-termination pass-through, the unsafe-continuation escalation, the baseline
// pre-check and the rollback) lives in this file, not next to the sync: the escalation's `trySet(failed,
// allowTerminal)` and the retry's child-cancel failure close are the two `allowTerminal` sites the RFC-317 ledger and
// the transition-table oracle count per file (`tests/architecture/rfc317-allow-terminal-ledger.test.ts`,
// `rfc317-transition-table-oracle.test.ts`).
import {
  isTaskWorkspaceUnbound,
  isTerminalNodeRunStatus,
  isWrapperKind,
  nodeKindParticipatesInRetryCascade,
  type NodeRunStatus,
  type Task,
  type TaskStatus,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { hasTaskRollbackCheckpoint } from '../../domain/taskCheckpointRollback'
import { snapshotMissingDetail } from '../../domain/nodeRunRollbackOutcome'
import { sourceTerminationRevivalError } from '../../domain/sourceTermination'
import { RETRYABLE_TASK_STATUSES, retryNodeIds } from '../../domain/taskRetry'
import { createRerunReach } from '../../domain/rerunReach'
import { runsByPlace } from '../../domain/runsByPlace'
import { isOpenWrapperRun, isTakenUpAfterFailure } from '../../domain/wrapperBody'
import { nextRetryIndex } from '../nextRetryIndex'
import { nodeRunMintIdentityForSlot } from '../nodeRunMintIdentity'
import { taskCommandEventIdentity } from '../taskCommandContext'
import type { TaskCommandContext } from '../ports/taskCommandContext'
import type { NodeRunCheckpointSnapshot } from '../ports/nodeRunQueries'
import type {
  TaskRetryDependencies,
  TaskRouteCommandReads,
  TaskRouteTaskRow,
} from '../ports/taskRouteCommands'
import type { TaskRouteOperations } from '../../public/commands'
import { assertTaskHistoryExecutable } from '../taskHistoryExecutable'
import {
  assertFrozenTaskTriggerPreflight,
  frozenDefinitionOf,
  requireTaskRow,
} from './taskRouteGates'

const log = createLogger('task-execution.postgresql-task-routes')

type NodeRunRow = NodeRunCheckpointSnapshot

// ─────────────────────────────────────────────────────────────────────────────
// RFC-359 W8 —— retry / syncWorkflow 共用的三件事：冻结溯源预检、快照基线判据、
// 被取消写节点的工作树回滚。其中**冻结溯源预检已经合一**：两个 provider 都调
// 触发预检（RFC-477 起在 resource-catalog `domain/triggerPreflight.ts`）之上的 `assertFrozenTaskTriggerPreflight`
// （RFC-359 W8 收掉了那对逐字相同的私有副本）。另外两件里，`selectSyncRollbackTargets` 仍在
// `services/task.ts`；快照基线丢失与存活子进程的升级，`services/task.ts` 那份随测试专用的 resume
// 入口在 RFC-424 删除，下面这份是 retry / sync 唯一的实现（resume 的在
// `application/taskResume.ts` 的 `markUnsafeResume`，RFC-694 迁自参与者文件）。
// ─────────────────────────────────────────────────────────────────────────────

/** RFC-359 W8 —— MR/PR 终结栅栏的透传（SQLite 侧由准入 CAS 抛出同名码）。 */
export function assertNotSourceTerminated(
  task: Pick<TaskRouteTaskRow, 'id' | 'sourceTerminationFence'>,
): void {
  const code = sourceTerminationRevivalError(task.sourceTerminationFence)
  if (code === null) return
  throw new ConflictError(
    code,
    `task '${task.id}' is fenced by an MR/PR ${task.sourceTerminationFence} event`,
  )
}

/**
 * RFC-098 WP-9 —— 承诺要恢复的基线已被 gc prune：失败关闭。任务落 `failed`
 * （`errorSummary='snapshot-lost'` / `'live-child-survived'`），调用方拿 409。返回 `never`。
 *
 * RFC-722: the escalation happens inside the retry's / sync's own call, so its `failed` event carries the command's ids
 * (RFC-663's convention). The helpers take the command's context, not a pair of ids: a call site has only its one context
 * to hand over, so it cannot swap the two; the ids are derived here, once. The recovery event row has no id columns.
 */
async function escalateUnsafeContinuation(
  dependencies: Pick<TaskRetryDependencies, 'store' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    run: Pick<NodeRunRow, 'id' | 'nodeId'>
    allowedFrom: readonly TaskStatus[]
    code: 'snapshot-lost' | 'live-child-survived'
    detail: string
    reason: string
    /** RFC-722: the command's context — required: every escalation happens inside a retry's or a sync's own call. */
    context: TaskCommandContext
  }>,
): Promise<never> {
  const now = dependencies.now?.() ?? Date.now()
  await dependencies.persistence.runtimeLifecycle.trySet({
    taskId: input.taskId,
    to: 'failed',
    allowedFrom: [...input.allowedFrom],
    // 来源可能已经是终态（retry 的准入门放行 done/failed/canceled/… 六档），所以这条
    // 「终态→failed」的升级必须显式允许覆写终态，否则升级会被生命周期内核静默丢掉。
    allowTerminal: true,
    extra: {
      finishedAt: now,
      errorSummary: input.code,
      errorMessage: input.detail,
      failedNodeId: input.run.nodeId,
    },
    now,
    reason: `${input.reason}:${input.code}`,
    committedEventIdentity: taskCommandEventIdentity(input.context),
  })
  await dependencies.persistence.recoveryAdministration.recordEvent({
    id: dependencies.id?.() ?? ulid(),
    taskId: input.taskId,
    nodeRunId: input.run.id,
    actor: 'system',
    kind: input.code,
    reason: input.detail,
    beforeJson: JSON.stringify({ status: 'pending' }),
    afterJson: JSON.stringify({ status: 'failed' }),
    createdAt: now,
  })
  throw new ConflictError(input.code, input.detail)
}

/**
 * 副作用为零的**跨行**快照存在性预检（RFC-108 T7 AR-17 的同口径实现）：每一条要回滚的行的
 * `pre_snapshot` 都必须还能解析成一个 commit，否则失败关闭。`checkOnly` 只跑
 * `git cat-file`，不碰任何工作树，所以它可以安全地放在准入 CAS **之前**。
 */
export async function assertRollbackBaselinesPresent(
  dependencies: Pick<TaskRetryDependencies, 'store' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    runs: readonly NodeRunRow[]
    allowedFrom: readonly TaskStatus[]
    reason: string
    /** RFC-722: the retry's / sync's context, whose ids the escalation's event carries (required). */
    context: TaskCommandContext
  }>,
): Promise<void> {
  // 没记过任何快照的行在 resume 口径下本来就是「什么都不动」，连 git 都不会跑到——
  // 提前滤掉，别为最常见的那条路径多发一次 rollback-target 查询。
  const candidates = input.runs.filter((run) => hasTaskRollbackCheckpoint(run.rollback, false))
  if (candidates.length === 0) return
  const target = await dependencies.store.continuation.loadRollbackTarget(input.taskId)
  if (target === null) return
  for (const run of candidates) {
    const outcome = await dependencies.store.continuation.checkRollbackBaseline(target, run)
    const detail = snapshotMissingDetail(outcome)
    if (detail !== null) {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} (node ${run.nodeId}) pre-snapshot is missing from the object database (pruned by gc?): ${detail}`,
        reason: input.reason,
        context: input.context,
      })
    }
  }
}

/**
 * 真回滚：先把该行可能还活着的运行时子进程组杀掉，再把工作树重置回它开跑前的快照。
 *
 * 与 SQLite 的 `reapRunBeforeWorktreeReset` 的差别只有一处，且是**刻意**的：held native
 * session 租约的围栏与修复留在紧随其后的 `children.resume`
 * （`application/taskResume.ts` 的 `rollbackForResume` 对整棵任务做同一件事，
 * 且它持有 `RuntimeSessionLeaseOperations`）。本处只做 SQLite 在**没有**租约那一支的判据：
 * 杀不掉就失败关闭。
 */
export async function rollbackRunsForContinuation(
  dependencies: Pick<TaskRetryDependencies, 'store' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    runs: readonly NodeRunRow[]
    allowedFrom: readonly TaskStatus[]
    reason: string
    /** RFC-722: the sync's context, whose ids the escalation's event carries (required). */
    context: TaskCommandContext
  }>,
): Promise<void> {
  if (input.runs.length === 0) return
  const target = await dependencies.store.continuation.loadRollbackTarget(input.taskId)
  if (target === null) return
  for (const run of input.runs) {
    const killed = await dependencies.store.continuation.killRunProcessTree(run)
    if (killed === 'killed') {
      log.warn('stale runtime child group-killed before workspace rollback', {
        taskId: input.taskId,
        nodeRunId: run.id,
        pid: run.pid,
      })
    }
    if (killed === 'kill-failed') {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'live-child-survived',
        detail: `node_run ${run.id} child reap could not be proven (kill-failed, pid ${run.pid ?? '?'}); refusing to reset the worktree while a writer may still be alive`,
        reason: input.reason,
        context: input.context,
      })
    }
  }
  for (const run of input.runs) {
    const outcome = await dependencies.store.continuation.rollbackRunWorktrees(target, run)
    const detail = snapshotMissingDetail(outcome)
    if (detail !== null) {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} (node ${run.nodeId}) pre-snapshot is missing from the object database (pruned by gc?): ${detail}`,
        reason: input.reason,
        context: input.context,
      })
    }
  }
}

/**
 * RFC-354 —— 级联占位行的继承源：**被点行所在帧**里该节点最新的顶层行。
 *
 * 帧 = `(container_run_id, iteration)`：wrapper 的那一代行 + 代内的轮次。级联要重新武装的
 * 是「用户正在重试的那一代」，所以先按帧过滤，再在帧内取 id 序最新的顶层行。
 *
 * 为什么不能只按纯 id 序取（这是 RFC-359 W8 修掉的实测缺口）：嵌套 wrapper 下同一个节点在
 * **不同代**里各有一条顶层行，而 id 序只反映铸造先后。loop 套 loop 时重试外层第 0 轮里的
 * 节点，纯 id 序会选中第 1 轮那一代的行，占位行于是继承了**别的 generation** 的
 * `container_run_id` —— 调度器在用户正在重试的那一帧里根本看不到这条新行，级联对当前帧
 * 静默失效，反倒把另一代无端重开。
 *
 * 帧内无行时回落到全行集（与 SQLite 的 `retryNode` 逐字同形）：下游节点可能住在外层作用域、
 * 或住在某个嵌套 wrapper 里由该 wrapper 自己的占位行重开，那时按老口径取最新顶层行即可。
 *
 * RFC-681: the read is the store's run selection on the root handle — on PostgreSQL outside the mint transaction that
 * calls it, as in HEAD.
 */
async function inheritanceSourceInFrame(
  reads: Pick<TaskRouteCommandReads, 'runSelection'>,
  rows: readonly NodeRunRow[],
  nodeId: string,
  frame: Readonly<{ containerRunId: string | null; iteration: number }>,
): Promise<NodeRunRow | undefined> {
  const existing = rows.filter((row) => row.nodeId === nodeId)
  const sameFrame = existing.filter(
    (row) => row.containerRunId === frame.containerRunId && row.iteration === frame.iteration,
  )
  const candidates = sameFrame.length > 0 ? sameFrame : existing
  const selection = reads.runSelection()
  const selected = (
    await selection.familyHistory(
      candidates[0]?.taskId ?? '',
      { nodeId, runIds: candidates.map((row) => row.id) },
      { topLevelOnly: true },
    )
  ).at(-1)
  return candidates.find((row) => row.id === selected?.id)
}

/**
 * RFC-243 §4.2 —— 子任务的父调用行**已经收场**时它的状态；否则 null。判据与 SQLite 的
 * `assertChildTaskDrivable` 逐字相同：不是子任务、没有父调用行、父调用行已不存在
 * （被删 / 老数据）都算可驱动。
 */
async function finalizedParentCallRowStatus(
  reads: Pick<TaskRouteCommandReads, 'callRowStatus'>,
  task: Pick<TaskRouteTaskRow, 'parentTaskId' | 'parentNodeRunId'>,
): Promise<string | null> {
  const callRowId = task.parentNodeRunId ?? null
  if ((task.parentTaskId ?? null) === null || callRowId === null) return null
  const rows = await reads.callRowStatus(callRowId)
  const row = rows[0]
  if (row === undefined) return null
  return isTerminalNodeRunStatus(row.status as NodeRunStatus) ? row.status : null
}

export async function retryNodeProjection(
  dependencies: TaskRetryDependencies,
  input: Parameters<TaskRouteOperations['retry']>[0],
): Promise<Task> {
  const task = await requireTaskRow(dependencies.store.reads, input.taskId)
  await dependencies.activity.awaitReleasedSettled(input.taskId)
  if (dependencies.activity.isActive(input.taskId)) {
    throw new ConflictError(
      'task-still-running',
      `task '${input.taskId}' has an active scheduler attached`,
    )
  }
  if (!RETRYABLE_TASK_STATUSES.includes(task.status as (typeof RETRYABLE_TASK_STATUSES)[number])) {
    throw new ConflictError(
      'task-still-running',
      `task '${input.taskId}' is ${task.status}; cancel it before retrying`,
    )
  }
  // 判据缺口账本 02（RFC-243 §4.2 子侧门）—— 父任务的调用行已经收场时，重跑这个子任务
  // 的产物没有任何人会去消费（父的 outputs / merge 源已经结算完）。SQLite 侧 `retryNode`
  // 走 `assertChildTaskDrivable`，PG 侧的 **resume** 有这道门（`assertResumeAdmission`）而
  // retry 没有——同一个子任务在 PG 上 resume 被拒、retry 却放行。
  const finalizedCallRow = await finalizedParentCallRowStatus(dependencies.store.reads, task)
  if (finalizedCallRow !== null) {
    throw new ConflictError(
      'call-row-finalized',
      `task '${input.taskId}' is a child execution whose call node run already settled ` +
        `('${finalizedCallRow}'); retry the parent's call node instead`,
    )
  }

  const runs = await dependencies.store.transactions.snapshotRead(async (session) => {
    // Existence includes converted history. Only after the requested row belongs to this task
    // may the restriction provider decide whether it can participate in a retry.
    const [requested] = await session.findTaskRun(input.taskId, input.nodeRunId)
    if (requested === undefined)
      throw new NotFoundError(
        'node-run-not-found',
        `node_run '${input.nodeRunId}' not found under task '${input.taskId}'`,
      )
    await assertTaskHistoryExecutable(session, 'retry', input.taskId, [input.nodeRunId])
    return session.listRunsWithCheckpoints(input.taskId)
  })
  const target = runs.find((row) => row.id === input.nodeRunId)
  if (target === undefined) {
    throw new NotFoundError(
      'node-run-not-found',
      `node_run '${input.nodeRunId}' not found under task '${input.taskId}'`,
    )
  }
  if (target.nodeId === '__repo_prep__') {
    // RFC-359 AC-1（第 9 刀）：**三道门随合并从退役那份移植过来**。合并前这条路只有一句
    // 「整条转交给 `RepositoryPreparationRetryCommand`」（它自己只认最新那一行），
    // 于是三种情形在 PostgreSQL 上都会**对一个已经准备好的任务重做准备**：
    //
    //   ① 被点的准备行已经 `done`（AC-16：对已有工作树的任务再物化一次）；
    //   ② 被点的是一条**过期**的准备行——自然序列 `r1 failed → r2 done → n1 failed` 下，
    //      r1 自身确实是 failed，只看状态的门会放行；
    //   ③ 任务已经有工作树。
    //
    // 判据用 `retryIndex` 而不是全仓的 id 序比较器，理由见退役那份的原注：`__repo_prep__`
    // 没有 clarify / parent / iteration 任何一种分叉，`nextRetryIndex` 严格递增分配的
    // `retryIndex` **就是**因果尝试序；而 `nodeRunMint` 用的是普通 `ulid()`，同毫秒内近半数
    // 逆序，按 id 序判会把真正过期的那一行当成最新。
    const RETRYABLE_PREP_STATUSES = ['failed', 'interrupted'] as const
    if (!(RETRYABLE_PREP_STATUSES as readonly string[]).includes(target.status)) {
      throw new ConflictError(
        'repo-prep-not-retryable',
        `repository preparation for task '${input.taskId}' is '${target.status}'; ` +
          `only ${RETRYABLE_PREP_STATUSES.join(' / ')} preparation can be retried`,
      )
    }
    // RFC-395 II-a: runs contains every row of this task, including synthetic attempts.
    const newer = await dependencies.store.reads.runSelection().slotHistory(
      input.taskId,
      {
        kind: 'synthetic',
        owner: { kind: 'task', id: input.taskId },
        syntheticKind: 'repo-prep',
        discriminator: '__repo_prep__',
      },
      { attemptIndexGreaterThan: target.retryIndex },
    )
    if (newer.length > 0) {
      throw new ConflictError(
        'repo-prep-superseded',
        `node_run '${target.id}' is a superseded repository-preparation attempt ` +
          `(${newer.length} newer attempt(s) exist); retry the latest one instead`,
      )
    }
    if (!isTaskWorkspaceUnbound(task.worktreePath)) {
      throw new ConflictError(
        'repo-prep-already-complete',
        `task '${input.taskId}' already has a worktree at '${task.worktreePath}'; ` +
          'repository preparation cannot be re-run over a prepared task',
      )
    }
    // 这是**演员发起**的重试，授权必须交进去：`taskContinuationAdmission` 对留着
    // `requires-actor` 重放决定的血缘只接受演员命令（`mayAuthorizeReplay`）。不交的话这次重试
    // 会被判成 `task-execution-outcome-unknown`，提示「use a manual resume/retry/sync command」
    // ——而用户刚刚用的**就是**那条命令，于是卡在仓库准备的任务从界面上永远重试不了（e2e TASK-27）。
    await dependencies.repositoryPreparationRetry.retry(input.taskId, {
      actorUserId: input.actor.user.id,
      context: input.context,
    })
    const prepared = await dependencies.store.reads.loadTask(input.taskId)
    if (prepared === null) {
      throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
    }
    return prepared
  }
  // RFC-359 W8（判据缺口账本 —— ① retry 的三道前置门）。三条都必须落在准入 CAS **之前**：
  // 一个注定要被拒绝的重试不得先把任务状态推走、铸出「queued for retry」的假尝试、再拒绝。
  // SQLite 的同位实现在 `services/task.ts` 的 `retryNode`（RFC-292 预检 → CAS → 回滚）。
  //
  // ① RFC-292：重试复用任务不可变的 webhook 溯源。
  await assertFrozenTaskTriggerPreflight(dependencies.store.reads, input.taskId)
  // ② MR/PR 终结栅栏透传：合一前 SQLite 侧由准入 CAS（旧写点 `setTaskStatus`，RFC-733 删除）抛出这两个码并原样上抛；
  //    PG 的 CAS 是裸条件 UPDATE，栅栏既不在谓词里也没人判，于是被栅栏的任务照样被推进
  //    `interrupted`，直到 `children.resume` 才发现——那时任务已经改坏了。
  assertNotSourceTerminated(task)
  // The retry ends in a resume, and a resume refuses a task whose workspace is reclaimed, being reclaimed or gone. Asked here,
  // before the baseline check (which would mark the task failed) and the admission, the refusal leaves the task unchanged.
  await dependencies.assertResumableWorkspace(input.taskId)

  // 快照要在 ③ 之前解出来：③ 是否适用取决于被点行是不是「被取消的 wrapper」，而那要查
  // 节点 kind。解不出快照同样是「什么都还没动」的拒绝，提前发生不改变任何已落库的状态。
  const definition = frozenDefinitionOf(task)
  const kinds = new Map(definition.nodes.map((node) => [node.id, node.kind]))

  // RFC-095 design.md:43-48 —— 被点的行是**被取消的 wrapper** 时，它自己就是复活信号：
  // wrapper ledger 原地复用这一行（`createWrapperRunLedger.openGeneration`），按持久化
  // progress **续跑**。它的 `pre_snapshot` 因此永远不会被恢复——`selectSyncRollbackTargets`
  // 早已为 sync 那一侧写死同一条豁免（task-execution/application/resumeRollbackTargets.ts：
  // 「rolling it back would undo completed inner work」）。基线既然不会被用，它在不在就与本次
  // 重试的安全性无关；拿它去拒绝只会让一条早被 gc 掉的存量快照把一次合法的复活永久封死。
  //
  // The same goes for one that waits because it has stepped aside for a node in front of it, and for one that has failed
  // and is taken up where it stopped (`isTakenUpAfterFailure`), as long as nothing newer has taken its place. Whether
  // going on leads anywhere is for the ledger to say (`domain/wrapperOpening.ts`).
  const placed = runsByPlace(runs)
  const isWrapper = isWrapperKind(kinds.get(target.nodeId))
  const goesOnInPlace =
    isWrapper &&
    (target.status === 'canceled' ||
      target.status === 'pending' ||
      (isTakenUpAfterFailure(target) && placed.newestAt(target)?.id === target.id))
  // A review that is open keeps its run as well: it asks for a decision, or waits for the document that it has sent back.
  // With another run beside it, it would ask about the same document twice, and the one that is not decided never ends.
  const isOpenReview =
    kinds.get(target.nodeId) === 'review' &&
    !isTerminalNodeRunStatus((placed.newestAt(target) ?? target).status)
  // So does an interrupted wrapper. But a resume puts the files of an interrupted run back, so the check below is for it too.
  const keepsItsRun =
    goesOnInPlace || isOpenReview || (isWrapper && target.status === 'interrupted')

  // ③ RFC-098 WP-9：被点行承诺要恢复的基线还在不在。`checkOnly` 只跑 `git cat-file`、
  //    不碰工作树，所以可以放在 CAS 之前——基线没了就失败关闭，一条占位行都不铸。
  //    真正的（破坏性）回滚仍由紧随其后的 `children.resume` 执行：被点行的 `pre_snapshot`
  //    随占位行继承下去，`rollbackForResume` 会连同 native-session 租约围栏一并处理它。
  if (!goesOnInPlace) {
    await assertRollbackBaselinesPresent(dependencies, {
      taskId: input.taskId,
      runs: [target],
      allowedFrom: RETRYABLE_TASK_STATUSES,
      reason: 'retryNode',
      // RFC-722: the escalation is the retry's own write, so its event carries the request's ids.
      context: input.context,
    })
  }

  const retried = { containerRunId: target.containerRunId, iteration: target.iteration }
  const reach = createRerunReach(definition, runs)
  /**
   * Where a node behind the target is started again: in the round that is retried when it ran there, else in the one that
   * is open around it. Null when there is none: then beside its newest run, wherever that is.
   */
  const frameOf = (nodeId: string) =>
    placed.newestAt({ nodeId, ...retried }) === undefined ? reach.openFrameAround(nodeId) : retried
  const affected = retryNodeIds(definition, target.nodeId, input.cascade, (nodeId) => {
    const kind = kinds.get(nodeId)
    if (kind !== 'wrapper-git' && kind !== 'wrapper-loop') return false
    const frame = frameOf(nodeId)
    const newest = frame === null ? undefined : placed.newestAt({ nodeId, ...frame })
    return newest !== undefined && isOpenWrapperRun(newest)
  })
  const childTaskIds = [
    ...new Set(
      runs.flatMap((row) =>
        affected.has(row.nodeId) && row.childTaskId !== null ? [row.childTaskId] : [],
      ),
    ),
  ]
  const now = dependencies.now?.() ?? Date.now()
  // RFC-663: the request's operation id names the retry — the generation row and the event group point back at it.
  const operationRef = `task-retry:${input.taskId}:${input.context.operation.operationId}`
  const identity = taskCommandEventIdentity(input.context)
  // RFC-359 AC-1（第 9 刀）：准入 CAS / 取消旧世代子任务 / 铸占位行是**三段**，顺序承重。
  //
  // 合并前 PostgreSQL 这条路把「准入 + 铸行」放在同一笔事务里、取消排在其后，于是
  // 「子任务取消失败」时占位行**已经落库**了。退役那份实现的原注把这条不变量写得很明白：
  // 「never reset/mint after a partially failed cancellation set」——道理是占位行会成为该
  // 调用节点的**最新一代**，而上一代的子任务还活着；任务之后一旦被 resume，调度器按最新行
  // 重新派发这个调用节点，就会在旧子任务仍在 `awaiting_human` 时**再开一个子任务**。
  // `retry-cascade-kind-matrix` 的两条注入用例（写失败 / CAS 被持续挤掉）照出了这处。
  //
  // 取消放在准入 CAS **之后**同样承重：反过来会在一次最终被拒的重试里白杀一批子任务。
  // 事务因此拆成两笔——事件组 id 不变、ordinal 仍是 0 / 1（`appendProgram` 按
  // `(eventGroupId, eventGroupOrdinal)` 幂等，投递按同一对排序），跨两次提交不影响消费端。
  const admitted = await dependencies.store.transactions.serializable(async (session) => {
    await assertTaskHistoryExecutable(session, 'retry', input.taskId, [input.nodeRunId])
    const changed = await session.interruptForRetry({
      taskId: input.taskId,
      expectedStatus: task.status,
      expectedLifecycleRevision: task.lifecycleEventRevision,
      now,
    })
    const changedTask = changed[0]
    if (changedTask === undefined) {
      throw new ConflictError(
        'task-still-running',
        `task '${input.taskId}' changed while retry was admitted`,
      )
    }
    const lifecycle = await session.appendLifecycleTransition({
      taskId: input.taskId,
      lifecycleRevision: changedTask.revision,
      previousStatus: task.status as TaskStatus,
      status: 'interrupted',
      errorSummary: task.errorSummary,
      occurredAt: now,
      identity: { operationRef, eventGroupId: operationRef, eventGroupOrdinal: 0, ...identity },
      // RFC-359 W8：同上——重试的第一段只是把任务推到一个**可 resume 的终态**交给
      // `children.resume`，任务并没有结束。`pending` 不能当这个中转态（不在
      // `RESUMABLE_TASK_STATUSES` 里，会被 `assertResumeAdmission` 当场拒掉），所以
      // 分家只能落在事件的语义上，而不是状态值上。
      continuationHandoff: true,
    })
    return [lifecycle].filter((ref) => ref !== null)
  })
  await dependencies.store.publishAfterCommit(admitted)
  for (const childTaskId of childTaskIds) {
    try {
      await dependencies.cancelChildTaskForCascade(childTaskId, input.taskId, input.context)
    } catch (error) {
      // RFC-359 AC-1（第 9 刀）：**已经收场的子任务是幂等空操作，不是失败**。
      // 参与者对终态子任务抛 `task-not-cancelable`（`childTaskLifecycleParticipant`
      // 的 `cancel`），而它自己的级联 helper 早就把这个码与 NotFound 一并 continue；
      // SQLite 的 `retryNode` 也是两个都 continue。只有这条路是例外，后果是用户可见的：
      // 重试一个子任务已完成的调用节点，PostgreSQL 上会报 `retry-child-cancel-failed`
      // 并把任务**卡在 `interrupted`**，SQLite 上正常继续（`rfc359-w9` 的对拍照出了这处）。
      if (
        error instanceof NotFoundError ||
        (error instanceof ConflictError && error.code === 'task-not-cancelable')
      ) {
        continue
      }
      const detail = error instanceof Error ? error.message : String(error)
      // RFC-359 AC-1（第 9 刀）：`interrupted` **是终态**（`TERMINAL_TASK_STATUSES` 含它），
      // 所以这笔收场 CAS 不带 `allowTerminal` 会**静默返回 false**（`trySet` 不抛）——
      // 任务卡在 `interrupted`、`errorSummary` 空着，前端据此当「daemon 重启，可恢复」渲染，
      // 而调用方拿到的却是 `retry-child-cancel-failed`。退役那份实现此处是从 `pending` 收场的
      // （它把中转态放在 `pending`），换成 `interrupted` 中转就必须补上这个逃生口。
      //
      // 这里**不**因为 `trySet` 返回 false 就改抛别的：并发的终态赢家同样算 fail-closed，
      // 判据只有一个——调用方必须看到 `retry-child-cancel-failed`（同退役实现的 `closeErr` 分支）。
      await dependencies.persistence.runtimeLifecycle.trySet({
        taskId: input.taskId,
        to: 'failed',
        allowedFrom: ['interrupted'],
        allowTerminal: true,
        committedEventIdentity: identity,
        now: dependencies.now?.() ?? Date.now(),
        extra: {
          finishedAt: dependencies.now?.() ?? Date.now(),
          errorSummary: 'retry-child-cancel-failed',
          // 退役实现把「是哪个子任务」写进了任务行的 errorMessage——那是用户唯一能看到
          // 这个 id 的地方（抛出的 ConflictError 只进 HTTP 响应，不落库），跟着留下。
          errorMessage: `failed to cancel superseded child task '${childTaskId}': ${detail}`,
          failedNodeId: target.nodeId,
        },
        reason: 'retry-child-cancel-failed',
      })
      throw new ConflictError(
        'retry-child-cancel-failed',
        `cannot retry node '${target.nodeId}': superseded child task '${childTaskId}' could not be canceled (${detail})`,
      )
    }
  }
  const minted = await dependencies.store.transactions.aggregateWrite(async (session) => {
    await session.lockTaskAggregate(input.taskId)
    const nodeChanges: Array<{
      nodeRunId: string
      nodeId: string
      status: NodeRunStatus
      cause: string
    }> = []
    for (const nodeId of affected) {
      const isTarget = nodeId === target.nodeId
      const kind = kinds.get(nodeId)
      // A placeholder on top of a wrapper run that is to go on would make the wrapper start anew instead, and what the
      // nodes in it have done would be gone.
      if (
        isTarget ? keepsItsRun : kind !== undefined && !nodeKindParticipatesInRetryCascade(kind)
      ) {
        continue
      }
      const frame = isTarget ? null : frameOf(nodeId)
      // A placeholder wakes the wrapper around it (`engine/scope/frontierRules.ts`). There is no need to for a node that has
      // yet to run in the open round: it does so by itself.
      const isInAWrapper = frame !== null && frame.containerRunId !== null
      if (isInAWrapper && placed.newestAt({ nodeId, ...frame }) === undefined) continue
      const selected = isTarget
        ? target
        : await inheritanceSourceInFrame(dependencies.store.reads, runs, nodeId, frame ?? retried)
      const nodeRows = runs.filter((row) => row.nodeId === nodeId)
      const nodeRunId = await session.mintNodeRun({
        ...nodeRunMintIdentityForSlot(
          selected?.slot ?? { kind: 'node', nodeId, frame: { containerRunId: null, iteration: 0 } },
          { kind: 'operation', cause: 'retry', operationRef },
        ),
        taskId: input.taskId,
        nodeId,
        status: 'failed',
        cause: isTarget ? 'retry-node' : 'retry-node-cascade',
        retryIndex: nextRetryIndex(nodeRows),
        iteration: selected?.iteration ?? 0,
        inheritFrom:
          selected === undefined
            ? null
            : {
                reviewIteration: selected.reviewIteration,
                shardKey: selected.shardKey,
                parentNodeRunId: selected.parentNodeRunId,
                containerRunId: selected.containerRunId,
                checkpointInheritance: selected.checkpointInheritance,
                continuationSlotKey: selected.continuationSlotKey,
                lineageSlotPathJson: selected.lineageSlotPathJson,
                operationGeneration: selected.operationGeneration,
              },
        overrides: {
          identity: {
            finishedAt: now,
            errorMessage: 'queued for retry',
            ...(isTarget && target.status === 'skipped' ? { forceActivated: true } : {}),
          },
        },
      })
      nodeChanges.push({
        nodeRunId,
        nodeId,
        status: 'failed',
        cause: isTarget ? 'retry-node' : 'retry-node-cascade',
      })
    }
    const nodeStatuses =
      nodeChanges.length === 0
        ? null
        : await session.appendNodeStatuses({
            taskId: input.taskId,
            reason: 'scheduler',
            nodeChanges,
            occurredAt: now,
            identity: {
              operationRef: `${operationRef}:nodes`,
              eventGroupId: operationRef,
              eventGroupOrdinal: 1,
              // The retry's context is non-null, so its ids always apply (RFC-722's overload makes that a type fact).
              ...identity,
            },
          })
    return [nodeStatuses].filter((ref) => ref !== null)
  })
  await dependencies.store.publishAfterCommit(minted)
  await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)
  const updated = await dependencies.store.reads.loadTask(input.taskId)
  if (updated === null)
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  return updated
}
