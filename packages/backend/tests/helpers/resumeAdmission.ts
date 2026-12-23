// RFC-734: how a test brings a terminal task back. The live status writer refuses to (it held a second copy of these gates that no
// production caller reached); production does it in a continuation's admission, so the tests do it there too.
//
// `admitTaskResume` is that admission as it stands (`prepareResumeTaskProjection`: the gates, the compare-and-set to `pending`,
// the drive intent, the committed event) without the drive behind it. `readmitTask` is its compare-and-set and event alone, for
// the suites whose resume is a stand-in: their tasks have no folder on disk, and nobody there claims an intent.
import { eq } from 'drizzle-orm'
import type { TaskStatus } from '@agent-workflow/shared'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition'
import { prepareResumeTaskProjection } from '@/modules/task-execution/application/taskResume'
import type { PreparedTaskResume } from '@/modules/task-execution/application/ports/taskResume'
import {
  createTaskContinuationTransactions,
  createTaskResumeDependencies,
} from '@/modules/task-execution/infrastructure/taskContinuationStore'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { createLogger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { localWorkspaceGitOperations } from './workspaceGitOperations'

function notPartOfAnAdmission(): never {
  throw new Error('an admission drives nothing')
}

/** Production's resume admission on this handle; its refusals are thrown as the user gets them. */
export function admitTaskResume(
  db: PersistenceDb,
  taskId: string,
  options: { readonly workspacePresence?: WorkspacePresenceQueries } = {},
): Promise<PreparedTaskResume> {
  return prepareResumeTaskProjection(
    createTaskResumeDependencies({
      db,
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      workspacePresence: options.workspacePresence ?? createFileWorkspacePresenceQueries(),
      workspaceGitOperations: localWorkspaceGitOperations,
      log: createLogger('test-resume-admission'),
      activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
      get persistence() {
        return notPartOfAnAdmission()
      },
      get runtimeSessionLeases() {
        return notPartOfAnAdmission()
      },
      get coordinatorFactory() {
        return notPartOfAnAdmission()
      },
    }),
    { taskId, runtime: { runConfig: { appHome: '/not-driven' } } },
  )
}

/** The admission's compare-and-set and committed event alone; false when the task is not in one of `from` (or was moved meanwhile). */
export async function readmitTask(
  db: PersistenceDb,
  input: { readonly taskId: string; readonly from: readonly TaskStatus[]; readonly now: number },
): Promise<boolean> {
  const { tasks } = tablesOf(db)
  const [task] = await db
    .select({ status: tasks.status, revision: tasks.lifecycleEventRevision })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1)
  const previousStatus = task?.status as TaskStatus | undefined
  if (task === undefined || previousStatus === undefined || !input.from.includes(previousStatus))
    return false
  const { historyRestrictions } = epoch2RuntimeTestPorts(db)
  const outcome = await createTaskContinuationTransactions({
    db,
    historyRestrictions,
  }).serializable(async (session) => {
    const [admitted] = await session.admitResume({
      taskId: input.taskId,
      expectedStatus: previousStatus,
      expectedLifecycleRevision: task.revision,
    })
    if (admitted === undefined) return null
    const eventRef = await session.appendLifecycleTransition({
      taskId: input.taskId,
      lifecycleRevision: admitted.lifecycleEventRevision,
      previousStatus,
      status: 'pending',
      errorSummary: null,
      occurredAt: input.now,
    })
    return eventRef === null ? [] : [eventRef]
  })
  if (outcome === null) return false
  await publishCommittedEventsAfterCommit(db, outcome)
  return true
}
