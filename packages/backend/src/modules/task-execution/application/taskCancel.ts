// RFC-692 (RFC-294 S15 batch 8) — the task cancel, moved verbatim from `infrastructure/childTaskLifecycleParticipant.ts`
// (HEAD 1ac7db6, `cancelTaskProjection`) over its ports (`application/ports/taskCancel.ts`; the statements, the slot, the
// stop surface and the publication are in `infrastructure/taskCancelStore.ts`). The participant's `cancel` member calls
// it; the `children` port and every caller are unchanged.
import { CANCELABLE_TASK_STATUSES, type TaskStatus } from '@agent-workflow/shared'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import { taskStopProjection } from '../domain/sourceTermination'
import type { TaskCancelCause, TaskCancelDependencies, TaskCancelOptions } from './ports/taskCancel'
import type { TaskCommandContext } from './ports/taskCommandContext'
import { taskCommandEventIdentity } from './taskCommandContext'

/**
 * RFC-359 AC-1（第 11 刀）—— `cancel` 的**唯一**实现，两个 provider 共用。
 *
 * 等价性由 `rfc359-w11-cancel-parity` 的十格对拍作证（准入 / 级联 / 线性化三面，
 * 合并前实测逐格相同；唯一那处分叉是这一侧缺了评审变更号，已在建对拍那一步修掉）。
 */
export async function cancelTaskProjection(
  dependencies: TaskCancelDependencies,
  taskId: string,
  cause: TaskCancelCause,
  options: TaskCancelOptions = {},
  /** RFC-663: the inbound command's context; this task's event and every cascaded child's carry its ids. */
  context?: TaskCommandContext,
): Promise<void> {
  // RFC-359 AC-1（第 11 刀第 1 步照出的真分叉）：**取消与评审写入共用任务级 FIFO**。
  //
  // 契约是 `review-cancel-concurrency` 的 `cancel first …` / `… first` 两组锁的那一条：
  // 取消在函数入口**同步取号**（`slots.reserve` 即 `reserveTaskReviewMutationSlot`，取号与入队之间不许有 await），
  // 之后才 await 自己的前置读；少了取号，取消就会插到一个正在进行的评审写入中间。
  //
  // 这一侧此前**整个没有取号**。后果是用户可见的：PostgreSQL 部署上，一边提交评审决定、
  // 一边点取消，两者的落库会交错——而 SQLite 上取消老老实实排在后面。
  // 那份既有判据虽然跑两个引擎，但两条 lane 调的都是 `cancelTask`（另一侧的实现），
  // 于是这一侧从来没被它验过（`rfc359-w11-cancel-parity` 的 H 格补上了这一维，
  // 加进去时 postgresql lane 当场红）。
  //
  // 槽的覆盖面与另一侧**逐字对齐**：只包住准入与落库那一段；停运行时与级联子任务在槽外
  //（前者要等最多 5s，后者取的是子任务自己的槽）。
  const acquireMutationSlot = dependencies.slots.reserve(taskId)
  // RFC-300 / RFC-359 AC-1（第 11 刀补的**第五样**）—— 终态工作区回收的认领。
  //
  // 退役那份走旧写点 `setTaskStatus`（RFC-733 删除）→ `taskLifecycleWriteSequence`：那条写序列在同一笔 CAS 里盖上
  // `workspace_pruning_at` / `workspace_prune_cause`，并把 `workspacePruneClaim` 放进生命周期
  // 事件；`task-workspace-prune-nudge` 消费者据此去回收工作树。
  // 这一侧**整个没有这一步**（它自己写 tasks 行、自己追加事件，绕过了那条写序列），
  // 后果是用户可见的：**被取消的任务的工作树永远不会被回收**
  //（`rfc300-webhook-workspace-cleanup-e2e` 的「remote/canceled」那一格实撞——等 `workspace_pruned_at` 等到超时）。
  //
  // ⚠️ **必须算在事务外**：策略自己会拿另一条连接去读 `task_space_nodes`，在一笔已开的
  // 序列化事务里等它，PostgreSQL 上会撞连接/锁（`lifecycle-repair-S1` 实撞 `Connection closed`）。
  // 写序列那一侧也是这么做的——`workspacePruneDecision` 是**调用方在事务外算好交进去**的。
  // 预读与 CAS 之间的窗口由下面 WHERE 里那三条 `isNull` 兜住：认领是一次性的。
  const pruneSource = (await dependencies.reads.pruneSource(taskId))[0]
  const prune =
    pruneSource === undefined
      ? ({ prune: false } as const)
      : await dependencies.reads.pruneDecision({ taskId, ...pruneSource })
  let stopToken = dependencies.stop.tokenForTask(taskId)
  let revokedRevision: number | null = null
  // RFC-359 AC-1（第 11 刀移植）—— **CAS 被别的可取消态写者挤掉时要复读，不能当失败**。
  //
  // 这一段是从退役那份搬过来的第四样（RFC-388 已删除测试专用的无票据兜底中止）。
  // 场景：另一个写者把任务从一个可取消态推到**另一个可取消态**（awaiting_review ⇄ awaiting_human）。
  // 那不是「任务已经收场」，取消仍然该成功；只有**病态的持续搅动**才该响亮地报
  // `cancel-transition-starved`，而不是把一次失败的 CAS 当成取消成功。
  //
  // 预算与退役那份逐字相同（`attempts++ >= 8`）：`review-cancel-concurrency` 与
  // `retry-cascade-kind-matrix` 两处并发判据都钉着这个数——少了是真回归，多了说明钩子被
  // 无关路径触发。复读必须在**槽内**：排队位置在函数入口就取好了，重试不能再取第二个号。
  const committed = await acquireMutationSlot(async () => {
    let attempts = 0
    for (;;) {
      // 预算检查在**跑之前**——退役那份的 `while` 也是这个位置（`if (attempts++ >= 8) throw`
      // 在循环体首行）。放到 catch 里会多跑一次：`retry-cascade-kind-matrix` 钉的
      // `cancelCasAttempts === 8` 会变成 9，而那个数是承重判据（少了是真回归，多了说明
      // 钩子被无关路径触发）。
      if (attempts++ >= 8) {
        throw new ConflictError(
          'cancel-transition-starved',
          `task '${taskId}' kept changing between cancelable states while canceling; retry`,
        )
      }
      try {
        return await runCancelTransaction()
      } catch (error) {
        if (!(error instanceof ConflictError) || error.code !== 'task-cancel-raced') throw error
      }
    }
  })

  async function runCancelTransaction() {
    return await dependencies.transactions.serializable(async (session) => {
      const task = (await session.findTask(taskId))[0]
      if (task === undefined)
        throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
      if (!CANCELABLE_TASK_STATUSES.includes(task.status as TaskStatus)) {
        // RFC-243 §4.3 / RFC-359 AC-1（第 11 刀移植）—— 父级联撞上一个**已经 canceled** 的
        // 子任务时，把级联来源盖上去再返回，而不是空手抛。
        //
        // 为什么这件事重要：父任务崩溃后恢复时要分得清「这个子任务是我自己级联取消的」
        // 与「别人取消了我的子任务」——前者调用节点跟着父的结局走，后者要报 `child-canceled`。
        // 标记就是这个判据的唯一载体。
        //
        // RFC-692 订正：这条**不只在竞态窗口里走得到**。父任务的活驱动经调用节点级联时这是常规路径：
        // 引擎的 `cancelChild` 先以 `parent-cascade` 取消子任务（`childCallNodeExecution.ts`、
        // `runChildCallNode.ts`），父的递归再枚举到它时它已是 `canceled`，就落到这里补盖来源；
        // 别的已终态（或非级联来源）照旧抛 `task-not-cancelable`（幂等空操作）。
        if (cause.kind === 'parent-cascade' && task.status === 'canceled') {
          await session.stampCascadeOrigin(taskId, taskStopProjection(cause).code)
          return { childIds: [], eventRefs: [] }
        }
        throw new ConflictError(
          'task-not-cancelable',
          `task '${taskId}' is already terminal (${task.status}); nothing to cancel`,
        )
      }
      const owner = (await session.findOwner(taskId))[0]
      if (owner?.state === 'claimed') {
        stopToken ??= dependencies.stop.tokenForOwner(owner)
        const revoked = await session.revokeOwner(owner, Date.now())
        if (revoked[0] === undefined) {
          throw new ConflictError('task-cancel-raced', `task '${taskId}' owner changed`)
        }
        revokedRevision = revoked[0].revision
      }
      const now = Date.now()
      const projection = taskStopProjection(cause)
      // 收割的详细原因（超了多少、静默多久）随取消一起落下，不再事后改写（RFC-368 实现门 P2-1）。
      const stopMessage = cause.kind === 'resource-reaped' ? cause.message : projection.code
      const nextRevision = task.lifecycleEventRevision + 1

      // RFC-359 AC-1（第 11 刀移植）：注入点**紧贴**状态 CAS，生产从不传。
      // 注入点跟着实现走——换事务原语不会再让判据静默失效（`docs/dev-gotchas.md` 有完整复盘）。
      await options.beforeStatusCas?.()
      const changed = await session.cancelStatus({
        taskId,
        from: task.status,
        now,
        errorSummary: projection.summary,
        errorMessage: stopMessage,
        prune,
        lifecycleEventRevision: nextRevision,
      })
      if (changed[0] === undefined) {
        throw new ConflictError('task-cancel-raced', `task '${taskId}' changed`)
      }
      // The owner fence and task root above serialize cancellation with mint/selection writes.
      const canceledRuns = await session.listCancelableRuns(taskId)
      for (const run of canceledRuns) {
        await session.cancelRun(run, now, projection.code)
      }
      await session.terminalizeIntents({
        taskId,
        state: 'canceled',
        failureCode: projection.code,
        now,
      })
      const childIds = (await session.listCancelableChildren(taskId)).map((child) => child.id)
      const identity = taskCommandEventIdentity(context)
      const eventRef = await session.appendLifecycleTransition({
        ...(identity === undefined ? {} : { identity }),
        taskId,
        lifecycleRevision: nextRevision,
        previousStatus: task.status as TaskStatus,
        status: 'canceled',
        errorSummary: projection.summary,
        workspacePruneClaim: prune.prune
          ? { claimedAt: new Date(now).toISOString(), cause: prune.cause }
          : null,
        nodeChanges: canceledRuns.map((run) => ({
          nodeRunId: run.id,
          nodeId: run.nodeId,
          status: 'canceled',
          cause: projection.code,
        })),
        occurredAt: now,
      })
      return { childIds, eventRefs: eventRef === null ? [] : [eventRef] }
    })
  }
  await dependencies.publishAfterCommit(committed.eventRefs)

  if (stopToken !== null) {
    const ticket = dependencies.stop.requestStop(stopToken, cause)
    let timeout: ReturnType<typeof setTimeout> | undefined
    const stopped = await Promise.race([
      dependencies.stop.awaitStopped(ticket),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 5_000)
      }),
    ])
    if (timeout !== undefined) clearTimeout(timeout)
    if (stopped === null && revokedRevision !== null) {
      const owner = await dependencies.ownership.read(taskId)
      if (owner?.state === 'revoked' && owner.epoch === stopToken.epoch) {
        await dependencies.ownership.markRecoveryRequired({
          token: stopToken,
          expectedRevision: owner.revision,
          code: 'terminal-stop-timeout',
          now: Date.now(),
        })
      }
    }
  }
  for (const childId of committed.childIds) {
    try {
      // options 必须**跟着递归下去**：退役那份的级联调用就是带着同一份 options 的。
      // 少了它，注入点与「无票据时的历史兜底中止」都到不了子任务——
      // `review-cancel-concurrency` 的两条父子判据实撞（一条挂死在等子任务的 abort，
      // 一条拿不到子任务的 starvation）。
      await cancelTaskProjection(
        dependencies,
        childId,
        { kind: 'parent-cascade', parentTaskId: taskId },
        options,
        context,
      )
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        (error instanceof ConflictError && error.code === 'task-not-cancelable')
      ) {
        continue
      }
      throw error
    }
  }
}
