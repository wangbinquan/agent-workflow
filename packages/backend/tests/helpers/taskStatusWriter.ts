// RFC-733: the production writer of `tasks.status` on a test's own database handle. The suites used to assert against
// `setTaskStatus` / `trySetTaskStatus` (`infrastructure/taskLifecycle.ts`), a second copy production no longer called; it is
// deleted. A case that says what a status write does calls `taskStatusWriter(db).trySet`; a case that only needs the row in
// another status before its real subject starts calls `moveTaskStatus`, which fails when the write is refused.
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskRuntimeLifecyclePersistence } from '@/modules/task-execution/application/ports/taskRuntimeLifecyclePersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type WriterDependencies = Parameters<typeof createTaskRuntimeLifecyclePersistence>[1]
export type TaskStatusWrite = Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0]

/**
 * Defaults: the real folder check and a policy that never prunes. To lose the race between the writer's read and its
 * compare-and-set, inject the competing write through one of these two dependencies: `trySet` awaits the prune policy
 * (asked only for `done` / `canceled`) and the folder check (asked only when a terminal task goes live again) in that window.
 */
export function taskStatusWriter(
  db: PersistenceDb,
  dependencies: Partial<WriterDependencies> = {},
): TaskRuntimeLifecyclePersistence {
  return createTaskRuntimeLifecyclePersistence(db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    ...dependencies,
  })
}

/** A fixture step: move the task or fail the test. */
export async function moveTaskStatus(
  db: PersistenceDb,
  write: Omit<TaskStatusWrite, 'now' | 'reason'>,
): Promise<void> {
  const reason = 'test fixture step'
  if (!(await taskStatusWriter(db).trySet({ ...write, now: Date.now(), reason })))
    throw new Error(
      `task ${write.taskId} is not in [${write.allowedFrom.join(', ')}]: it cannot go to ${write.to}`,
    )
}
