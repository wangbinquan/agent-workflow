// RFC-682 (RFC-294 S15 batch 4b) — the task route read use cases, moved from `infrastructure/taskRouteOperations.ts`
// (HEAD 48971783) with their bodies unchanged except that each statement became a call of the read port
// (`application/ports/taskRouteReads.ts`, implemented verbatim in `infrastructure/taskRouteReads.ts`) and the review
// document versions a call of Collaboration's `TaskNodeRunClarifyNavPort`: the access gates and the member panel, the
// multipart launch (its parser injected), the node-run projection, the event / stdout run-owner gates, the diff and the
// built-in candidate workflow read. Every read-side error construction site of HEAD's file is here (RFC-662).
import {
  canonicalRepoKeysWire,
  CommitPushMetaSchema,
  NodeRunSchema,
  StartTaskSchema,
  clarifyNavKindForRoundStatus,
  isHumanReviewConclusion,
  isSingleRootRepository,
  rejectRetiredStartTaskKeys,
  selectCurrentReviewRound,
  type NodeRun,
  type Task,
  type TaskDiff,
  type TaskMembers,
} from '@agent-workflow/shared'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import {
  selectRepositoryWorkspaceReadQueries,
  type RepositoryWorkspaceReadQueries,
} from '@/modules/source-control/public/queries'
import { workspaceRefFromStored, type WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskNodeRunClarifyNavPort } from '../../composition/required-ports'
import type { TaskRouteOperations } from '../../public/commands'
import { branchTraceForTask } from '../branchTrace'
import type { TaskExecutionLaunchParticipant } from '../launch/taskExecutionLaunchParticipant'
import { requireNodeRunPromptOperations } from '../nodeRunPrompt'
import { parsePortValidationFailuresJson } from '../portOutputValidation'
import type { Actor } from '../ports/actor'
import type { NodeRunPromptOperations } from '../ports/nodeRunPromptContent'
import type { TaskCommandContext } from '../ports/taskCommandContext'
import type { TaskExecutionResourceAuthority } from '../ports/taskExecutionResourceSnapshots'
import type { TaskMembershipOperationsPort } from '../ports/taskMembershipOperations'
import type { TaskMemorySnapshotPort } from '../ports/taskMemorySnapshots'
import type { TaskRouteMultipartFilePart } from '../ports/subjectTaskLaunch'
import type { TaskRouteReads } from '../ports/taskRouteReads'
import { compareNodeRunsForTimeline, deriveReviewRoundTiming } from '../reviewRoundTiming'

const TASK_DIFF_MAX_BYTES = 1024 * 1024

/** RFC-682: the multipart launch's parser (`inbound/http/multipartLaunch`'s, injected by the composition). */
export type TaskRouteMultipartParser = (
  request: Parameters<TaskRouteOperations['launchMultipart']>[0],
) => Promise<Readonly<{ payloadJson: unknown; parts: readonly TaskRouteMultipartFilePart[] }>>

function parseJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

/**
 * RFC-359 W7（判据缺口账本 01a / 01b）—— 内置工作流只读锁要判的那一行。
 *
 * SQLite 侧 `assertManualExecutionAllowed` / `assertTaskSyncable` 都会
 * `assertNotBuiltin('workflow', workflow)`，PostgreSQL 侧两处都没有：同一个内置工作流在 PG
 * 部署上可被手动执行、可被 sync，在 SQLite 上是 403 `builtin-readonly`。判据只需要
 * `workflows.builtin`，而 `TaskExecutionWorkflowSnapshot` 不带这一列，所以按 SQLite 的
 * `getWorkflow` 同款直接读行；行不存在（工作流已删，RFC-285 软链）时回 null，调用方与
 * SQLite 一致地不拦。
 * RFC-682: the identities come through the read port (`workflowIdentities`, the read the task detail shares).
 */
export async function builtinCandidateWorkflow(
  reads: Pick<TaskRouteReads, 'workflowIdentities'>,
  workflowId: string,
): Promise<Readonly<{ builtin: boolean; version: number }> | null> {
  return (await reads.workflowIdentities([workflowId])).get(workflowId) ?? null
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 4 刀）—— 任务的**访问门 + 成员四件**，两个引擎共用一份。
 *
 * 合并前这一族在两侧是两套：SQLite 转给 `modules/collaboration/infrastructure/taskCollab.ts`
 * 的中立实现，PostgreSQL 在本文件里另写了一份内联的。对读之后取 `taskCollab` 那一份——
 * 它**严格更全**：RFC-324 的观察者只读文案（PG 那份统一回泛化的 `not-task-member`）、
 * 与评审写同一把任务 FIFO 锁（`withTaskReviewMutationLock`，PG 那份只锁聚合根事务，
 * 成员变更与评审写可以交错）、锁内重读任务行（路由读到的行可能已过期）、
 * 以及提交后的 WS 重校验 + 列表广播。聚合根锁本身两份都有（RFC-359 W9 实测的
 * 32 并发 22.9% 冲突那条），所以取它不丢 PostgreSQL 的并发性质。
 *
 * **存在性口径统一成「不存在即 404」**（原 PG 那一档）。合并前 SQLite 取不到行就**不判**、
 * 静默放行，靠路由随后自己 404——两侧最终 HTTP 状态相同，但方法层面的契约不同：
 * 一道对不存在的 id 说「行」的门，在别的调用方手里就是个谎。
 */
async function taskAccessRow(
  reads: Pick<TaskRouteReads, 'findTaskAccessRow'>,
  taskId: string,
): Promise<Readonly<{ id: string; ownerUserId: string | null }>> {
  const rows = await reads.findTaskAccessRow(taskId)
  const row = rows[0]
  if (row === undefined) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }
  return row
}

/** 可见性门：全读权限直接放行；否则不存在与不可见同形（都 404）。 */
export async function assertTaskVisibleProjection(
  reads: Pick<TaskRouteReads, 'findTaskAccessRow'>,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<void> {
  if (actor.permissions.has('tasks:read:all')) return
  const task = await taskAccessRow(reads, taskId)
  if (!(await membership.canViewTask(actor, task))) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }
}

/** 操作权门：owner / collaborator / bypass 放行，observer 拿 RFC-324 的只读文案。 */
export async function requireTaskOperatorProjection(
  reads: Pick<TaskRouteReads, 'findTaskAccessRow'>,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<void> {
  await membership.requireTaskOperator(actor, await taskAccessRow(reads, taskId))
}

/** 成员面板的读投影。 */
export async function taskMembersProjection(
  reads: Pick<TaskRouteReads, 'findTaskAccessRow'>,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<TaskMembers> {
  return await membership.getTaskMembers(actor, await taskAccessRow(reads, taskId))
}

/** 成员面板的全量替换。 */
export async function replaceTaskMembersProjection(
  reads: Pick<TaskRouteReads, 'findTaskAccessRow'>,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
  body: Parameters<TaskRouteOperations['replaceMembers']>[2],
): Promise<TaskMembers> {
  return await membership.updateTaskMembers(actor, await taskAccessRow(reads, taskId), body)
}

/**
 * RFC-359 AC-1（plan §5hn 批次二 ⑥）—— multipart `POST /api/tasks` 的**唯一编排**，两个引擎共用。
 *
 * 形参刻意收窄到它真正用的三格（库句柄、启动参与者、鉴权句柄工厂），而不是整个路由依赖束：
 * SQLite 的路由依赖是另一个类型，收窄之后两侧都交得起，不必为了共用而把类型硬凑成一个。
 * RFC-682: the multipart parser is injected (application takes no HTTP module) and the source task's visibility is the
 * read port's statement (RFC-676: it composes Collaboration's member task ids subquery).
 */
export interface TaskRouteMultipartLaunchDependencies {
  readonly parseMultipart: TaskRouteMultipartParser
  readonly reads: Pick<TaskRouteReads, 'canViewTask'>
  readonly launches: TaskExecutionLaunchParticipant
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
}

export async function launchMultipartTask(
  dependencies: TaskRouteMultipartLaunchDependencies,
  request: Parameters<TaskRouteMultipartParser>[0],
  actor: Actor,
  context: TaskCommandContext,
): Promise<Task> {
  const parsedMultipart = await dependencies.parseMultipart(request)
  const payload = parsedMultipart.payloadJson
  if (
    typeof payload === 'object' &&
    payload !== null &&
    Object.prototype.hasOwnProperty.call(payload, 'assignments')
  ) {
    throw new ValidationError(
      'assignments-removed',
      'RFC-099 removed per-node assignments; task members answer reviews/clarifications now',
    )
  }
  const retired = rejectRetiredStartTaskKeys(payload)
  if (retired !== null) {
    const clientOwnedGitIdentity = retired === 'gitUserName' || retired === 'gitUserEmail'
    throw new ValidationError(
      clientOwnedGitIdentity ? 'task-git-identity-client-owned' : 'start-task-path-retired',
      clientOwnedGitIdentity
        ? `RFC-320 derives Git commit identity from the task creator; remove '${retired}'`
        : `RFC-165 retired path-mode launches; remove '${retired}'`,
    )
  }
  const task = StartTaskSchema.safeParse(payload)
  if (!task.success) {
    throw new ValidationError('task-invalid', 'invalid task payload', {
      issues: task.error.issues,
    })
  }
  if (task.data.sourceTaskId !== undefined) {
    const visible = await dependencies.reads.canViewTask({
      subject: {
        userId: actor.user.id,
        canReadAllTasks: actor.permissions.has('tasks:read:all'),
      },
      taskId: task.data.sourceTaskId,
    })
    if (!visible) {
      throw new NotFoundError('task-not-found', `task ${task.data.sourceTaskId} not found`)
    }
  }
  // RFC-359 AC-1（plan §5hn 批次二 ⑥）：**两个引擎共用这一条 multipart 路**。
  //
  // 此前这里手拼了一遍「冻结快照 → 版本围栏 → 静态校验 → 启动输入契约 → 根内核」，
  // 而那正是启动参与者工作流臂**逐字在做**的事——同一件事的第二份写法，
  // 于是每补一道门就要记得补两处（批次二 ④ 的启动输入契约、批次二 ⑥ 的候选上下文，
  // 两次都是只补了一处才被基线照出来）。现在这条路只负责**解析 multipart 与路由级门**
  //（`assignments` / 退役键 / `sourceTaskId` 可见性），其余交给参与者。
  //
  // 上传分片只交 `parts`：上传声明与体积上限由参与者从**冻结快照** + `configPath` 派生。
  return await dependencies.launches.launch({
    actor,
    target: { kind: 'workflow', refId: task.data.workflowId, payload: task.data },
    invoker: { type: 'user', launchKind: 'direct-multipart' },
    resources: dependencies.resourceAuthorityFor(actor),
    uploads: { parts: parsedMultipart.parts },
    context,
  })
}

function commitPush(raw: string | null) {
  const value = parseJson(raw, null)
  const parsed = CommitPushMetaSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 1 刀）—— **任务 node-runs 投影的唯一实现**，两个引擎共用。
 *
 * 形参收窄到它真正用的那一格（库句柄），而不是整个路由依赖束：SQLite 的路由依赖是另一个类型，
 * 收窄之后两侧都交得起，不必为了共用而把类型硬凑成一个（与 `launchMultipartTask` 同一条判据）。
 *
 * 合并前的等价性由 `rfc359-w5hn-task-read-route-provider-parity` 作证：同一批
 * `node_runs` / `doc_versions` / `clarify_rounds` 播种下，两个引擎投影出的响应体逐字相同
 * （变异实证：把 PG 侧 `reviewNavKind = 'awaiting'` 改成 `null`，当场红）。
 */
export async function taskNodeRunsProjection(
  dependencies: Readonly<{
    /** RFC-682: the task detail, the run history and outputs, the branch trace reader and the content text. */
    reads: Pick<
      TaskRouteReads,
      'loadTask' | 'nodeRunHistory' | 'nodeRunOutputRows' | 'branchTraceReader' | 'outputText'
    >
    /** RFC-526: the deployment's prompt operations (required; the route operations give theirs). */
    nodeRunPrompts: NodeRunPromptOperations
    memorySnapshots: TaskMemorySnapshotPort
    /** RFC-682: Collaboration's review document versions and clarify round statuses of the task. */
    clarifyNav: TaskNodeRunClarifyNavPort
  }>,
  taskId: string,
) {
  const nodeRunPrompts = dependencies.nodeRunPrompts
  requireNodeRunPromptOperations(nodeRunPrompts)
  const task = await dependencies.reads.loadTask(taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  // RFC-682: each read starts where HEAD started it — the history and Collaboration's review document versions hand
  // back their pending calls / query, the clarify statuses run their async body (history → clarify → doc versions).
  const [runRows, versions, latestRoundByRun] = await Promise.all([
    dependencies.reads.nodeRunHistory(taskId),
    dependencies.clarifyNav.reviewDocumentVersions(taskId),
    dependencies.clarifyNav.latestRoundStatusByRun(taskId),
  ])
  const versionsByRun = new Map<string, (typeof versions)[number][]>()
  for (const version of versions) {
    const existing = versionsByRun.get(version.reviewNodeRunId)
    if (existing === undefined) versionsByRun.set(version.reviewNodeRunId, [version])
    else existing.push(version)
  }
  const runs: NodeRun[] = await Promise.all(
    runRows.map(async (row) => {
      const runVersions = versionsByRun.get(row.id) ?? []
      const timing = deriveReviewRoundTiming(row, runVersions)
      const currentRound = selectCurrentReviewRound(runVersions)
      let reviewNavKind: 'awaiting' | 'decided' | null = null
      if (currentRound !== null) {
        if (
          row.status === 'awaiting_review' &&
          currentRound.representative.decision === 'pending'
        ) {
          reviewNavKind = 'awaiting'
        } else if (isHumanReviewConclusion(currentRound.representative)) {
          reviewNavKind = 'decided'
        }
      }
      let clarifyNavKind = clarifyNavKindForRoundStatus(latestRoundByRun.get(row.id))
      if (
        clarifyNavKind === 'awaiting' &&
        (task.status === 'canceled' || task.status === 'failed')
      ) {
        clarifyNavKind = null
      }
      const display = {
        id: row.id,
        seq: row.seq,
        taskId: row.taskId,
        nodeId: row.nodeId,
        parentNodeRunId: row.parentNodeRunId,
        iteration: row.iteration,
        shardKey: row.shardKey,
        retryIndex: row.retryIndex,
        wgRound: row.wgRound ?? null,
        rerunCause: row.rerunCause ?? null,
        reviewIteration: row.reviewIteration,
        // RFC-354 — the frame (generation row + breadcrumb) for grouping / labels.
        containerRunId: row.containerRunId ?? null,
        scopePath: row.scopePath,
        status: row.status,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        pid: row.pid,
        exitCode: row.exitCode,
        errorMessage: row.errorMessage,
        failureCode: row.failureCode ?? null,
        childTaskId: row.childTaskId ?? null,
        supersededByReview: row.supersededByReview ?? null,
        rolledBack: row.rolledBack ?? null,
        promptText: await nodeRunPrompts.read(row),
        tokInput: row.tokInput,
        tokOutput: row.tokOutput,
        tokTotal: row.tokTotal,
        tokCacheCreate: row.tokCacheCreate,
        tokCacheRead: row.tokCacheRead,
        opencodeSessionId: row.opencodeSessionId,
        injectedMemories: dependencies.memorySnapshots.parseSnapshotJson(row.injectedMemoriesJson),
        portValidationFailures: parsePortValidationFailuresJson(row.portValidationFailuresJson),
        commitPush: commitPush(row.commitPushJson),
        reviewRoundStartedAt: timing?.roundStartedAt ?? null,
        reviewDecidedAt: timing?.decidedAt ?? null,
        reviewNavKind,
        clarifyNavKind,
      }
      return NodeRunSchema.parse(display)
    }),
  )
  // RFC-078 —— 评审行的时间线锚是它这一轮**内容**的时间，不是槽位首次打开时钉住的
  // `started_at`；没有这次重排，评审行会排在它所评审的产物**之前**。
  // RFC-395 II-pre：生产投影统一在这里按时间线排序，测试也直接覆盖这一条路径。
  runs.sort(compareNodeRunsForTimeline)
  const outputRows =
    runs.length === 0 ? [] : await dependencies.reads.nodeRunOutputRows(runs.map((run) => run.id))
  const branchTrace = await branchTraceForTask(dependencies.reads.branchTraceReader(), taskId)
  return {
    runs,
    outputs: await Promise.all(
      outputRows.map(async (row) => ({
        nodeRunId: row.nodeRunId,
        port: row.portName,
        value: await dependencies.reads.outputText(row),
        kind: row.kind,
        ...(row.active === false ? { active: false } : {}),
      })),
    ),
    ...(branchTrace === undefined ? {} : { branchTrace }),
  }
}

async function assertNodeRunOwner(
  reads: Pick<TaskRouteReads, 'findNodeRunOwner'>,
  taskId: string,
  nodeRunId: string,
): Promise<void> {
  const rows = await reads.findNodeRunOwner(nodeRunId)
  if (rows[0]?.taskId !== taskId) {
    throw new NotFoundError(
      'node-run-not-found',
      `node_run '${nodeRunId}' not found under task '${taskId}'`,
    )
  }
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 2 刀）—— node-run 事件分页，两个引擎共用同一份。
 * RFC-682: the run owner gate (404) here; the page itself (archive first, then the live rows) is the read port's.
 */
export async function nodeRunEventsProjection(
  dependencies: Readonly<{ reads: Pick<TaskRouteReads, 'findNodeRunOwner' | 'nodeRunEventsPage'> }>,
  taskId: string,
  nodeRunId: string,
  options: Readonly<{ since?: number; limit?: number }>,
) {
  await assertNodeRunOwner(dependencies.reads, taskId, nodeRunId)
  return await dependencies.reads.nodeRunEventsPage(taskId, nodeRunId, options)
}

/**
 * RFC-359 AC-1（同上，第 2 刀）—— node-run 的 stdout **尾巴**，两个引擎共用同一份。
 * RFC-682: the run owner gate (404) here; the tail (RFC-311 T13) is the read port's.
 */
export async function nodeRunStdoutProjection(
  dependencies: Readonly<{ reads: Pick<TaskRouteReads, 'findNodeRunOwner' | 'nodeRunStdoutTail'> }>,
  taskId: string,
  nodeRunId: string,
): Promise<string> {
  await assertNodeRunOwner(dependencies.reads, taskId, nodeRunId)
  return await dependencies.reads.nodeRunStdoutTail(taskId, nodeRunId)
}

/**
 * RFC-359 AC-1（同上，第 2 刀）—— 任务工作树的累计 diff，两个引擎共用同一份。
 *
 * 单根仓库（唯一成员挂根，前 RFC-066 的字节基线）：先查 base commit（缺 → 409），
 * 再查工作树（不是 git 工作树 → 410），然后回 `worktreeDiff` 的 1 MiB 封顶结果。
 * **检查次序不能调**：两门同时失败时必须先报 409——「任务在准备阶段就没成」是主因，
 * 工作树在不在是次要信息（`rfc359-w5hn-task-read-route-provider-parity` 专门钉了这一格）。
 *
 * 410 的文案**分两句说**：目录根本不存在 / 目录还在但已不是有效的 git 仓库（源仓被移动或
 * 删除，链接工作树的 gitdir 指针悬空）。这是两种完全不同的现场，用户要据此决定是重建工作树
 * 还是去找源仓。合并前 PostgreSQL 那一份把两种压成一句泛化的 `is unavailable`，SQLite 分得清
 * ——取 SQLite 这份，因为信息严格更多。
 *
 * 多仓（RFC-066 PR-B T12）：按 `repoIndex` 顺序逐仓对各自的 `base_commit` 出 diff，
 * 每段冠一行 `# === Repo: <挂载路径> ===`（RFC-248 D15 的规范 key，与结构化 diff 同源），
 * 空 diff 的仓不出头。只读成员不进任务 diff（RFC-248 D11）。坏分片（缺 base / 目录没了 /
 * 已不是 git 仓）逐个跳过，不为一个坏分片短掉整次调用；但**一个可用的都没有时报 409**，
 * 而不是回一个空 diff——「没东西可比」与「比过了没有改动」在用户面前是两件事。
 * 总预算同为 1 MiB，与单仓分支共用的 `worktreeDiff` 一样按字符串长度记账。
 */
export async function taskDiffProjection(
  dependencies: Readonly<{
    /** RFC-682: the task detail projection. */
    reads: Pick<TaskRouteReads, 'loadTask'>
    /** RFC-527: required (the route operations give theirs). */
    workspaceReads: RepositoryWorkspaceReadQueries
  }>,
  taskId: string,
): Promise<TaskDiff> {
  const task = await dependencies.reads.loadTask(taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const workspaceReads = selectRepositoryWorkspaceReadQueries(dependencies.workspaceReads)
  if (isSingleRootRepository(task.repos.map((repo) => repo.mountPath))) {
    if (task.baseCommit === null) {
      throw new DomainError(
        'task-no-base-commit',
        `task '${taskId}' has no base commit recorded; cannot compute diff`,
        'conflict',
      )
    }
    // `existsSync` 不够：工作树目录可以比它的源仓活得久（源仓被移动 / 删除），留下一个
    // git 解析不了的目录。在这里探一次，把 `git diff` 那份 600 行的 `--no-index` 用法转储
    // 换成一个干净的 410。RFC-726: the projection's stored reference, decoded once (an unbound task asks with `null`,
    // which each deployment answers as it answered the empty reference); the texts keep the projection's spelling.
    const workspace = workspaceRefFromStored(task.worktreePath)
    if (!(await workspaceReads.isGitWorkTree(workspace)) || workspace === null) {
      throw new DomainError(
        'task-worktree-missing',
        (await workspaceReads.exists(workspace))
          ? `worktree '${task.worktreePath}' is no longer a valid git repository (its source repo was moved or deleted); cannot compute diff`
          : `worktree '${task.worktreePath}' does not exist; cannot compute diff`,
        'gone',
      )
    }
    const result = await workspaceReads.worktreeDiff(workspace, task.baseCommit)
    return { ...result, baseCommit: task.baseCommit }
  }

  // 多仓：父工作树目录必须在（它是 runtime 子进程的 cwd）。
  if (!(await workspaceReads.exists(workspaceRefFromStored(task.worktreePath)))) {
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${task.worktreePath}' does not exist; cannot compute diff`,
      'gone',
    )
  }
  const candidates: { readonly repo: (typeof task.repos)[number]; readonly ref: WorkspaceRef }[] =
    []
  for (const repo of task.repos) {
    const ref = workspaceRefFromStored(repo.worktreePath)
    if (
      repo.baseCommit !== null &&
      repo.baseCommit !== '' &&
      (await workspaceReads.exists(ref)) &&
      ref !== null
    )
      candidates.push({ repo, ref })
  }
  const valid = await Promise.all(
    candidates.map((candidate) => workspaceReads.isGitWorkTree(candidate.ref)),
  )
  const usable = candidates.filter((_, index) => valid[index] === true)
  if (usable.length === 0) {
    throw new DomainError(
      'task-no-base-commit',
      `task '${taskId}' has no repo with a recorded base commit; cannot compute diff`,
      'conflict',
    )
  }
  const labels = canonicalRepoKeysWire(task.repos)
  const labelOf = new Map(task.repos.map((repo, index) => [repo, labels[index] ?? '.']))
  let diff = ''
  let truncated = false
  for (const { repo, ref } of usable) {
    if (repo.readonly === true) continue
    const value = await workspaceReads.gitDiffSnapshot(ref, repo.baseCommit as string)
    if (value === '') continue
    const header = `# === Repo: ${labelOf.get(repo) ?? '.'} ===\n`
    const remaining = TASK_DIFF_MAX_BYTES - diff.length
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (header.length >= remaining) {
      // 连表头都放不下——能写多少写多少然后收手。
      diff += header.slice(0, remaining)
      truncated = true
      break
    }
    diff += header
    const bodyBudget = TASK_DIFF_MAX_BYTES - diff.length
    if (value.length > bodyBudget) {
      diff += value.slice(0, bodyBudget)
      truncated = true
      break
    }
    diff += value
    if (!diff.endsWith('\n')) diff += '\n'
  }
  return { diff, baseCommit: null, truncated }
}
