// RFC-681 (RFC-294 S15 batch 4a) — the seven rows one task creation writes, as structural domain types. They used to be
// `application/ports/taskSplit.ts`'s `PersistenceTables[...]['$inferInsert']` rows (the one `module-layer-violations`
// entry, RFC-661); each is now spelled from the already structural `TaskCreationInput` part it is split from plus the
// columns the split adds. The creation participant checks at the type level that every row's keys are a subset of its
// table's insert type and assignable to it (`infrastructure/taskCreationParticipant.ts`), which keeps the excess-key
// protection the explicit insert annotations gave.
import type { TaskLaunchOrigin } from '@agent-workflow/shared'
import type { InitialTaskExecutionGeneration } from '../application/ports/taskExecutionGenerations'
import type { TaskCreationInput, TaskCreationReceipt } from '../application/ports/taskCreation'
import type { taskMountAtCreation } from './taskCreation'
import type { TaskSubject } from './taskSubject'

/** `tasks`: the input core without the parent run (it belongs to the launch context) plus the lineage root. */
export type TaskCreationTaskRow = Omit<TaskCreationInput['core'], 'parentNodeRunId'> & {
  readonly rootTaskId: string
  readonly workspaceRootRef: string | null
  readonly sourceTerminationFence: 'closed' | 'merged' | null
  readonly sourceTerminationEffectRev: number | null
}

/** `task_definitions`: the input definition with its subject, source revision, origin, engine and first revision. */
export type TaskCreationDefinitionRow = Omit<
  TaskCreationInput['definition'],
  'definitionOrigin' | 'workflowVersion' | 'workgroupConfigJson'
> & {
  readonly taskId: string
  readonly subjectKind: TaskSubject['kind']
  readonly sourceId: string | null
  readonly sourceName: string | null
  readonly sourceRevision: number | null
  readonly definitionOrigin: TaskCreationInput['definition']['definitionOrigin']
  readonly engineKind: 'dag' | 'dw-generate' | 'workgroup-turns'
  readonly definitionRevision: number
  readonly workgroupConfigJson: string | null
}

/** `task_launch_contexts`: the input launch context without the termination fence (a task column) plus the lineage. */
export type TaskCreationLaunchContextRow = Omit<
  TaskCreationInput['launchContext'],
  'sourceTerminationFence' | 'sourceTerminationEffectRev'
> & {
  readonly taskId: string
  readonly parentNodeRunId: string | null
  readonly sourceTerminationLaunchRev: number
  readonly executionLineageId: string
  readonly lineageSlotPathJson: string
  readonly launchOrigin: TaskLaunchOrigin
}

// The rows are type aliases, not interfaces: an interface has no implicit index signature, and the e2e fixture writer
// takes each row as a `Record<string, unknown>` (`e2e/fixtures/model.ts`), as it took the `$inferInsert` aliases.

/** `task_workspaces`: the workspace facts a task keeps besides its mounts. */
export type TaskCreationWorkspaceRow = {
  readonly taskId: string
  readonly repoGroupId: string | null
  readonly repoGroupName: string | null
  readonly gitUserName: string | null
  readonly gitUserEmail: string | null
  readonly autoCommitPush: boolean
  readonly spaceKind: TaskCreationInput['workspace']['spaceKind']
  readonly workingBranch: string | null
  readonly requestedSource: string
  readonly taskBranch: string
}

/** `task_repository_mounts`: one row per mount (`taskMountAtCreation`). */
export type TaskCreationMountRow = ReturnType<typeof taskMountAtCreation>

/** `task_execution_generations`: generation 0 (`initialTaskExecutionGeneration`). */
export type TaskCreationGenerationRow = Pick<
  InitialTaskExecutionGeneration,
  keyof InitialTaskExecutionGeneration
>

/** `workgroup_task_state`: the runtime configuration a workgroup task starts with. */
export type TaskCreationWorkgroupStateRow = {
  readonly taskId: string
  readonly runtimeConfigJson: string | null | undefined
  readonly configRevision: number
  readonly updatedAt: number
}

/** One pure split shared by the creation participant and target fixture builders. */
export interface TaskCreationSplit {
  readonly task: TaskCreationTaskRow
  readonly definition: TaskCreationDefinitionRow
  readonly launchContext: TaskCreationLaunchContextRow
  readonly workspace: TaskCreationWorkspaceRow
  readonly mounts: readonly TaskCreationMountRow[]
  readonly generation: TaskCreationGenerationRow
  readonly workgroupState: TaskCreationWorkgroupStateRow | null
  readonly lineage: TaskCreationReceipt
}
