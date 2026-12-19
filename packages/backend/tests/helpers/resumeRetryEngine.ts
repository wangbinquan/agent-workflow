// RFC-694 (RFC-294 S15 batch 9) — HEAD-signature entry points of the task resume's two phases and of the repository
// preparation retry, for the dual-engine goldens (`tests/rfc694-task-resume-retry-goldens.test.ts`): the resume's prepare
// and drive take HEAD c5d064a's dependency shape (`db`, `historyRestrictions`, `persistence`, `runtimeSessionLeases`,
// `workspacePresence`, `log`, `activity`, `coordinatorFactory`), the retry HEAD's command input (`db`, `coordinator`,
// `isTaskActive`, `awaitTaskSettled`, optional `id` / `now`) plus the history restriction port its store binds, the frozen
// trigger preflight HEAD's `(db, taskId, candidate?)`. They build the production use cases over the production store
// factories (`infrastructure/taskContinuationStore.ts`, the commands' read port for the preflight).
import { localWorkspaceGitOperations } from './workspaceGitOperations'
import { createRepositoryPreparationRetryCommand } from '@/modules/task-execution/application/repositoryPreparationRetry'
import type { RepositoryPreparationRetryDependencies } from '@/modules/task-execution/application/ports/taskResume'
import {
  drivePreparedTaskResume,
  prepareResumeTaskProjection,
} from '@/modules/task-execution/application/taskResume'
import {
  createRepositoryPreparationRetryStore,
  createTaskResumeDependencies,
  type TaskResumeStoreInput,
} from '@/modules/task-execution/infrastructure/taskContinuationStore'
import { assertFrozenTaskTriggerPreflight } from '@/modules/task-execution/application/taskRoutes/taskRouteGates'
import { composeTaskRouteCommandStore } from '@/modules/task-execution/composition/taskRouteOperations'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type DriveArgs = Parameters<typeof drivePreparedTaskResume>

/** HEAD's resume dependency shape (the participant's dependencies, less the stop surface). */
export type HeadResumeDependencies = TaskResumeStoreInput

export function prepareResume(
  dependencies: HeadResumeDependencies,
  input: Parameters<typeof prepareResumeTaskProjection>[1],
) {
  return prepareResumeTaskProjection(createTaskResumeDependencies(dependencies), input)
}

export function drivePreparedResume(
  dependencies: HeadResumeDependencies,
  input: DriveArgs[1],
  topology: DriveArgs[2],
  prepared: DriveArgs[3],
  options?: DriveArgs[4],
) {
  return drivePreparedTaskResume(
    createTaskResumeDependencies(dependencies),
    input,
    topology,
    prepared,
    options,
  )
}

export function repositoryPreparationRetryCommand(
  input: Omit<RepositoryPreparationRetryDependencies, 'store'> & {
    readonly db: PersistenceDb
    readonly historyRestrictions: HistoryRestrictionPort
  },
) {
  const { db, historyRestrictions, ...dependencies } = input
  return createRepositoryPreparationRetryCommand({
    store: createRepositoryPreparationRetryStore({ db, historyRestrictions }),
    ...dependencies,
  })
}

/** HEAD's frozen trigger preflight (`(db, taskId, candidate?)`): the route gates' preflight over the commands' reads. */
export function frozenTriggerPreflight(
  db: PersistenceDb,
  taskId: string,
  candidate?: Readonly<{ workflowSnapshot: string; refClosureJson: string | null }>,
) {
  return assertFrozenTaskTriggerPreflight(
    composeTaskRouteCommandStore({
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      db,
      createWorkflowExecutionQueries,
      workspaceGitOperations: localWorkspaceGitOperations,
    }).reads,
    taskId,
    candidate,
  )
}
