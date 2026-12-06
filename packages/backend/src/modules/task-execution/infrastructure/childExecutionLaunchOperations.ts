import {
  assertWorkflowLaunchInputs,
  parseFrozenWorkgroupGroup,
} from '@/modules/resource-catalog/public/queries'
import type { WorkflowExecutionQueriesFactory } from './executionResourceReads'
import { lockTaskAggregateRoots } from './taskDefinitionWriteParticipant'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import {
  WORKFLOW_SCHEMA_VERSION,
  WorkflowDefinitionSchema,
  buildClarifyEdges,
  initialDwState,
  migrateWorkflowDefinitionToLatest,
  redactGitUrl,
  type TaskCatalogVisibility,
  type TaskLaunchOrigin,
  type TaskStartOptions,
  type WorkflowDefinition,
  type WorkgroupRuntimeConfig,
  WORKGROUP_TURN_CLARIFY_NODE_ID as WG_CLARIFY_NODE_ID,
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID,
} from '@agent-workflow/shared'
import { eq, sql } from 'drizzle-orm'
import { ulid } from 'ulid'
import { definitionAnchorId, definitionHost, type TaskSubject } from '../domain/taskSubject'
import { createTaskCreationParticipantInTx } from './taskCreationParticipant'
import { decodeTaskRepositoryMount } from './taskRepositoryCodec'
import { taskReadColumns } from './taskRepositorySql'
import { admitTransferredWorkspace } from './transferredWorkspaceAdmission'

import type { AgentLaunchResourceIntegrityParticipant } from '@/modules/resource-catalog/public/participants'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  assertTriggerPreflight,
  triggerSourceFromContext,
} from '@/modules/resource-catalog/public/queries'
import { buildDynamicWorkflowGenerateSnapshot } from '../domain/dynamicWorkflowOrchestrator'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import {
  CHILD_LAUNCH_FAILURE,
  type TaskDriveCoordinatorFactory,
} from '../application/drive/taskDriveCoordinatorFactory'
import type {
  ChildExecutionLaunchOperations,
  ChildWorkflowLaunchRequest,
  ChildWorkgroupLaunchRequest,
} from '../application/ports/childExecutionLaunchOperations'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type {
  TaskActiveUserReadsFactory,
  TaskMemberAdmissionPorts,
} from '../application/ports/taskMemberAdmission'
import { childLaunchAdmissionIssue } from '../domain/childLaunchAdmission'
import { sha256Hex } from '../domain/digest'
import { appendTaskCreatedCommittedEvent } from './taskLifecycleCommittedEvents'
import {
  withSerializableTaskExecution,
  type TaskExecutionTransaction,
} from './taskLifecycleTransaction'
import { buildWorkgroupRuntimeConfig } from '../domain/workgroupRuntimeConfig'

export interface ChildWorkgroupLaunchResources {
  loadExistingAgentIds(agentIds: readonly string[]): Promise<readonly string[]>
  readonly integrity: AgentLaunchResourceIntegrityParticipant
}

export interface ChildExecutionLaunchDependencies {
  /**
   * RFC-359 AC-1（plan §5hn 批次二 ⑤）：**中立句柄**——两个引擎共用这台子任务铸造机。
   * 体内唯一与引擎相关的一处是 `engineOf(tx).greatest(...)`（能力矩阵按引擎渲染），
   * 事务走的已经是中立的 `withSerializableTaskExecution`。
   */
  readonly db: PersistenceDb
  /**
   * RFC-568: Resource Catalog's workflow read factory — the child's workflow anchor is checked inside the launch
   * transaction, so the call site passes that transaction handle (bootstrap hands the factory over).
   */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly persistence: TaskExecutionPersistence
  /** RFC-386: the session factory owns the provider lifecycle and live configuration. */
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly workgroup: ChildWorkgroupLaunchResources
  /**
   * RFC-658: identity-access's active-user read and collaboration's member rows, both bound to the mint transaction
   * (bootstrap hands the owners' factories over).
   */
  readonly memberAdmission: TaskMemberAdmissionPorts
  readonly id?: () => string
  readonly now?: () => number
}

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

interface ParentLaunchSnapshot {
  readonly id: string
  readonly status: string
  readonly ownerUserId: string | null
  readonly launchOrigin: TaskLaunchOrigin
  readonly catalogVisibility: TaskCatalogVisibility
  readonly rootTaskId: string | null
  readonly executionLineageId: string | null
  readonly lineageSlotPathJson: string | null
  readonly invocationDepth: number
  readonly triggerContextJson: string | null
  readonly sourceTerminationBinding: string | null
  readonly sourceTerminationLaunchRev: number | null
  readonly sourceTerminationFence: 'closed' | 'merged' | null
  readonly sourceTerminationEffectRev: number | null
  readonly gitUserName: string | null
  readonly gitUserEmail: string | null
  readonly repoGroupId: string | null
  readonly repoGroupName: string | null
}

interface ParentRunSnapshot {
  readonly taskId: string
  readonly status: string
  readonly childTaskId: string | null
  readonly continuationSlotKey: string | null
  readonly lineageSlotPathJson: string | null
  readonly operationGeneration: number
}

function buildWorkgroupHostSnapshot(config: WorkgroupRuntimeConfig): WorkflowDefinition {
  const leader = config.members.find((member) => member.id === config.leaderMemberId)
  const firstAgent = config.members.find((member) => member.memberType === 'agent')
  const leaderAgentName = leader?.agentName ?? firstAgent?.agentName ?? 'workgroup-member'
  const memberAgentName = firstAgent?.agentName ?? 'workgroup-member'
  return WorkflowDefinitionSchema.parse({
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [],
    nodes: [
      { id: WG_LEADER_NODE_ID, kind: 'agent-single', agentName: leaderAgentName },
      { id: WG_MEMBER_NODE_ID, kind: 'agent-single', agentName: memberAgentName },
      { id: WG_CLARIFY_NODE_ID, kind: 'clarify', sessionMode: 'isolated' },
    ],
    edges: [
      ...buildClarifyEdges(WG_LEADER_NODE_ID, WG_CLARIFY_NODE_ID),
      ...buildClarifyEdges(WG_MEMBER_NODE_ID, WG_CLARIFY_NODE_ID),
    ],
  })
}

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
  tx: TaskExecutionTransaction,
  activeUsers: TaskActiveUserReadsFactory,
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
  const active = new Set(await activeUsers(tx).activeUserIds(requested))
  const missing = requested.find((userId) => !active.has(userId))
  if (missing !== undefined) {
    throw new ValidationError('invalid-collaborator', `referenced user '${missing}' is not active`)
  }
  return requested
}

/**
 * RFC-359 W8-A: the parent admission judgement itself now lives in
 * `domain/childLaunchAdmission.ts` and is shared with the legacy engine, so a
 * gate can never again exist on one provider only. This adapter still owns
 * WHERE it runs — inside the serializable mint transaction, on rows read there.
 */
function assertParentAdmission(
  request: ChildLaunchRequest,
  parent: ParentLaunchSnapshot,
  parentRun: ParentRunSnapshot,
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

  const eventRef = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    const { taskExecutionIntents } = tablesOf(tx)
    const { nodeRuns } = tablesOf(tx)
    const { tasks, workgroupTaskState } = tablesOf(tx)
    const ancestorIds: string[] = []
    let cursor: string | null = request.parentTaskId
    for (let depth = 0; cursor !== null && depth < 64; depth += 1) {
      const ancestor: { id: string; parentTaskId: string | null } | undefined = (
        await tx
          .select({ id: tasks.id, parentTaskId: tasks.parentTaskId })
          .from(tasks)
          .where(eq(tasks.id, cursor))
          .limit(1)
      )[0]
      if (!ancestor || ancestorIds.includes(ancestor.id)) break
      ancestorIds.push(ancestor.id)
      cursor = ancestor.parentTaskId
    }
    await lockTaskAggregateRoots(tx, ancestorIds)
    const parent = (
      await tx
        .select({
          id: tasks.id,
          status: tasks.status,
          ownerUserId: tasks.ownerUserId,
          launchOrigin: taskReadColumns(tx).launchOrigin,
          catalogVisibility: tasks.catalogVisibility,
          rootTaskId: tasks.rootTaskId,
          executionLineageId: taskReadColumns(tx).executionLineageId,
          lineageSlotPathJson: taskReadColumns(tx).lineageSlotPathJson,
          invocationDepth: tasks.invocationDepth,
          triggerContextJson: taskReadColumns(tx).triggerContextJson,
          sourceTerminationBinding: taskReadColumns(tx).sourceTerminationBinding,
          sourceTerminationLaunchRev: taskReadColumns(tx).sourceTerminationLaunchRev,
          sourceTerminationFence: tasks.sourceTerminationFence,
          sourceTerminationEffectRev: tasks.sourceTerminationEffectRev,
          gitUserName: taskReadColumns(tx).gitUserName,
          gitUserEmail: taskReadColumns(tx).gitUserEmail,
          repoGroupId: taskReadColumns(tx).repoGroupId,
          repoGroupName: taskReadColumns(tx).repoGroupName,
        })
        .from(tasks)
        .where(eq(tasks.id, request.parentTaskId))
        .limit(1)
    )[0]
    if (parent === undefined) {
      throw new NotFoundError(
        'parent-task-not-found',
        `parent task '${request.parentTaskId}' was not found`,
      )
    }
    const parentRun = (
      await tx
        .select({
          taskId: nodeRuns.taskId,
          status: nodeRuns.status,
          childTaskId: nodeRuns.childTaskId,
          continuationSlotKey: nodeRuns.continuationSlotKey,
          lineageSlotPathJson: nodeRuns.lineageSlotPathJson,
          operationGeneration: nodeRuns.operationGeneration,
        })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, request.parentNodeRunId))
        .limit(1)
    )[0]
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
        await dependencies
          .createWorkflowExecutionQueries(tx)
          .summaries([prepared.subject.subject.sourceId])
          .then((rows) => rows.map((row) => ({ id: row.id })))
      )[0]
      if (anchor === undefined) {
        throw new NotFoundError(
          'workflow-not-found',
          `workflow anchor '${prepared.subject.subject.sourceId}' was not found`,
        )
      }
    }

    const members = await activeCollaborators(
      tx,
      dependencies.memberAdmission.activeUsers,
      parent.ownerUserId,
      prepared.collaborators,
    )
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
    const branch = space.branch === '' ? `agent-workflow/${taskId}` : space.branch

    await admitTransferredWorkspace(tx, {
      kind: 'call',
      taskId,
      worktreePath: space.worktreePath,
      baseCommit: space.baseCommit,
      ownerRef: request.parentNodeRunId,
    })
    const { executionLineageId, lineageSlotPathJson } = await createTaskCreationParticipantInTx(
      tx,
    ).create({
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
      await dependencies.memberAdmission.seedMembers(tx).seed(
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
    await insertOne(tx, taskExecutionIntents, {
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
      await tx
        .update(workgroupTaskState)
        .set({
          gateStatus: 'idle',
          dwStateJson: prepared.subject.workgroup.dynamic ? JSON.stringify(initialDwState()) : null,
          updatedAt: occurredAt,
        })
        .where(eq(workgroupTaskState.taskId, taskId))
    }

    for (const ancestorId of [...ancestorIds].sort()) {
      await tx
        .update(tasks)
        .set({
          // RFC-359 W11：「只前进不后退」的回填走能力矩阵——PG 渲染 `greatest(a, b)`，
          // SQLite 渲染两参数标量 `max(a, b)`。可空侧必须自己 COALESCE：SQLite 的多参数
          // max 对 NULL 传染（任一参数 NULL ⇒ 结果 NULL），PG 的 GREATEST 忽略 NULL，
          // 这一格分歧矩阵没有抹平（`rfc359-w11-dialect-ledger-conformance` 双引擎钉死）。
          branchStartedAt: engineOf(tx).greatest(
            sql`coalesce(${tasks.branchStartedAt}, 0)`,
            sql`${occurredAt}`,
          ),
        })
        .where(eq(tasks.id, ancestorId))
    }
    return await appendTaskCreatedCommittedEvent(tx, {
      taskId,
      status: 'pending',
      errorSummary: null,
      occurredAt,
    })
  })

  space.cleanup.state = 'committed'
  await publishCommittedEventsAfterCommit(dependencies.db, eventRef === null ? [] : [eventRef])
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
