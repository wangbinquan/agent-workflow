import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { TaskReviewMutationQueueInstance } from './reviewMutationQueue'
import type { TaskStatus } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type {
  TaskDriveAttachOutcome,
  TaskDriverLifecyclePort,
} from '../application/drive/taskDriveCoordinator'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type { TaskExecutionTopologyLogger } from '../application/ports/taskExecutionTopology'
import { createTaskExecutionContext } from '../application/taskExecutionContext'
import { TaskExecutionError } from '../application/taskExecutionError'
import {
  DEFAULT_OWNERSHIP_HEARTBEAT_MS,
  DEFAULT_OWNERSHIP_LEASE_MS,
  type ClaimedTaskExecution,
  type TaskExecutionModule,
} from './taskExecutionModule'
import { ownershipTokenKey, type OwnershipToken } from '../domain/ownership'
import { startInterval, type IntervalTimer } from '@/platform/background/intervalTimer'
import {
  releaseTaskDriverAndFinalize,
  type TaskDriverReleaseDependencies,
} from './taskDriverRelease'

const DRIVER_ATTACHABLE_STATUSES: ReadonlySet<TaskStatus> = new Set(['pending', 'running'])

/**
 * RFC-711 (RFC-294 S20, task-execution): the owner heartbeat of each attached task execution generation, keyed by its
 * ownership token. The table is the driver lifecycle port's (one per application): the port's attach starts a
 * heartbeat, fencing or release stops it and its `stop` (called by the task-execution background's terminal stop and close,
 * after the drivers drained) stops what is left; nothing else reads or writes the table.
 */
type OwnerHeartbeatTimers = Map<string, IntervalTimer>

/** RFC-711: the application's driver lifecycle — the port plus the stop the background's terminal stop and close call. */
export interface TaskDriverLifecycle extends TaskDriverLifecyclePort {
  /** Stop every heartbeat this port started and still holds (idempotent). */
  stop(): void
}

/**
 * RFC-359 AC-1（plan §5hm）—— 驱动生命周期端口**一份实现，两个引擎共用**。
 *
 * 合一之前这里有两份：本文件（SQLite）与 `postgresqlTaskDriverLifecycle.ts`。逐项对下来，
 * 前四项差异都是同一个故事的第 N 遍（同步 `.all()[0]` vs `await`、进程级单例 vs 实例、
 * `claim({db})` vs `claimPersisted()`、执行上下文的薄包装），而**第五项是真差异且方向是 PG 更弱**：
 * SQLite 的 attach 整个包在 `withTaskReviewMutationLock` 里、PG 那份一句都没有——
 * 于是 PG 上 attach 能与「取消正在封评审行」交错（`rfc359-w5hm-attach-review-lock-parity`
 * 把这个交错照了出来：合一前它在 PG 上是红的）。
 *
 * 合并取「有锁 + 端口化」那半。认领方式由装配方交一个 `claim` 闭包决定：
 * SQLite 绑进程级单例的 `claim({ db, intentId })`，PG 绑实例的 `claimPersisted({ intentId })`
 * ——两者函数体本来就逐字相同，只差归属持久化从哪来。
 */
export interface TaskDriverLifecycleDependencies {
  /** 状态读与（SQLite 侧）执行上下文的 legacy 连接。两个引擎都能用的中立句柄。 */
  readonly db: PersistenceDb
  readonly module: TaskExecutionModule
  readonly claim: (intentId: string) => Promise<ClaimedTaskExecution>
  readonly persistence: TaskExecutionPersistence
  readonly log: TaskExecutionTopologyLogger
  readonly finalizeWorkspace: (taskId: string) => Promise<void>
  /** RFC-711: the application's review mutation queue; the attach runs inside the task's turn. */
  readonly reviewMutationQueue: Pick<TaskReviewMutationQueueInstance, 'run'>
  /**
   * SQLite 兼容层仍要在执行上下文里带上 legacy 连接（`legacyConnection` / `compatibility.db`），
   * 那是 `services/task` 那条启动路还没退役的残留（plan §5hn）。PG 不带。
   */
  readonly legacyConnection?: PersistenceDb
}

export async function attachTaskDriver(
  input: {
    readonly taskId: string
    readonly intentId: string
    readonly controller: AbortController
  },
  deps: Omit<TaskDriverLifecycleDependencies, 'finalizeWorkspace'>,
  ownerHeartbeatTimers: OwnerHeartbeatTimers,
): Promise<TaskDriveAttachOutcome> {
  return deps.reviewMutationQueue.run(input.taskId, async () => {
    const { tasks } = tablesOf(deps.db)
    // 中立读法：`await` 在 SQLite 上拿到的是同步结果、在 PostgreSQL 上是 Promise，
    // 两边都成立；`.all()` 那种「一边是数组、一边是 Promise」的写法只服务一个引擎。
    const row = (
      await deps.db
        .select({ status: tasks.status, sourceTerminationFence: tasks.sourceTerminationFence })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1)
    )[0]
    if (row === undefined || row.sourceTerminationFence !== null) return { kind: 'not-attached' }
    // Stopped for a person: only an answer that was accepted before the stop is carried on.
    const stopped = row.status === 'awaiting_human' || row.status === 'awaiting_review'
    if (!stopped && !DRIVER_ATTACHABLE_STATUSES.has(row.status)) return { kind: 'not-attached' }

    // 两阶段停机（RFC-359 T7b 修订）：上一任 driver 已停但库里 owner 行还在转移时，等它 settle
    // 再认领——否则这里的 claim 会撞上仍是 'claimed' 的 owner 行。
    await deps.module.runtimeRegistry.awaitReleasedSettled(input.taskId)
    // Two agents at work side by side: one asks and is answered, then the other asks. The task stops for the second
    // question while the first answer still waits for its drive, and only that drive can end the wait: until it has
    // begun, no other answer is taken and nobody can continue the task.
    if (stopped) {
      const released = await deps.persistence.humanGateLifecycle.releaseForAcceptedDecision({
        taskId: input.taskId,
        continuationRef: input.intentId,
        now: Date.now(),
      })
      if (!released) return { kind: 'not-attached' }
      deps.log.info('task goes on with an answer accepted before it stopped again', {
        taskId: input.taskId,
        intentId: input.intentId,
      })
    }
    const claimed = await deps.claim(input.intentId)
    let attached: ReturnType<typeof deps.module.runtimeRegistry.tryAttach>
    try {
      attached = deps.module.runtimeRegistry.tryAttach({
        token: claimed.token,
        intentId: input.intentId,
        permit: claimed.permit,
        controller: input.controller,
      })
    } finally {
      deps.module.claimGate.leave(claimed.permit)
    }
    if (attached !== 'attached') return { kind: 'not-attached' }

    startOwnerHeartbeat(
      ownerHeartbeatTimers,
      deps.persistence,
      claimed.token,
      input.controller,
      deps.log,
    )
    return {
      kind: 'attached',
      attachment: {
        intentKind: claimed.intentKind,
        execution: createTaskExecutionContext({
          intentId: input.intentId,
          token: claimed.token,
          persistence: deps.persistence,
          ...(deps.legacyConnection === undefined
            ? {}
            : {
                legacyConnection: deps.legacyConnection,
                compatibility: { db: deps.legacyConnection },
              }),
        }),
      },
    }
  })
}

function startOwnerHeartbeat(
  ownerHeartbeatTimers: OwnerHeartbeatTimers,
  persistence: TaskExecutionPersistence,
  token: OwnershipToken,
  controller: AbortController,
  log: TaskExecutionTopologyLogger,
): void {
  const key = ownershipTokenKey(token)
  const existing = ownerHeartbeatTimers.get(key)
  existing?.stop()
  // RFC-359 AC-1（plan §5hm）：心跳走中立归属持久化。合一前这里是
  // `taskExecutionModule.ownershipFor(db)`、PG 那份是 `persistence.ownership`——
  // 而 `ownershipFor(db)` 的函数体就是 `new DrizzleTaskOwnershipPersistence(db)`，
  // 与 `createTaskExecutionPersistence(db).ownership` 同一个东西。装配方交哪个都一样。
  const timer = startInterval({
    owner: 'task-execution.owner-heartbeat',
    everyMs: DEFAULT_OWNERSHIP_HEARTBEAT_MS,
    tick: () => {
      if (ownerHeartbeatTimers.get(key) !== timer) return
      void persistence.ownership
        .heartbeat({ token, now: Date.now(), leaseMs: DEFAULT_OWNERSHIP_LEASE_MS })
        .catch((error: unknown) => {
          // A late rejection must not touch a replacement timer or repeat the warning.
          if (ownerHeartbeatTimers.get(key) !== timer) return
          const fenced =
            error instanceof TaskExecutionError && error.code === 'task-execution-stale-owner'
          if (fenced) {
            // This generation can never renew again. Remote cancellation may never drain.
            timer.stop()
            ownerHeartbeatTimers.delete(key)
          }
          // On I/O errors keep renewing until the aborted driver actually releases.
          controller.abort('task-execution-stale-owner')
          log.warn(
            fenced
              ? 'durable task owner heartbeat was fenced'
              : 'durable task owner heartbeat failed',
            {
              taskId: token.taskId,
              epoch: token.epoch,
              error: error instanceof Error ? error.message : String(error),
            },
          )
        })
    },
  })
  timer.unref()
  ownerHeartbeatTimers.set(key, timer)
}

/** RFC-359 T7b：释放序列是一份实现（taskDriverRelease.ts）；这里只提供 SQLite 的依赖装配。 */
function releaseDependencies(
  deps: Pick<
    TaskDriverLifecycleDependencies,
    'module' | 'persistence' | 'finalizeWorkspace' | 'log'
  >,
  ownerHeartbeatTimers: OwnerHeartbeatTimers,
): TaskDriverReleaseDependencies {
  return {
    registry: deps.module.runtimeRegistry,
    persistence: deps.persistence,
    stopHeartbeat: (tokenKey) => {
      const timer = ownerHeartbeatTimers.get(tokenKey)
      timer?.stop()
      ownerHeartbeatTimers.delete(tokenKey)
    },
    finalizeWorkspace: deps.finalizeWorkspace,
    log: deps.log,
  }
}

export function createTaskDriverLifecyclePort(
  deps: TaskDriverLifecycleDependencies,
): TaskDriverLifecycle {
  // RFC-711: the heartbeats this port starts; its release stops them (one table per port, the port one per application).
  const ownerHeartbeatTimers: OwnerHeartbeatTimers = new Map<string, IntervalTimer>()
  const port: TaskDriverLifecycle = {
    attach: async (input) => await attachTaskDriver(input, deps, ownerHeartbeatTimers),
    releaseAndFinalize: async (input) =>
      await releaseTaskDriverAndFinalize(releaseDependencies(deps, ownerHeartbeatTimers), {
        taskId: input.taskId,
        controller: input.controller,
      }),
    // RFC-711: the body of the removed process-wide `clearTaskDriverLifecycleForTesting`, over this port's table.
    stop: () => {
      for (const timer of ownerHeartbeatTimers.values()) timer.stop()
      ownerHeartbeatTimers.clear()
    },
  }
  return Object.freeze(port)
}
