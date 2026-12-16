// RFC-530 — the cancellation composer only tests used. The daemon cancels through its task routes; the digital-employee
// execution ports' `tasks` default that called this was always overridden by the daemon and is gone. Body as it was in
// composition/taskCancellation.ts, over the tests' execution module (the process-level instance it read is gone).
import type { TaskCommandContext } from '@/modules/task-execution/application/ports/taskCommandContext'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { o2Ports } from './o2Closure'
import type { HumanGateOpenParticipantFactory } from '@/modules/task-execution/application/ports/humanGateOpenFactory'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
// RFC-692: the cancel is task-execution's application use case over the production dependency factory.
import { cancelTaskProjection } from '@/modules/task-execution/application/taskCancel'
import { createTaskCancelDependencies } from '@/modules/task-execution/infrastructure/taskCancelStore'
import { getTask } from './taskDetailRead'
import { cancelAndReadTask } from '@/modules/task-execution/application/digitalEmployeeExecution'
import {
  createTaskExecutionPersistence,
  type TaskExecutionPersistenceDependencies,
} from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { InMemoryTaskRuntimeRegistry } from '@/modules/task-execution/infrastructure/inMemoryTaskRuntimeRegistry'
import { testTaskExecutionModule } from './taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

/** 取消的来源。与共用实现的 `cause` 同一套词汇。 */
export type TaskCancelCause = Parameters<typeof cancelTaskProjection>[2]

export interface TaskCancellation {
  /** 缺省是用户取消；父级联传 `{ kind: 'parent-cascade', parentTaskId }`。 */
  cancel(taskId: string, cause?: TaskCancelCause): Promise<void>
}

export function composeTaskCancellation(
  db: PersistenceDb,
  historyRestrictions: HistoryRestrictionPort,
  humanGateOpen: HumanGateOpenParticipantFactory,
  /** RFC-526: the deployment's presence (cancelling never revives a task, so it is not consulted here). */
  workspacePresence: TaskExecutionPersistenceDependencies['workspacePresence'],
  /** The driver registry to stop on — a composed session's own, or (default) the tests' shared module's. */
  stop: InMemoryTaskRuntimeRegistry = testTaskExecutionModule.runtimeRegistry,
  /** RFC-711: the review mutation queue — a composed application's own, or (default) the legacy fixtures' shared one. */
  reviewMutationQueue: Parameters<
    typeof createTaskCancelDependencies
  >[0]['reviewMutationQueue'] = testReviewMutationQueue,
): TaskCancellation {
  const dependencies = createTaskCancelDependencies({
    db,
    persistence: createTaskExecutionPersistence(db, {
      historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
      humanGateOpen,
      workspacePresence,
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    }),
    stop,
    reviewMutationQueue,
  })
  return Object.freeze({
    async cancel(taskId: string, cause: TaskCancelCause = { kind: 'user' }): Promise<void> {
      await cancelTaskProjection(dependencies, taskId, cause)
    },
  })
}

/** The digital-employee execution ports' former `tasks` default (read, and cancel-then-read), for tests that relied on it. */
export function composeDigitalEmployeeTestTasks(
  db: PersistenceDb,
  historyRestrictions: HistoryRestrictionPort,
  humanGateOpen: HumanGateOpenParticipantFactory,
  workspacePresence: TaskExecutionPersistenceDependencies['workspacePresence'],
) {
  return Object.freeze({
    tasks: {
      get: (taskId: string) => getTask(db, taskId),
      // RFC-663: the route operation's shape; a daemon-internal cancel carries no context.
      cancel: (taskId: string, _context: TaskCommandContext | null) =>
        cancelAndReadTask(
          {
            cancel: (id) =>
              composeTaskCancellation(
                db,
                historyRestrictions,
                humanGateOpen,
                workspacePresence,
              ).cancel(id),
            read: (id) => getTask(db, id),
          },
          taskId,
        ),
    },
  })
}
