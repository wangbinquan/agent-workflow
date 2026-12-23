// RFC-349 — PostgreSQL task continuation/cascade control.  Admission, intent
// minting and lifecycle events commit atomically; native-session fencing and
// git rollback complete before the replacement driver can touch a workspace.
// RFC-692 / RFC-694: the cancel and the resume are task-execution's application use cases (`application/taskCancel.ts`,
// `application/taskResume.ts`) over their stores (`infrastructure/taskCancelStore.ts`,
// `infrastructure/taskContinuationStore.ts`); this file keeps the participant's factory and its dependency types.
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskDriveCoordinatorFactory } from '../application/drive/taskDriveCoordinatorFactory'
import type { RuntimeSessionLeaseOperations } from '../application/ports/runtimeSessionLeaseOperations'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../application/ports/taskExecutionRuntimeParticipants'
import type { TaskExecutionTopologyLogger } from '../application/ports/taskExecutionTopology'
import type { ProviderTaskExecutionModule } from './taskExecutionModule'
import type { TaskReviewMutationQueueInstance } from './reviewMutationQueue'
import { cancelTaskProjection } from '../application/taskCancel'
import { assertResumableWorkspace, resumeTaskProjection } from '../application/taskResume'
import { createTaskCancelDependencies } from './taskCancelStore'
import { createTaskResumeDependencies } from './taskContinuationStore'
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'

/**
 * RFC-359 AC-1（第 12 刀）—— 两个 provider 在子任务生命周期上**唯一**的差异面。
 *
 * 三格说的是同一件事：「这台部署里，谁在跑、怎么认领、怎么请它停」。
 *   · `coordinatorFactory`：RFC-386 会话工厂持有生命周期，SQLite 绑进程级单例的
 *     同步认领（`createDatabaseTaskDriverLifecyclePort`），PostgreSQL 绑持久化租约（`claimPersisted`）；
 *   · `activity`：准入门读的「进程内是不是已经有人在跑」；
 *   · `stop`：取消要用的停机票据面（取票 / 请求停 / 等停）。
 *
 * 此前这三格是由 `executionModule` + `finalizeWorkspace` 在**工厂里现拼**的，于是拼法
 * （= 认领策略）被锁死在 PostgreSQL 那一侧，SQLite 只能另写一份参与者。端口化之后拼法由
 * 组合根决定，参与者自己不再有任何引擎判断——`server.ts` 那条**不装配完整 runtime** 的路
 * 也接得上同一份实现。
 *
 * ⚠️ `stop` **按名字抓会抓错**：参与者工厂输入里那个 `runtimeRegistry` 是
 * `platform/runtime-registry` 的**运行时档案**注册表（`getRuntime(name)`），与这里要的
 * **任务驱动**注册表同名不同物。RFC-388 两个部署都交执行绑定的 `module.runtimeRegistry`。
 */
export interface ChildTaskLifecycleRuntimePorts {
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly activity: ActiveTaskExecutionParticipant
  readonly stop: ProviderTaskExecutionModule['runtimeRegistry']
}

export interface ChildTaskLifecycleDependencies extends ChildTaskLifecycleRuntimePorts {
  readonly historyRestrictions: HistoryRestrictionPort
  readonly workspacePresence: WorkspacePresenceQueries
  readonly db: PersistenceDb
  readonly persistence: TaskExecutionPersistence
  readonly runtimeSessionLeases: RuntimeSessionLeaseOperations
  readonly log: TaskExecutionTopologyLogger
  /** RFC-711: the application's review mutation queue (the cancel reserves its turn there). */
  readonly reviewMutationQueue: Pick<TaskReviewMutationQueueInstance, 'reserve'>
  /** RFC-725: the deployment's workspace git operations (the resume's node rollback). */
  readonly workspaceGitOperations: WorkspaceGitOperations
}

/**
 * Provider-neutral child lifecycle participant using session drive profiles.  It is also safe for
 * daemon auto-resume of a root task: the child-only parent-row guard is simply
 * skipped when the task has no parent.
 */
export function createChildTaskLifecycleParticipant(
  dependencies: ChildTaskLifecycleDependencies,
): ChildTaskLifecycleParticipant {
  return Object.freeze({
    // RFC-692: the cancel is task-execution's application use case (`application/taskCancel.ts`) over its store
    // (`infrastructure/taskCancelStore.ts`), built here on the participant's handle, session persistence and task driver
    // registry; the member's signature and its callers are unchanged.
    async cancel(input: Parameters<ChildTaskLifecycleParticipant['cancel']>[0]) {
      await cancelTaskProjection(
        createTaskCancelDependencies({
          db: dependencies.db,
          persistence: dependencies.persistence,
          stop: dependencies.stop,
          reviewMutationQueue: dependencies.reviewMutationQueue,
        }),
        input.taskId,
        input.cause,
        {},
        input.context,
      )
    },
    async resume(
      input: Parameters<ChildTaskLifecycleParticipant['resume']>[0],
      topology: Parameters<ChildTaskLifecycleParticipant['resume']>[1],
    ) {
      // RFC-694: the resume is task-execution's application use case (`application/taskResume.ts`) over its store's
      // lazy dependency factory (`infrastructure/taskContinuationStore.ts`), built here on the participant's
      // dependencies (the stop surface aside); the member's signature and its callers are unchanged.
      // 「进程内是不是已经有人在跑」：`activity` 读执行模块的运行注册表（RFC-388：两个部署同一份）。
      await resumeTaskProjection(createTaskResumeDependencies(dependencies), input, topology)
    },
    async assertResumableWorkspace(taskId: string) {
      await assertResumableWorkspace(createTaskResumeDependencies(dependencies), taskId)
    },
  })
}
