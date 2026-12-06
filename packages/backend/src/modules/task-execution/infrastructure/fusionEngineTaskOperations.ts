import { tablesOf } from '@/platform/persistence/sessionTables'
import { taskReadColumns } from './taskRepositorySql'
import type { WorkflowExecutionQueriesFactory } from './executionResourceReads'
// RFC-387: fusion uses the session's drive and cancellation commands on both engines.
import type {
  FusionEngineTaskLaunch,
  FusionEngineTaskOperations,
} from '../application/adapters/knowledge-evolution-adapter'
import type {
  FusionWorkspaceEffects,
  FusionWorkspacePreparation,
} from '@/modules/source-control/public/participants'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { insertOne } from '@/platform/persistence/singleInsert'
import { layoutBuiltinWorkflowSnapshotJson } from '../domain/builtinWorkflowLayout'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { TaskDriveCoordinator } from '../application/drive/taskDriveTypes'
import { sha256Hex } from '../domain/digest'
import type { TaskCancellationCommand } from '../application/ports/taskCancellationCommand'
import type { TaskMemberAdmissionPorts } from '../application/ports/taskMemberAdmission'
import { launchInFusionWorkspace, releaseFusionWorkspace } from './fusionWorkspaceLaunch'
import { createTaskCreationParticipantInTx } from './taskCreationParticipant'
import { appendTaskCreatedCommittedEvent } from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import { admitTransferredWorkspace } from './transferredWorkspaceAdmission'

export interface FusionEngineTaskDependencies {
  readonly db: PersistenceDb
  /** RFC-568: Resource Catalog's workflow read factory (the fusion workflow's stored document), handed over by bootstrap. */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly coordinator: TaskDriveCoordinator
  readonly cancellation: TaskCancellationCommand
  readonly workspaces: FusionWorkspaceEffects
  /** RFC-658: identity-access's active-user read and collaboration's member rows (bootstrap hands them over). */
  readonly memberAdmission: TaskMemberAdmissionPorts
}

async function validateCollaborators(
  db: PersistenceDb,
  memberAdmission: TaskMemberAdmissionPorts,
  command: FusionEngineTaskLaunch,
): Promise<readonly string[]> {
  const userIds = [...new Set([command.ownerUserId, ...(command.collaboratorUserIds ?? [])])]
  // RFC-658: identity-access's account status read (before the launch transaction, as before).
  const activeIds = new Set(await memberAdmission.activeUsers(db).activeUserIds(userIds))
  const invalid = userIds.filter((id) => !activeIds.has(id))
  if (invalid.length > 0) {
    throw new ValidationError(
      'task-collaborator-invalid',
      `inactive or missing task member(s): ${invalid.join(', ')}`,
    )
  }
  return userIds
}

async function insertFusionTask(
  dependencies: FusionEngineTaskDependencies,
  command: FusionEngineTaskLaunch,
  workspace: FusionWorkspacePreparation,
): Promise<string> {
  const workflowRows = await dependencies
    .createWorkflowExecutionQueries(dependencies.db)
    .documents([command.workflowId])
    .then((rows) =>
      rows.map((row) => ({ id: row.id, definition: row.definition, version: row.version })),
    )
  const workflow = workflowRows[0]
  if (workflow === undefined) {
    throw new ValidationError(
      'workflow-not-found',
      `fusion workflow '${command.workflowId}' not found`,
    )
  }
  const memberIds = await validateCollaborators(
    dependencies.db,
    dependencies.memberAdmission,
    command,
  )
  const now = Date.now()
  const intentId = ulid()
  const eventRefs = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    await admitTransferredWorkspace(tx, {
      kind: 'fusion',
      taskId: command.taskId,
      worktreePath: workspace.worktreePath,
      baseCommit: workspace.baseCommit,
      ownerRef: command.taskId,
    })
    const { taskExecutionIntents } = tablesOf(tx)
    const { lineageSlotPathJson: slotPathJson } = await createTaskCreationParticipantInTx(
      tx,
    ).create({
      subject: { kind: 'workflow', sourceId: workflow.id },
      core: {
        id: command.taskId,
        name: command.name,
        status: 'pending',
        startedAt: now,
        ownerUserId: command.ownerUserId,
        catalogVisibility: 'public',
        branchStartedAt: now,
      },
      definition: {
        definitionOrigin: 'platform',
        workflowSnapshot: layoutBuiltinWorkflowSnapshotJson(workflow.definition),
        workflowVersion: workflow.version,
        inputs: JSON.stringify(command.inputs),
      },
      launchContext: {
        platformInputPathsJson:
          command.platformInputPaths.length === 0
            ? null
            : JSON.stringify(command.platformInputPaths),
      },
      workspace: {
        repoPath: workspace.worktreePath,
        worktreePath: workspace.worktreePath,
        baseBranch: 'fusion',
        branch: 'fusion',
        baseCommit: workspace.baseCommit,
        spaceKind: 'internal',
      },
      launch: { kind: 'root', launchOrigin: command.initiator },
      repos: [
        {
          ordinal: 0,
          repoPath: workspace.worktreePath,
          repoUrl: null,
          cachedRepoId: null,
          baseBranch: 'fusion',
          branch: 'fusion',
          workingBranch: null,
          baseCommit: workspace.baseCommit,
          worktreePath: workspace.worktreePath,
          mountPath: '',
          subdir: '',
          readonly: false,
          readonlyDirtyCount: null,
          hasSubmodules: null,
          submoduleInitOk: null,
          submoduleInitError: null,
        },
      ],
      nodePaths: [''],
    })
    await dependencies.memberAdmission.seedMembers(tx).seed(
      memberIds.map((userId) => ({
        taskId: command.taskId,
        userId,
        role: userId === command.ownerUserId ? ('owner' as const) : ('collaborator' as const),
        addedBy: command.ownerUserId,
        addedAt: now,
      })),
    )
    await insertOne(tx, taskExecutionIntents, {
      id: intentId,
      taskId: command.taskId,
      kind: 'launch',
      state: 'pending',
      source: 'internal',
      requestHash: sha256Hex(
        JSON.stringify({
          kind: 'launch',
          taskId: command.taskId,
          workflowId: workflow.id,
          workflowVersion: workflow.version,
          continuationSlotKey: 'task-root',
          operationGeneration: 0,
        }),
      ),
      payloadJson: JSON.stringify({ v: 1, workflowId: workflow.id }),
      executionLineageId: command.taskId,
      continuationSlotKey: 'task-root',
      slotPathJson,
      operationGeneration: 0,
      expectedTaskRevision: 1,
      createdAt: now,
      updatedAt: now,
    })
    const eventRef = await appendTaskCreatedCommittedEvent(tx, {
      taskId: command.taskId,
      status: 'pending',
      errorSummary: null,
      occurredAt: now,
    })
    return eventRef === null ? [] : [eventRef]
  })
  await publishCommittedEventsAfterCommit(dependencies.db, eventRefs)
  return intentId
}

export function createFusionEngineTaskOperations(
  dependencies: FusionEngineTaskDependencies,
): FusionEngineTaskOperations {
  async function loadTask(taskId: string) {
    const { tasks } = tablesOf(dependencies.db)
    const rows = await dependencies.db
      .select({
        status: tasks.status,
        errorSummary: tasks.errorSummary,
        worktreePath: taskReadColumns(dependencies.db).worktreePath,
        baseCommit: taskReadColumns(dependencies.db).baseCommit,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1)
    return rows[0] ?? null
  }
  async function launchPrepared(
    command: FusionEngineTaskLaunch,
    workspace: FusionWorkspacePreparation,
  ) {
    const intentId = await insertFusionTask(dependencies, command, workspace)
    const receipt = await dependencies.coordinator.submit({
      taskId: command.taskId,
      intentId,
      completionMode: command.completionMode ?? 'background',
    })
    if (receipt.kind === 'not-attached') {
      throw new ConflictError(
        'task-launch-not-attached',
        `fusion task '${command.taskId}' could not attach its launch intent`,
      )
    }
  }
  return Object.freeze({
    async launch(command: FusionEngineTaskLaunch) {
      await launchInFusionWorkspace({
        workspaces: dependencies.workspaces,
        request: {
          fusionId: command.fusionId,
          iteration: command.iteration,
          taskId: command.taskId,
          base: command.seed.base,
          overlay: command.seed.overlay,
        },
        admitted: async () => (await loadTask(command.taskId)) !== null,
        launch: (workspace) => launchPrepared(command, workspace),
      })
    },
    load: loadTask,
    async collect(taskId: string) {
      const task = await loadTask(taskId)
      if (task === null) return null
      if (task.baseCommit === null) throw new Error('fusion engine task has no baseline commit')
      return await dependencies.workspaces.collect({
        taskId,
        worktreePath: task.worktreePath,
        baseCommit: task.baseCommit,
      })
    },
    async release(taskId: string) {
      const task = await loadTask(taskId)
      await releaseFusionWorkspace(
        dependencies.workspaces,
        task === null ? null : { taskId, worktreePath: task.worktreePath },
      )
    },
    async cancel(taskId: string) {
      await dependencies.cancellation.cancel({ taskId, cause: { kind: 'user' } })
    },
  })
}
