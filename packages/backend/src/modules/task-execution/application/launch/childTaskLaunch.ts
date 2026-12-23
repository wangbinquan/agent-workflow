// RFC-695 (RFC-294 S15 batch 10) — the child task launch behind `ChildExecutionLaunchOperations` (call-workflow and
// call-workgroup nodes), moved from `infrastructure/childExecutionLaunchOperations.ts` (HEAD 1ac7db6, deleted). The two
// subjects' preparation, the parent admission, the serializable mint transaction (its callback inline here: the ancestor
// walk is recomputed when PostgreSQL replays it) and the hand-off after commit; every statement is a member of the
// launch session (`application/ports/taskLaunchSession.ts`, implemented in `infrastructure/taskLaunchStore.ts`).
import {
  assertWorkflowLaunchInputs,
  parseFrozenWorkgroupGroup,
} from '@/modules/resource-catalog/public/queries'
import {
  WorkflowDefinitionSchema,
  initialDwState,
  migrateWorkflowDefinitionToLatest,
  redactGitUrl,
  type TaskStartOptions,
  type WorkflowDefinition,
  type WorkgroupRuntimeConfig,
  taskBranch,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { definitionAnchorId, definitionHost, type TaskSubject } from '../../domain/taskSubject'
import { decodeTaskRepositoryMount } from '../../domain/taskRepositoryCodec'
import {
  assertTriggerPreflight,
  triggerSourceFromContext,
} from '@/modules/resource-catalog/public/queries'
import { buildDynamicWorkflowGenerateSnapshot } from '../../domain/dynamicWorkflowOrchestrator'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { CHILD_LAUNCH_FAILURE } from '../drive/taskDriveCoordinatorFactory'
import type {
  ChildExecutionLaunchOperations,
  ChildWorkflowLaunchRequest,
  ChildWorkgroupLaunchRequest,
} from '../ports/childExecutionLaunchOperations'
import type {
  ChildExecutionLaunchDependencies,
  TaskLaunchParentRow,
  TaskLaunchParentRunRow,
  TaskLaunchSession,
} from '../ports/taskLaunchSession'
import { childLaunchAdmissionIssue } from '../../domain/childLaunchAdmission'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  buildWorkgroupHostSnapshot,
  buildWorkgroupRuntimeConfig,
} from '../../domain/workgroupRuntimeConfig'

interface ChildLaunchSubject {
  readonly subject: Extract<TaskSubject, { kind: 'workflow' | 'workgroup' }>
  readonly workflowVersion: number
  readonly workflowSnapshotJson: string
  readonly workgroup: null | Readonly<{
    id: string
    config: WorkgroupRuntimeConfig
    dynamic: boolean
  }>
}

type ChildLaunchRequest = ChildWorkflowLaunchRequest | ChildWorkgroupLaunchRequest

function prepareWorkflowSubject(request: ChildWorkflowLaunchRequest): Readonly<{
  task: TaskStartOptions
  subject: ChildLaunchSubject
  collaborators: readonly string[]
}> {
  const task = request.payload
  if (task.workflowId !== request.workflowId) {
    // RFC-359 W8-A: one code for "the ref and the payload disagree" across every
    // launch kind — the executor facade and the PostgreSQL route launch already
    // speak it, so the child mint no longer invents a private synonym.
    throw new ValidationError(
      'execution-ref-mismatch',
      `ref targets workflow '${request.workflowId}' but payload.workflowId is '${task.workflowId}'`,
    )
  }
  // RFC-359 W8-A: the frozen child definition is migrated to the latest schema
  // and every launch gate below evaluates THAT definition — byte-identical to
  // the legacy engine's `effectiveDefinition` handling (services/task.ts). A
  // snapshot frozen under an older schema is not a 500; an unreadable one is
  // the established `workflow-call-ref-missing`.
  let definition: WorkflowDefinition
  try {
    const parsed = WorkflowDefinitionSchema.safeParse(JSON.parse(request.frozenSnapshotJson))
    if (!parsed.success) throw new Error('schema')
    definition = migrateWorkflowDefinitionToLatest(parsed.data)
  } catch {
    throw new ValidationError(
      'workflow-call-ref-missing',
      `frozen child definition for workflow '${request.workflowId}' is unreadable`,
    )
  }
  assertTriggerPreflight({
    root: definition,
    closureJson: request.refClosureJson,
    source: triggerSourceFromContext(request.runtime.triggerContext),
  })
  // RFC-359 W8-A: a child's inputs were wired by the call node's ports, but the
  // frozen definition still declares which of them are required. Skipping this
  // let a missing required input execute as an empty string on PostgreSQL while
  // the legacy engine refused the same launch.
  assertWorkflowLaunchInputs(definition.inputs, task.inputs)
  return {
    task,
    subject: {
      subject: { kind: 'workflow', sourceId: request.workflowId },
      workflowVersion: request.frozenWorkflowVersion,
      workflowSnapshotJson: request.frozenSnapshotJson,
      workgroup: null,
    },
    collaborators: task.collaboratorUserIds ?? [],
  }
}

async function prepareWorkgroupSubject(
  dependencies: ChildExecutionLaunchDependencies,
  request: ChildWorkgroupLaunchRequest,
): Promise<
  Readonly<{
    task: TaskStartOptions
    subject: ChildLaunchSubject
    collaborators: readonly string[]
  }>
> {
  const group = parseFrozenWorkgroupGroup(request.frozenGroup.group)
  if (group.id !== request.frozenGroup.id || group.version !== request.frozenGroup.version) {
    throw new ValidationError(
      'workgroup-frozen-identity-mismatch',
      'frozen workgroup identity does not match its closure envelope',
    )
  }
  const config = buildWorkgroupRuntimeConfig(group, request.goal)
  const agents = config.members.filter((member) => member.memberType === 'agent')
  const reasons: string[] = []
  if (agents.length === 0) reasons.push('no-agent-member')
  if (
    config.mode === 'leader_worker' &&
    !config.members.some((member) => member.id === config.leaderMemberId)
  ) {
    reasons.push('leader-missing')
  }
  if (reasons.length > 0) {
    throw new ValidationError('workgroup-not-ready', 'workgroup is not launch-ready', { reasons })
  }
  const agentIds = agents.flatMap((member) =>
    typeof member.agentId === 'string' && member.agentId.length > 0 ? [member.agentId] : [],
  )
  const existing = new Set(
    await dependencies.workgroup.loadExistingAgentIds([...new Set(agentIds)]),
  )
  const missing = agents.filter(
    (member) => typeof member.agentId !== 'string' || !existing.has(member.agentId),
  )
  if (missing.length > 0 || agentIds.length !== agents.length) {
    throw new ValidationError('workgroup-not-ready', 'workgroup is not launch-ready', {
      reasons: ['agent-missing'],
      missingAgentNames: [...new Set(missing.map((member) => member.displayName))],
    })
  }
  await dependencies.workgroup.integrity.assertUsable({ rootAgentIds: agentIds })

  const humanIds = config.members.flatMap((member) =>
    member.memberType === 'human' && typeof member.userId === 'string' && member.userId.length > 0
      ? [member.userId]
      : [],
  )
  const collaborators = [...new Set([...request.collaboratorUserIds, ...humanIds])]
  const dynamic = config.mode === 'dynamic_workflow'
  const snapshot = dynamic
    ? WorkflowDefinitionSchema.parse(buildDynamicWorkflowGenerateSnapshot())
    : buildWorkgroupHostSnapshot(config)
  const task: TaskStartOptions = {
    name: request.name,
    inputs: {},
    ...(collaborators.length === 0 ? {} : { collaboratorUserIds: collaborators }),
    ...(request.maxDurationMs === undefined ? {} : { maxDurationMs: request.maxDurationMs }),
    ...(request.maxTotalTokens === undefined ? {} : { maxTotalTokens: request.maxTotalTokens }),
    autoCommitPush: false,
  }
  return {
    task,
    subject: {
      subject: { kind: 'workgroup', sourceId: group.id },
      workflowVersion: 1,
      workflowSnapshotJson: JSON.stringify(snapshot),
      workgroup: { id: group.id, config, dynamic },
    },
    collaborators,
  }
}

async function activeCollaborators(
  session: TaskLaunchSession,
  ownerUserId: string | null,
  collaboratorUserIds: readonly string[],
): Promise<readonly string[]> {
  // Legacy/system-owned parents do not acquire user membership by launching a
  // child. This is the same ownership rule as the provider-neutral root mint.
  if (ownerUserId === null) return []
  const requested = [
    ...new Set([ownerUserId, ...collaboratorUserIds.filter((userId) => userId !== ownerUserId)]),
  ]
  if (requested.length === 0) return []
  // RFC-658: identity-access's account status read, in the mint transaction.
  const active = new Set(await session.activeUserIds(requested))
  const missing = requested.find((userId) => !active.has(userId))
  if (missing !== undefined) {
    throw new ValidationError('invalid-collaborator', `referenced user '${missing}' is not active`)
  }
  return requested
}

/**
 * RFC-359 W8-A: the parent admission judgement itself now lives in
 * `domain/childLaunchAdmission.ts` and is shared with the legacy engine, so a
 * gate can never again exist on one provider only. The launch still owns
 * WHERE it runs — inside the serializable mint transaction, on rows read there.
 */
function assertParentAdmission(
  request: ChildLaunchRequest,
  parent: TaskLaunchParentRow,
  parentRun: TaskLaunchParentRunRow,
): void {
  const issue = childLaunchAdmissionIssue(parent, parentRun, {
    parentNodeRunId: request.parentNodeRunId,
    childTaskId: request.materializedSpace.taskId,
    invocationDepth: request.invocationDepth,
    launchActorUserId: request.actor.user.id,
  })
  if (issue !== null) throw new ConflictError(issue.code, issue.message)
}

async function launchPreparedChild(
  dependencies: ChildExecutionLaunchDependencies,
  request: ChildLaunchRequest,
  prepared: Readonly<{
    task: TaskStartOptions
    subject: ChildLaunchSubject
    collaborators: readonly string[]
  }>,
): Promise<void> {
  const space = request.materializedSpace
  if (
    space.spaceKind !== 'inherited' ||
    space.earlyError !== null ||
    space.repos.length === 0 ||
    space.cleanup.taskId !== space.taskId
  ) {
    throw new ValidationError(
      'child-materialized-space-invalid',
      'child execution requires an exact inherited workspace lease',
    )
  }
  const taskId = space.taskId
  const intentId = (dependencies.id ?? ulid)()
  const occurredAt = (dependencies.now ?? Date.now)()
  const primary = space.repos[0]
  if (primary === undefined) throw new Error('child-materialized-space-missing-primary-repo')

  const eventRef = await dependencies.transactions.serializable(async (session) => {
    const ancestorIds: string[] = []
    let cursor: string | null = request.parentTaskId
    for (let depth = 0; cursor !== null && depth < 64; depth += 1) {
      const ancestor: { id: string; parentTaskId: string | null } | undefined = (
        await session.ancestorLink(cursor)
      )[0]
      if (!ancestor || ancestorIds.includes(ancestor.id)) break
      ancestorIds.push(ancestor.id)
      cursor = ancestor.parentTaskId
    }
    await session.lockTaskAggregateRoots(ancestorIds)
    const parent = (await session.parent(request.parentTaskId))[0]
    if (parent === undefined) {
      throw new NotFoundError(
        'parent-task-not-found',
        `parent task '${request.parentTaskId}' was not found`,
      )
    }
    const parentRun = (await session.parentRun(request.parentNodeRunId))[0]
    if (parentRun === undefined) {
      throw new NotFoundError(
        'parent-node-run-not-found',
        `parent node_run '${request.parentNodeRunId}' was not found`,
      )
    }
    assertParentAdmission(request, parent, parentRun)
    if ((parent.gitUserName === null) !== (parent.gitUserEmail === null)) {
      throw new ConflictError(
        'git-identity-snapshot-invalid',
        `parent task '${parent.id}' has an incomplete Git identity snapshot`,
      )
    }
    if (prepared.subject.subject.kind === 'workflow') {
      if (definitionHost(prepared.subject.subject.sourceId) !== null) {
        throw new NotFoundError(
          'workflow-not-found',
          `workflow '${prepared.subject.subject.sourceId}' not found`,
        )
      }
      const anchor = (
        await session
          .workflowAnchors([prepared.subject.subject.sourceId])
          .then((rows) => rows.map((row) => ({ id: row.id })))
      )[0]
      if (anchor === undefined) {
        throw new NotFoundError(
          'workflow-not-found',
          `workflow anchor '${prepared.subject.subject.sourceId}' was not found`,
        )
      }
    }

    const members = await activeCollaborators(session, parent.ownerUserId, prepared.collaborators)
    const sourceTermination =
      parent.sourceTerminationBinding === null || parent.sourceTerminationLaunchRev === null
        ? null
        : {
            binding: parent.sourceTerminationBinding,
            launchRevision: parent.sourceTerminationLaunchRev,
            fence: parent.sourceTerminationFence,
            effectRevision: parent.sourceTerminationEffectRev,
          }
    const continuationSlotKey =
      parentRun.continuationSlotKey ?? `legacy-call:${request.parentNodeRunId}`
    const branch = space.branch === '' ? taskBranch(taskId) : space.branch

    await session.admitTransferredWorkspace({
      kind: 'call',
      taskId,
      worktreePath: space.worktreePath,
      baseCommit: space.baseCommit,
      ownerRef: request.parentNodeRunId,
    })
    const { executionLineageId, lineageSlotPathJson } = await session.createTask({
      subject: prepared.subject.subject,
      core: {
        id: taskId,
        name: prepared.task.name,
        status: 'pending',
        startedAt: occurredAt,
        finishedAt: null,
        errorSummary: null,
        errorMessage: null,
        ownerUserId: parent.ownerUserId,
        catalogVisibility: parent.catalogVisibility,
        executionPurpose: parent.executionPurpose ?? 'production',
        parentTaskId: request.parentTaskId,
        parentNodeRunId: request.parentNodeRunId,
        invocationDepth: request.invocationDepth,
        branchStartedAt: occurredAt,
      },
      definition: {
        definitionOrigin: prepared.subject.subject.kind === 'workgroup' ? 'platform' : 'authored',
        workflowSnapshot: prepared.subject.workflowSnapshotJson,
        workflowVersion: prepared.subject.workflowVersion,
        inputs: JSON.stringify(prepared.task.inputs),
        maxDurationMs: prepared.task.maxDurationMs ?? null,
        maxTotalTokens: prepared.task.maxTotalTokens ?? null,
        workgroupConfigJson:
          prepared.subject.workgroup === null
            ? null
            : JSON.stringify(prepared.subject.workgroup.config),
        refClosureJson: 'refClosureJson' in request ? request.refClosureJson : null,
      },
      launchContext: {
        // RFC-359 AC-1（plan §5hn 批次二 ⑤，**合一照出的缺陷**）：触发上下文取**请求上带来的
        // 运行期那一份**，不是父行那一列。
        //
        // 两者不是同一个东西：父行存的是**落库时**的触发上下文，而调度器在运行期会把触发
        // 定义解析出来的 `contract`（`namespace` / `definitionRef` / `availableFields`）补上去
        //（`buildChildRuntime(state)` 交下来的就是补过的那一份）。照抄父行那一列，
        // 子任务的触发上下文就**丢掉整个 `contract` 块**——子 agent 的 prompt 里
        // `{{event_type}}` 这类字段随之展不开。
        //
        // 合并前这条只在 SQLite 那侧成立（`services/task.ts` 写的是 `deps.triggerContext`），
        // **PostgreSQL 一直在抄父行**；`rfc243-call-workflow` 的「child task atomically inherits
        // nested context」一合上来就红了。按强侧抬齐：父行没有触发上下文时两侧同为 null
        //（`state.triggerContext` 本来就派生自父行），有则取补过 `contract` 的那一份。
        triggerContextJson:
          request.runtime.triggerContext === undefined
            ? parent.triggerContextJson
            : JSON.stringify(request.runtime.triggerContext),
        sourceTerminationBinding: sourceTermination?.binding ?? null,
        sourceTerminationLaunchRev: sourceTermination?.launchRevision ?? null,
        sourceTerminationFence: sourceTermination?.fence ?? null,
        sourceTerminationEffectRev: sourceTermination?.effectRevision ?? null,
      },
      workspace: {
        repoPath: primary.repoPath,
        repoUrl: primary.repoUrl === null ? null : redactGitUrl(primary.repoUrl),
        cachedRepoId: primary.cachedRepoId,
        repoGroupId: parent.repoGroupId,
        repoGroupName: parent.repoGroupName,
        worktreePath: space.worktreePath,
        baseBranch: primary.baseBranch,
        branch,
        baseCommit: primary.baseCommit,
        gitUserName: parent.gitUserName,
        gitUserEmail: parent.gitUserEmail,
        workingBranch: null,
        autoCommitPush: false,
        spaceKind: 'inherited',
      },
      launch: {
        kind: 'child',
        parent,
        parentNodeRunId: request.parentNodeRunId,
        continuationSlotKey: parentRun.continuationSlotKey,
        parentRunLineageSlotPathJson: parentRun.lineageSlotPathJson,
      },
      repos: space.repos.map((repo) =>
        decodeTaskRepositoryMount({ ...repo, workingBranch: null, readonlyDirtyCount: null }),
      ),
      nodePaths: space.nodePaths,
    })
    if (members.length > 0) {
      if (parent.ownerUserId === null) {
        throw new ConflictError(
          'child-collaborator-owner-missing',
          `parent task '${parent.id}' cannot stamp child collaborators without an owner`,
        )
      }
      const ownerUserId = parent.ownerUserId
      await session.seedMembers(
        members.map((userId) => {
          const role: 'owner' | 'collaborator' = userId === ownerUserId ? 'owner' : 'collaborator'
          return {
            taskId,
            userId,
            role,
            addedBy: ownerUserId,
            addedAt: occurredAt,
          }
        }),
      )
    }
    await session.insertLaunchIntent({
      id: intentId,
      taskId,
      kind: 'launch',
      state: 'pending',
      source: 'internal',
      requestHash: sha256Hex(
        JSON.stringify({
          kind: 'launch',
          taskId,
          workflowId: definitionAnchorId(prepared.subject.subject),
          workflowVersion: prepared.subject.workflowVersion,
          continuationSlotKey,
          operationGeneration: parentRun.operationGeneration,
        }),
      ),
      payloadJson: JSON.stringify({
        v: 1,
        workflowId: definitionAnchorId(prepared.subject.subject),
      }),
      executionLineageId,
      continuationSlotKey,
      slotPathJson: lineageSlotPathJson,
      operationGeneration: parentRun.operationGeneration,
      expectedTaskRevision: 1,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    })
    if (prepared.subject.workgroup !== null) {
      await session.resetWorkgroupGate(taskId, {
        gateStatus: 'idle',
        dwStateJson: prepared.subject.workgroup.dynamic ? JSON.stringify(initialDwState()) : null,
        updatedAt: occurredAt,
      })
    }

    for (const ancestorId of [...ancestorIds].sort()) {
      await session.advanceBranchStartedAt(ancestorId, occurredAt)
    }
    return await session.appendTaskCreated({
      taskId,
      status: 'pending',
      errorSummary: null,
      occurredAt,
    })
  })

  space.cleanup.state = 'committed'
  await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])
  await dependencies.coordinatorFactory
    .coordinatorFor({
      runConfig: { kind: 'inherit-parent', parent: request.runtime.runConfig },
      failure: CHILD_LAUNCH_FAILURE,
      engine: request.schedulerDriver,
    })
    .submit({
      taskId,
      intentId,
      completionMode: 'background',
    })
}

/** Provider-neutral child task mint and drive boundary. */
export function createChildExecutionLaunchOperations(
  dependencies: ChildExecutionLaunchDependencies,
): ChildExecutionLaunchOperations {
  return Object.freeze({
    async launchWorkflow(request: ChildWorkflowLaunchRequest) {
      await launchPreparedChild(dependencies, request, prepareWorkflowSubject(request))
    },
    async launchWorkgroup(request: ChildWorkgroupLaunchRequest) {
      await launchPreparedChild(
        dependencies,
        request,
        await prepareWorkgroupSubject(dependencies, request),
      )
    },
  })
}
