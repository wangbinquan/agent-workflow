// RFC-695 (RFC-294 S15 batch 10) — the fusion engine task operations Knowledge Evolution requires (`launch`, `load`,
// `collect`, `release`, `cancel`), moved from `infrastructure/fusionEngineTaskOperations.ts` and
// `infrastructure/fusionWorkspaceLaunch.ts` (HEAD 1ac7db6, both deleted). The launch prepares the workspace, reads the
// workflow document and checks the members on the root handle, then admits the task in one serializable transaction (its
// callback inline here) whose statements are members of the launch session (`application/ports/taskLaunchSession.ts`,
// implemented in `infrastructure/taskLaunchStore.ts`); a launch that fails before the task row exists gives the
// workspace back.
import { workspaceRefOrNull, type WorkspaceRef } from '@/modules/source-control/public/types'
import { ulid } from 'ulid'
import type {
  FusionWorkspaceEffects,
  FusionWorkspacePreparation,
} from '@/modules/source-control/public/participants'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { layoutBuiltinWorkflowSnapshotJson } from '../../domain/builtinWorkflowLayout'
import { sha256Hex } from '@/platform/contracts/hash'
// RFC-387: fusion uses the session's drive and cancellation commands on both engines.
import type {
  FusionEngineTaskLaunch,
  FusionEngineTaskOperations,
} from '../adapters/knowledge-evolution-adapter'
import type { FusionEngineTaskDependencies, FusionLaunchReads } from '../ports/taskLaunchSession'

/**
 * RFC-370 §10 V20 — the fusion engine task's pre-materialized lane. Source Control prepares the workspace from the seed
 * (a failed preparation leaves nothing behind); the launch admits the task with it as its transferred workspace. A
 * launch that fails before the task row exists gives the workspace back; once the task exists, the task owns it and
 * the fusion releases it when the task has settled.
 */
async function launchInFusionWorkspace(input: {
  readonly workspaces: FusionWorkspaceEffects
  readonly request: Parameters<FusionWorkspaceEffects['prepare']>[0]
  /** Whether the task row exists; an unanswerable check keeps the workspace. */
  readonly admitted: () => Promise<boolean>
  readonly launch: (workspace: FusionWorkspacePreparation) => Promise<void>
}): Promise<void> {
  const workspace = await input.workspaces.prepare(input.request)
  try {
    await input.launch(workspace)
  } catch (error) {
    if (!(await input.admitted().catch(() => true))) {
      await input.workspaces
        .release({
          taskId: input.request.taskId,
          worktreePath: workspace.worktreePath,
          mode: 'abandon',
        })
        .catch(() => undefined)
    }
    throw error
  }
}

/** The settled task's workspace back to Source Control (`finished`). */
async function releaseFusionWorkspace(
  workspaces: FusionWorkspaceEffects,
  task: { readonly taskId: string; readonly worktreePath: WorkspaceRef | '' } | null,
): Promise<void> {
  if (task === null) return
  // RFC-726: the public signature spells an unbound reference `null`.
  await workspaces.release({
    taskId: task.taskId,
    worktreePath: workspaceRefOrNull(task.worktreePath),
    mode: 'finished',
  })
}

async function validateCollaborators(
  reads: FusionLaunchReads,
  command: FusionEngineTaskLaunch,
): Promise<readonly string[]> {
  const userIds = [...new Set([command.ownerUserId, ...(command.collaboratorUserIds ?? [])])]
  // RFC-658: identity-access's account status read (before the launch transaction, as before).
  const activeIds = new Set(await reads.activeUserIds(userIds))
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
  const workflowRows = await dependencies.reads
    .workflowDocuments([command.workflowId])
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
  const memberIds = await validateCollaborators(dependencies.reads, command)
  const now = Date.now()
  const intentId = ulid()
  const eventRefs = await dependencies.transactions.serializable(async (session) => {
    await session.admitTransferredWorkspace({
      kind: 'fusion',
      taskId: command.taskId,
      worktreePath: workspace.worktreePath,
      baseCommit: workspace.baseCommit,
      ownerRef: command.taskId,
    })
    const { lineageSlotPathJson: slotPathJson } = await session.createTask({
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
    await session.seedMembers(
      memberIds.map((userId) => ({
        taskId: command.taskId,
        userId,
        role: userId === command.ownerUserId ? ('owner' as const) : ('collaborator' as const),
        addedBy: command.ownerUserId,
        addedAt: now,
      })),
    )
    await session.insertLaunchIntent({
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
    const eventRef = await session.appendTaskCreated({
      taskId: command.taskId,
      status: 'pending',
      errorSummary: null,
      occurredAt: now,
    })
    return eventRef === null ? [] : [eventRef]
  })
  await dependencies.publishAfterCommit(eventRefs)
  return intentId
}

export function createFusionEngineTaskOperations(
  dependencies: FusionEngineTaskDependencies,
): FusionEngineTaskOperations {
  async function loadTask(taskId: string) {
    const rows = await dependencies.reads.task(taskId)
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
        worktreePath: workspaceRefOrNull(task.worktreePath),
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
