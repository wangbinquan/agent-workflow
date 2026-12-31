// RFC-675 (RFC-294 S15 batch 2) — lifecycle repair's use cases: the options of an open alert (`repairOptions`), applying one
// (`applyRepair`: context → rule checks → preflight → apply → audit → resume → resolve → re-scan) and the automatic loop's
// binding (`automaticRepair`). Moved from `infrastructure/taskRouteRepairOperations.ts` with the order of every read,
// write and notice unchanged. The rules are in `domain/repairOptions.ts`; the alert / task / node-run / audit rows come
// through `TaskRepairStore`; status writes through `TaskExecutionPersistence`, review and clarify facts through
// Collaboration's repair ports, the review dispatch through `CollaborationRuntimeMechanics`.
import {
  REPAIR_OPTION_IDS,
  buildWorkflowScopeParentMap,
  isLifecycleAlertRule,
  isTerminalTaskStatus,
  ruleForOptionId,
  type LifecycleAlertRule,
  type RepairOption,
  type RepairOptionId,
  type RepairOptionsResponse,
  type RepairResponse,
  type TaskStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'

import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import {
  selectRepositoryWorkspaceReadQueries,
  type RepositoryWorkspaceReadQueries,
} from '@/modules/source-control/public/queries'
import {
  ACTIVITY_GATED_OPTIONS,
  NON_TERMINAL_TASKS,
  OPTION_DEFINITIONS,
  TERMINAL_NON_DONE,
  TERMINAL_NON_DONE_SET,
  available,
  detailString,
  detailStrings,
  isClarifyNode,
  isReviewNode,
  optionForPreflight,
  parseAlertDetail,
  parseDefinition,
  repairHintNodeRunId,
  unavailable,
  type Preflight,
  type RepairAction,
} from '../domain/repairOptions'
import { isTurnEngineTaskSubject, taskSubjectFromDefinition } from '../domain/taskSubject'
import {
  runLifecycleInvariants,
  type LifecycleAlertRow,
} from './lifecycleAlerts/lifecycleInvariants'
import { runStuckTaskDetector } from './lifecycleAlerts/stuckTaskDetector'
import type { Actor } from './ports/actor'
import type { CollaborationRuntimeMechanics } from './ports/collaborationRuntimeMechanics'
import type { TaskClarifyRepairPort, TaskReviewRepairPort } from './ports/collaborationRepair'
import type { TaskCommandContext } from './ports/taskCommandContext'
import type { TaskLifecycleAlertNotices } from './ports/taskDiagnostics'
import type { TaskExecutionPersistence } from './ports/taskExecutionPersistence'
import type { ActiveTaskExecutionParticipant } from './ports/taskExecutionRuntimeParticipants'
import type {
  RepairAuditRecord,
  RepairNodeRun,
  RepairTask,
  TaskRepairStore,
} from './ports/taskRepairStore'
import type { TaskLifecycleAutoRepairBinding } from './recovery/autoRepair'
import { createRunHistorySnapshot } from './runHistory'
import { taskCommandEventIdentity } from './taskCommandContext'
import type { TaskRouteOperations } from '../public/commands'

type RepairOperations = Pick<TaskRouteOperations, 'repairOptions' | 'applyRepair'>

export interface AutomaticTaskRepairOptions {
  readonly resume: Readonly<{ resume(taskId: string): Promise<void> }>
  /**
   * RFC-671: where an automatic repair reports alert changes — the application's lifecycle alert notices, the object the
   * diagnose / repair routes report through (it was two bootstrap callbacks that wrote the frames a second time).
   */
  readonly notices: TaskLifecycleAlertNotices
  readonly now?: () => number
}

export type TaskRepairOperations = RepairOperations & {
  automaticRepair(options: AutomaticTaskRepairOptions): TaskLifecycleAutoRepairBinding
}

interface RepairExecutionInput {
  readonly taskId: string
  readonly alertId: string
  readonly optionId: string
  readonly actorUserId: string | null
  /**
   * RFC-722: the route's command context (its events carry the ids, RFC-663's convention); `null` for the automatic
   * loop, which runs without a request — its events keep both ids null.
   */
  readonly context: TaskCommandContext | null
  readonly resume: (taskId: string) => Promise<void>
  readonly onAlert?: (row: LifecycleAlertRow, transition: 'new' | 'promoted') => void
  readonly onResolved?: (taskId: string) => void
  readonly now?: () => number
}

interface RepairExecutionResult {
  readonly response: RepairResponse
  /** Kept separately so each caller preserves its existing failure response. */
  readonly resumeError?: string
}

interface ParsedAlert {
  readonly id: string
  readonly taskId: string
  readonly rule: LifecycleAlertRule
  readonly severity: 'warning' | 'error'
  readonly detail: Readonly<Record<string, unknown>>
  readonly detectedAt: number
  readonly resolvedAt: number | null
}

interface RepairContext {
  readonly alert: ParsedAlert
  readonly task: RepairTask
  readonly definition: WorkflowDefinition | null
}

interface AppliedRepair {
  readonly before: Readonly<Record<string, unknown>>
  readonly after: Readonly<Record<string, unknown>>
  readonly resume: boolean
}

export interface TaskRepairDependencies {
  /** RFC-527: the deployment's workspace reads (required). */
  readonly workspaceReads: RepositoryWorkspaceReadQueries
  /** RFC-675: the alert, task, node-run and audit rows (the statements are in `infrastructure/taskRepairStore.ts`). */
  readonly store: TaskRepairStore
  /** The status CAS (`runtimeLifecycle.trySet`, `nodeRuns.set / transition`) and the re-scan's recovery operations. */
  readonly persistence: Pick<
    TaskExecutionPersistence,
    'runtimeLifecycle' | 'nodeRuns' | 'recoveryAdministration'
  >
  readonly activity: ActiveTaskExecutionParticipant
  /**
   * RFC-359 AC-1（第 8 刀）：复活类修复需要的**全部**就是这一句「以这个 actor 把这个任务拉起来」。
   * 此前这里要三样（`children` / `topology` / `resumeRuntimeFor`），而它们只在一处组合成这一句；
   * 现在是一个端口，由 `taskRoutes/taskRouteOperations.ts` 组合一次后交入。
   */
  readonly resumeTaskAs: (
    actor: Actor,
    taskId: string,
    /** RFC-722: the repair's context, so the resume it hands over to carries the request's ids (as retry / sync do). */
    context: TaskCommandContext | null,
  ) => Promise<void>
  readonly collaborationRuntime: CollaborationRuntimeMechanics
  readonly clarify: TaskClarifyRepairPort
  readonly review: TaskReviewRepairPort
  readonly appHome: string
  readonly now?: () => number
  readonly id?: () => string
}

/**
 * 「哪一行是卡住的、值得复活的那一行」。评审与澄清**判据不同**，不能共用一套分组：
 *
 * · **评审**（T1）按 `containerRunId|nodeId|iteration|reviewIteration` 分组，组内**任一行 done 就整组跳过**
 *   ——同一轮评审里只要有一行走到 done，这一轮就已经有结论了；包装器从头开始之前的身体里的结论不算。
 * · **澄清**（T2）按 **`nodeId` 分组**，只看**最新那一行**（max id）：RFC-074 PR-C 写死的
 *   「世代按 id 序、不按 clarifyIteration 归组」。旧世代 done 是**正常历史**——它不该把
 *   新世代那个卡住的轮次一起吞掉。曾经就是「任一 done 即跳组」把这条吞了
 *   （`lifecycle-repair-T2` 的「newer generation is stuck → resurrect the NEWER (max id)」
 *   用例照出了这处：gen0=done / gen1=interrupted 同属 iteration 0，被判成无候选）。
 */
async function latestCandidate(
  runs: readonly RepairNodeRun[],
  nodeIds: ReadonlySet<string>,
  grouping: 'review' | 'clarify',
): Promise<RepairNodeRun | null> {
  const groups = new Map<string, RepairNodeRun[]>()
  for (const run of runs) {
    if (!nodeIds.has(run.nodeId)) continue
    const key =
      grouping === 'review'
        ? `${run.containerRunId ?? ''}|${run.nodeId}|${run.iteration}|${run.reviewIteration}`
        : run.nodeId
    const group = groups.get(key) ?? []
    group.push(run)
    groups.set(key, group)
  }
  const selection = createRunHistorySnapshot(runs[0]?.taskId ?? '', runs)
  const taskId = runs[0]?.taskId ?? ''
  const candidates: RepairNodeRun[] = []
  for (const group of groups.values()) {
    const selected = (
      await selection.familyHistory(taskId, { runIds: group.map((run) => run.id) })
    ).at(-1)
    const latest = group.find((run) => run.id === selected?.id)!
    if (
      grouping === 'review' ? group.some((run) => run.status === 'done') : latest.status === 'done'
    )
      continue
    if (TERMINAL_NON_DONE_SET.has(latest.status)) candidates.push(latest)
  }
  const selected = (
    await selection.familyHistory(taskId, { runIds: candidates.map((run) => run.id) })
  ).at(-1)
  return candidates.find((run) => run.id === selected?.id) ?? null
}

async function loadAlert(
  store: TaskRepairStore,
  taskId: string,
  alertId: string,
): Promise<ParsedAlert> {
  const row = await store.findAlert(alertId)
  if (row === undefined) {
    throw new NotFoundError('alert-not-found', `lifecycle_alerts row ${alertId} not found`)
  }
  if (row.taskId !== taskId) {
    throw new NotFoundError(
      'alert-not-on-task',
      `lifecycle_alerts row ${alertId} belongs to task ${row.taskId}, not ${taskId}`,
    )
  }
  if (!isLifecycleAlertRule(row.rule)) {
    throw new ValidationError('unknown-lifecycle-alert-rule', `unknown alert rule '${row.rule}'`)
  }
  return {
    id: row.id,
    taskId: row.taskId,
    rule: row.rule,
    severity: row.severity === 'error' ? 'error' : 'warning',
    detail: parseAlertDetail(row.detail),
    detectedAt: row.detectedAt,
    resolvedAt: row.resolvedAt,
  }
}

async function loadTask(store: TaskRepairStore, taskId: string): Promise<RepairTask> {
  const row = await store.findTask(taskId)
  if (row === undefined) throw new NotFoundError('task-not-found', `task ${taskId} not found`)
  return row
}

function taskStatusPreflight(
  ctx: RepairContext,
  expected: TaskStatus,
  reason: string,
  action: RepairAction,
  ...steps: readonly string[]
): Preflight {
  return ctx.task.status === expected ? available(action, ...steps) : unavailable(reason)
}

async function reviewCandidate(
  dependencies: TaskRepairDependencies,
  ctx: RepairContext,
): Promise<RepairNodeRun | null> {
  if (ctx.definition === null) return null
  const ids = new Set(ctx.definition.nodes.filter(isReviewNode).map((node) => node.id))
  return latestCandidate(await dependencies.store.listNodeRuns(ctx.task.id), ids, 'review')
}

/**
 * RFC-193 §4.6 —— S1 是 scheduler 之外唯一的 `dispatchReviewNode` 生产调用方，
 * 传 `task.worktreePath` 会在 **wrapper 内的 review** 上复现该 RFC 的原始断链。
 * 按 wrapper run 谱系恢复：review 属某 git/loop wrapper（`containerOf`）且该 wrapper
 * 最新一次 run 的 iso 容器目录仍是**活的工作树** ⇒ 用它；否则退回 `task.worktreePath`
 * （顶层 / iso 已灭——不劣于现状）。
 *
 * RFC-356 T15：iso 键不一定等于行 id（RFC-210 的跨重试复用、RFC-356 的代际自愈），
 * 所以从持久化路径回读物理键，而不是按行 id 裸派生。兜底判据是「**是活的工作树**」
 * 而不是「目录存在」：legacy / passthrough 行没有持久化路径，会退回按行 id 派生，
 * 那恰好可能是代际自愈已经放弃的阻塞残留——它作为目录存在但不再是工作树，
 * 拿它当 scopeRoot 会让修复动作落在废墟上。
 *
 * RFC-359 AC-1（第 8 刀）：本函数随两份修复实现合一从退役那份移植过来。合并前留下的
 * 这一份直接传 `ctx.task.worktreePath`，正是 `rfc193-wrapper-review` case 8d 钉死禁止的写法。
 */
async function deriveScopeRoot(
  dependencies: TaskRepairDependencies,
  ctx: RepairContext,
  reviewNodeId: string,
): Promise<RepairTask['worktreePath']> {
  const taskWorktreePath = ctx.task.worktreePath
  if (ctx.definition === null) return taskWorktreePath
  const wrapperId = buildWorkflowScopeParentMap(ctx.definition).get(reviewNodeId)
  if (wrapperId === undefined) return taskWorktreePath
  const wrapperRun = await dependencies.store.latestRunWorkspace(ctx.task.id, wrapperId)
  if (wrapperRun === undefined) return taskWorktreePath
  const workspaceReads = selectRepositoryWorkspaceReadQueries(dependencies.workspaceReads)
  const isoRoot = await workspaceReads.isolationRoot({
    taskId: ctx.task.id,
    nodeRunId: wrapperRun.id,
    persistedWorkspaceRef: wrapperRun.isoWorktreePath ?? null,
  })
  return (await workspaceReads.exists(isoRoot)) && (await workspaceReads.isGitWorkTree(isoRoot))
    ? isoRoot
    : taskWorktreePath
}

async function clarifyCandidate(
  dependencies: TaskRepairDependencies,
  ctx: RepairContext,
): Promise<RepairNodeRun | null> {
  if (ctx.definition === null) return null
  const ids = new Set(ctx.definition.nodes.filter(isClarifyNode).map((node) => node.id))
  return latestCandidate(await dependencies.store.listNodeRuns(ctx.task.id), ids, 'clarify')
}

async function preflight(
  dependencies: TaskRepairDependencies,
  optionId: RepairOptionId,
  ctx: RepairContext,
): Promise<Preflight> {
  if (ACTIVITY_GATED_OPTIONS.has(optionId) && dependencies.activity.isActive(ctx.task.id)) {
    return unavailable('diagnose.repair.common.schedulerActive')
  }

  switch (optionId) {
    case 'R1.approve-run':
    case 'R1.unapprove-doc': {
      if (ctx.task.status === 'done' || ctx.task.status === 'canceled') {
        return unavailable('diagnose.repair.R1.unavailable.taskTerminal')
      }
      const docVersionId = detailString(ctx.alert.detail, 'docVersionId')
      const nodeRunId = detailString(ctx.alert.detail, 'reviewNodeRunId')
      if (docVersionId === null || nodeRunId === null) {
        return unavailable('diagnose.repair.R1.unavailable.detailDrift')
      }
      const [inspection, run] = await Promise.all([
        dependencies.review.inspect({ taskId: ctx.task.id, docVersionId, nodeRunId }),
        dependencies.store.findNodeRun(ctx.task.id, nodeRunId),
      ])
      if (inspection === null || run === null) {
        return unavailable('diagnose.repair.R1.unavailable.detailDrift')
      }
      if (inspection.decision !== 'approved') {
        return unavailable('diagnose.repair.R1.unavailable.docNotApproved')
      }
      if (run.status === 'done') {
        return unavailable('diagnose.repair.R1.unavailable.runAlreadyDone')
      }
      if (optionId === 'R1.unapprove-doc') {
        return available(
          { kind: 'review-unapprove', docVersionId, nodeRunId },
          `Restore document ${docVersionId} to pending review.`,
        )
      }
      return available(
        {
          kind: 'review-complete',
          docVersionId,
          nodeRunId,
          nodeFrom: [
            'awaiting_review',
            'pending',
            'running',
            'failed',
            'canceled',
            'interrupted',
            'exhausted',
          ],
          resume: ['awaiting_review', 'awaiting_human', 'failed', 'interrupted'].includes(
            ctx.task.status,
          ),
        },
        `Complete approved document outputs for ${docVersionId}.`,
        `Move review run ${nodeRunId} from ${run.status} to done.`,
      )
    }
    case 'R1.mark-task-failed':
    case 'R2.mark-task-failed': {
      if (isTerminalTaskStatus(ctx.task.status)) {
        return unavailable(`diagnose.repair.${optionId.slice(0, 2)}.unavailable.taskTerminal`)
      }
      return available(
        {
          kind: 'task-transition',
          from: NON_TERMINAL_TASKS,
          to: 'failed',
          resume: false,
          finishedAt: 'now',
        },
        `Move task ${ctx.task.id} from ${ctx.task.status} to failed.`,
      )
    }
    case 'R2.demote-run-to-awaiting': {
      const nodeRunId = detailString(ctx.alert.detail, 'reviewNodeRunId')
      if (nodeRunId === null) return unavailable('diagnose.repair.R2.unavailable.detailDrift')
      const run = await dependencies.store.findNodeRun(ctx.task.id, nodeRunId)
      if (run === null) return unavailable('diagnose.repair.R2.unavailable.detailDrift')
      if (run.status !== 'done') return unavailable('diagnose.repair.R2.unavailable.runNotDone')
      return available(
        {
          kind: 'node-transition',
          nodeRunId,
          from: ['done'],
          to: 'awaiting_review',
          allowTerminal: true,
        },
        `Move review run ${nodeRunId} from done to awaiting_review.`,
      )
    }
    case 'C1.resume-run':
    case 'C1.reopen-session': {
      const roundId = detailString(ctx.alert.detail, 'clarifySessionId')
      const nodeRunId = detailString(ctx.alert.detail, 'clarifyNodeRunId')
      if (roundId === null || nodeRunId === null) {
        return unavailable('diagnose.repair.C1.unavailable.detailDrift')
      }
      const [run, round] = await Promise.all([
        dependencies.store.findNodeRun(ctx.task.id, nodeRunId),
        dependencies.clarify.latestClosedForNodeRun({ taskId: ctx.task.id, nodeRunId }),
      ])
      if (run === null || round === null || round.roundId !== roundId) {
        return unavailable('diagnose.repair.C1.unavailable.detailDrift')
      }
      if (run.status !== 'awaiting_human') {
        return unavailable('diagnose.repair.C1.unavailable.runNotAwaitingHuman')
      }
      if (optionId === 'C1.resume-run') {
        return available(
          {
            kind: 'node-transition',
            nodeRunId,
            from: ['awaiting_human'],
            to: 'done',
          },
          `Complete clarify run ${nodeRunId}.`,
        )
      }
      return available(
        {
          kind: 'clarify-reopen',
          roundId,
          nodeRunId,
          expectedStatus: round.status,
        },
        `Reopen clarify round ${roundId}.`,
      )
    }
    case 'T1.demote-task':
      return taskStatusPreflight(
        ctx,
        'awaiting_review',
        'diagnose.repair.T1.unavailable.taskNotAwaitingReview',
        {
          kind: 'task-transition',
          from: ['awaiting_review'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Demote task ${ctx.task.id} to interrupted and resume it.`,
      )
    case 'T1.resurrect-review-run': {
      if (ctx.task.status !== 'awaiting_review') {
        return unavailable('diagnose.repair.T1.unavailable.taskNotAwaitingReview')
      }
      const candidate = await reviewCandidate(dependencies, ctx)
      if (candidate === null) {
        return unavailable('diagnose.repair.T1.resurrectReviewRun.unavailable.noCandidate')
      }
      return available(
        {
          kind: 'node-transition',
          nodeRunId: candidate.id,
          from: TERMINAL_NON_DONE,
          to: 'awaiting_review',
          allowTerminal: true,
        },
        `Resurrect review run ${candidate.id} as awaiting_review.`,
      )
    }
    case 'T2.demote-task':
      return taskStatusPreflight(
        ctx,
        'awaiting_human',
        'diagnose.repair.T2.unavailable.taskNotAwaitingHuman',
        {
          kind: 'task-transition',
          from: ['awaiting_human'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Demote task ${ctx.task.id} to interrupted and resume it.`,
      )
    case 'T2.resurrect-clarify-run': {
      if (ctx.task.status !== 'awaiting_human') {
        return unavailable('diagnose.repair.T2.unavailable.taskNotAwaitingHuman')
      }
      const candidate = await clarifyCandidate(dependencies, ctx)
      if (candidate === null) {
        return unavailable('diagnose.repair.T2.resurrectClarifyRun.unavailable.noCandidate')
      }
      if (
        !(await dependencies.clarify.hasOpenForNodeRun({
          taskId: ctx.task.id,
          nodeRunId: candidate.id,
        }))
      ) {
        return unavailable('diagnose.repair.T2.resurrectClarifyRun.unavailable.noOpenSession')
      }
      return available(
        {
          kind: 'node-transition',
          nodeRunId: candidate.id,
          from: TERMINAL_NON_DONE,
          to: 'awaiting_human',
          allowTerminal: true,
        },
        `Resurrect clarify run ${candidate.id} as awaiting_human.`,
      )
    }
    case 'T3.demote-task':
      return taskStatusPreflight(
        ctx,
        'done',
        'diagnose.repair.T3.unavailable.taskNotDone',
        {
          kind: 'task-transition',
          from: ['done'],
          to: 'interrupted',
          allowTerminal: true,
          resume: true,
          finishedAt: 'clear',
        },
        `Reopen done task ${ctx.task.id} as interrupted and resume it.`,
      )
    case 'T3.mark-task-failed':
      return taskStatusPreflight(
        ctx,
        'done',
        'diagnose.repair.T3.unavailable.taskNotDone',
        {
          kind: 'task-transition',
          from: ['done'],
          to: 'failed',
          allowTerminal: true,
          resume: false,
          finishedAt: 'now',
        },
        `Move done task ${ctx.task.id} to failed.`,
      )
    case 'U1.cancel-older-keep-newest':
    case 'U1.cancel-newer-keep-oldest': {
      const ids = detailStrings(ctx.alert.detail, 'nodeRunIds')
      if (ids === null || ids.length < 2) {
        return unavailable('diagnose.repair.U1.unavailable.detailMissingIds')
      }
      const rows = await dependencies.store.listNodeRunStates(ctx.task.id, ids)
      const active = await createRunHistorySnapshot(ctx.task.id, rows).familyHistory(
        ctx.task.id,
        {},
        { statusIn: ['awaiting_review', 'awaiting_human'] },
      )
      if (active.length < 2) {
        return unavailable('diagnose.repair.U1.unavailable.notMultipleActive')
      }
      const keepNewest = optionId === 'U1.cancel-older-keep-newest'
      const keep = keepNewest ? active[active.length - 1]!.id : active[0]!.id
      const cancel = active.filter((row) => row.id !== keep).map((row) => row.id)
      return available(
        {
          kind: 'cancel-superseded-runs',
          keep,
          cancel,
          reason: keepNewest ? 'rfc057-u1-cancel-older' : 'rfc057-u1-cancel-newer',
        },
        `Keep node run ${keep}.`,
        ...cancel.map((id) => `Cancel superseded node run ${id}.`),
      )
    }
    // RFC-359 AC-1（plan §5hn 之后的盘点，第 8 刀第 2 步）：**销掉一笔真账**。
    // 这三条以前共用一句 `Resolve alert <id>.`，而 classic 那份对每条规则各给**两步**：
    // 「做了什么」之后还有一句「这一步不改任何数据，你接下来该做什么」。丢掉第二句的后果是
    // 用户点完「确认告警」以为问题解决了——而 acknowledge 本身什么都没修。
    // 取 classic 那份逐字（它包含这边的信息还更多，取它谁也不丢东西），并按规则分开：
    // 三条规则的「接下来该做什么」本来就不一样，共用一个分支正是那句话丢失的原因。
    case 'CR-1.acknowledge':
      return available(
        { kind: 'acknowledge' },
        `Resolve alert (audit + lifecycle_alerts.resolved_at).`,
        `No data mutations. cross_clarify_session was already upgraded to abandoned by the invariant scan.`,
      )
    case 'S5.acknowledge':
      return available(
        { kind: 'acknowledge' },
        `Resolve alert (audit + lifecycle_alerts.resolved_at).`,
        `No data mutations. Inspect the active-run pids in the alert detail; cancel/resume the task to recover (RFC-098 group-kills live children before rollback).`,
      )
    case 'S6.acknowledge':
      return available(
        { kind: 'acknowledge' },
        `Resolve alert (audit + lifecycle_alerts.resolved_at).`,
        `No data mutations. Restore a member: re-activate a disabled user, invite a new collaborator, or transfer ownership so someone can answer.`,
      )
    case 'CR-1.retry-designer-rerun':
      return taskStatusPreflight(
        ctx,
        'failed',
        'diagnose.repair.CR1.unavailable.taskNotFailed',
        {
          kind: 'task-transition',
          from: ['failed'],
          to: 'interrupted',
          allowTerminal: true,
          resume: true,
          finishedAt: 'now',
        },
        `Reopen failed task ${ctx.task.id} as interrupted and resume it — the scheduler freshness invariant cascades downstream.`,
      )
    case 'S1.recreate-doc-version': {
      if (ctx.task.status !== 'awaiting_review') {
        return unavailable('diagnose.repair.S1.unavailable.taskNotAwaitingReview')
      }
      if (ctx.definition === null) {
        return unavailable('diagnose.repair.S1.unavailable.workflowSnapshotCorrupt')
      }
      const hinted = repairHintNodeRunId(ctx.alert.detail)
      const reviewIds = new Set(ctx.definition.nodes.filter(isReviewNode).map((node) => node.id))
      // RFC-359 AC-1（第 8 刀）：**先问「这条工作流有没有评审节点」**，再问「有没有在等评审的
      // run」。这两句给运维的是不同的结论——「压根没有评审节点」说明这条告警本身就不该对这个
      // 任务提这个修复，「没有在等评审的 run」说明修复对，只是时机过了。合并前这里缺了第一问，
      // 于是零评审节点的工作流被报成 `noAwaitingReviewRun`（`lifecycle-repair-S1` 的
      // 「workflow has no review nodes」用例照出了这处）。
      if (reviewIds.size === 0) return unavailable('diagnose.repair.S1.unavailable.noReviewNode')
      const reviewRows = (await dependencies.store.listNodeRuns(ctx.task.id)).filter(
        (run) => run.status === 'awaiting_review' && reviewIds.has(run.nodeId),
      )
      const reviewHistory = await createRunHistorySnapshot(ctx.task.id, reviewRows).familyHistory(
        ctx.task.id,
        {},
        { direction: 'desc' },
      )
      const candidates = reviewHistory.map((ref) => reviewRows.find((row) => row.id === ref.id)!)
      const run =
        (hinted === null ? undefined : candidates.find((candidate) => candidate.id === hinted)) ??
        candidates[0]
      if (run === undefined) {
        return unavailable('diagnose.repair.S1.unavailable.noAwaitingReviewRun')
      }
      // run 指着的节点在快照里找不到 = 快照坏了，不是「没有评审节点」（上面那一问已经排除）。
      const node = ctx.definition.nodes.find((candidate) => candidate.id === run.nodeId)
      if (node === undefined) {
        return unavailable('diagnose.repair.S1.unavailable.workflowSnapshotCorrupt')
      }
      return available(
        {
          kind: 'review-dispatch',
          definition: ctx.definition,
          node,
          containerRunId: run.containerRunId,
          iteration: run.iteration,
          scopeRoot: await deriveScopeRoot(dependencies, ctx, node.id),
        },
        `Re-dispatch review node ${node.id} at iteration ${run.iteration}.`,
      )
    }
    case 'S1.demote-task':
      return taskStatusPreflight(
        ctx,
        'awaiting_review',
        'diagnose.repair.S1.unavailable.taskNotAwaitingReview',
        {
          kind: 'task-transition',
          from: ['awaiting_review'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Demote task ${ctx.task.id} and resume it.`,
      )
    case 'S2.demote-task':
      return taskStatusPreflight(
        ctx,
        'awaiting_human',
        'diagnose.repair.S2.unavailable.taskNotAwaitingHuman',
        {
          kind: 'task-transition',
          from: ['awaiting_human'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Demote task ${ctx.task.id} and resume it.`,
      )
    case 'S2.reopen-session': {
      if (ctx.task.status !== 'awaiting_human') {
        return unavailable('diagnose.repair.S2.unavailable.taskNotAwaitingHuman')
      }
      const hinted = repairHintNodeRunId(ctx.alert.detail)
      let run: RepairNodeRun | null =
        hinted === null ? null : await dependencies.store.findNodeRun(ctx.task.id, hinted)
      if (run === null) {
        const rows = await dependencies.store.listNodeRuns(ctx.task.id)
        const history = await createRunHistorySnapshot(ctx.task.id, rows).familyHistory(
          ctx.task.id,
          {},
          { statusIn: ['awaiting_human'], direction: 'desc' },
        )
        run = rows.find((row) => row.id === history[0]?.id) ?? null
      }
      if (run === null || run.status !== 'awaiting_human') {
        return unavailable('diagnose.repair.S2.reopenSession.unavailable.noAwaitingRun')
      }
      const round = await dependencies.clarify.latestClosedForNodeRun({
        taskId: ctx.task.id,
        nodeRunId: run.id,
      })
      if (round === null) {
        // RFC-359 AC-1（第 8 刀）：**「已经开着」和「压根没有可重开的会话」是两个结论**，
        // 不能共用一句。会话还开着意味着 S2 这条告警本身就是陈旧的（重开无事可做）；
        // 没有已关闭的会话则意味着这个修复对这个节点就不适用。合并前这里只剩后一句，
        // 于是前一种情形被报成 `noClosedSession`（`lifecycle-repair-S2` 的
        // 「session already open (invariant should not have fired)」用例照出了这处）。
        if (
          await dependencies.clarify.hasOpenForNodeRun({ taskId: ctx.task.id, nodeRunId: run.id })
        )
          return unavailable('diagnose.repair.S2.reopenSession.unavailable.sessionAlreadyOpen')
        return unavailable('diagnose.repair.S2.reopenSession.unavailable.noClosedSession')
      }
      return available(
        {
          kind: 'clarify-reopen',
          roundId: round.roundId,
          nodeRunId: run.id,
          expectedStatus: round.status,
        },
        `Reopen clarify round ${round.roundId}.`,
      )
    }
    case 'S3.resurrect-review-run':
    case 'S3.resurrect-clarify-run': {
      if (ctx.task.status !== 'running') {
        return unavailable('diagnose.repair.S3.unavailable.taskNotRunning')
      }
      const review = optionId === 'S3.resurrect-review-run'
      const candidate = review
        ? await reviewCandidate(dependencies, ctx)
        : await clarifyCandidate(dependencies, ctx)
      if (candidate === null) {
        return unavailable(
          review
            ? 'diagnose.repair.S3.resurrectReviewRun.unavailable.noCandidate'
            : 'diagnose.repair.S3.resurrectClarifyRun.unavailable.noCandidate',
        )
      }
      return available(
        {
          kind: 'node-and-task-resume',
          nodeRunId: candidate.id,
          nodeFrom: TERMINAL_NON_DONE,
          nodeTo: 'pending',
          taskFrom: ['running'],
        },
        `Resurrect ${review ? 'review' : 'clarify'} run ${candidate.id} as pending.`,
        `Demote task ${ctx.task.id} and resume it.`,
      )
    }
    case 'S3.demote-task':
      return taskStatusPreflight(
        ctx,
        'running',
        'diagnose.repair.S3.unavailable.taskNotRunning',
        {
          kind: 'task-transition',
          from: ['running'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Demote task ${ctx.task.id} and resume it.`,
      )
    case 'S3.mark-task-failed':
      return taskStatusPreflight(
        ctx,
        'running',
        'diagnose.repair.S3.unavailable.taskNotRunning',
        {
          kind: 'task-transition',
          from: ['running'],
          to: 'failed',
          resume: false,
          finishedAt: 'now',
        },
        `Move task ${ctx.task.id} to failed.`,
      )
    case 'S4.kick-task':
      return taskStatusPreflight(
        ctx,
        'pending',
        'diagnose.repair.S4.unavailable.taskNotPending',
        {
          kind: 'task-transition',
          from: ['pending'],
          to: 'interrupted',
          resume: true,
          finishedAt: 'now',
        },
        `Kick pending task ${ctx.task.id} through interrupted and resume it — forces a fresh scheduler kick.`,
      )
    case 'S4.cancel-task':
      return taskStatusPreflight(
        ctx,
        'pending',
        'diagnose.repair.S4.unavailable.taskNotPending',
        {
          kind: 'task-transition',
          from: ['pending'],
          to: 'canceled',
          resume: false,
          finishedAt: 'now',
        },
        `Cancel pending task ${ctx.task.id}.`,
      )
  }
}

async function setTask(
  dependencies: TaskRepairDependencies,
  input: Readonly<{
    taskId: string
    optionId: RepairOptionId
    operationRef: string
    from: readonly TaskStatus[]
    to: TaskStatus
    allowTerminal?: boolean
    finishedAt: number | null
    errorMessage: string
    context: TaskCommandContext | null
  }>,
): Promise<void> {
  const won = await dependencies.persistence.runtimeLifecycle.trySet({
    taskId: input.taskId,
    executionGeneration: { kind: 'operation', cause: 'repair', operationRef: input.operationRef },
    to: input.to,
    allowedFrom: input.from,
    ...(input.allowTerminal === true ? { allowTerminal: true } : {}),
    extra: {
      finishedAt: input.finishedAt,
      errorSummary: `manual-repair-${ruleForOptionId(input.optionId) ?? 'unknown'}`,
      errorMessage: input.errorMessage,
      failedNodeId: null,
    },
    now: dependencies.now?.() ?? Date.now(),
    reason: input.optionId,
    // RFC-722: the repair's own lifecycle write carries the command's ids; the automatic loop has none.
    committedEventIdentity: taskCommandEventIdentity(input.context),
  })
  if (!won) {
    throw new ConflictError(
      'repair-preflight-stale',
      `task ${input.taskId} changed before ${input.optionId} could apply`,
    )
  }
}

async function applyAction(
  dependencies: TaskRepairDependencies,
  ctx: RepairContext,
  optionId: RepairOptionId,
  action: RepairAction,
  taskErrorMessage: string,
  context: TaskCommandContext | null,
): Promise<AppliedRepair> {
  const now = dependencies.now ?? Date.now
  switch (action.kind) {
    case 'acknowledge':
      return {
        before: { alert: { id: ctx.alert.id, rule: ctx.alert.rule } },
        after: { alert: { id: ctx.alert.id, action: 'acknowledged' } },
        resume: false,
      }
    case 'task-transition':
      await setTask(dependencies, {
        taskId: ctx.task.id,
        optionId,
        operationRef: `repair:${ctx.alert.id}:${optionId}`,
        from: action.from,
        to: action.to,
        ...(action.allowTerminal === true ? { allowTerminal: true } : {}),
        finishedAt: action.finishedAt === 'clear' ? null : now(),
        errorMessage: taskErrorMessage,
        context,
      })
      return {
        before: { task: { id: ctx.task.id, status: ctx.task.status } },
        after: { task: { id: ctx.task.id, status: action.to } },
        resume: action.resume,
      }
    case 'node-transition': {
      const result = await dependencies.persistence.nodeRuns.set({
        nodeRunId: action.nodeRunId,
        executionGeneration: {
          kind: 'operation',
          cause: 'repair',
          operationRef: `repair:${ctx.alert.id}:${optionId}`,
        },
        to: action.to,
        allowedFrom: action.from,
        ...(action.allowTerminal === true ? { allowTerminal: true } : {}),
        extra: {
          identity: {
            finishedAt: action.to === 'done' ? now() : null,
            errorMessage: null,
          },
        },
        reason: optionId,
      })
      return {
        before: { nodeRun: { id: action.nodeRunId, status: result.from } },
        after: { nodeRun: { id: action.nodeRunId, status: action.to } },
        resume: false,
      }
    }
    case 'node-and-task-resume': {
      const result = await dependencies.persistence.nodeRuns.set({
        nodeRunId: action.nodeRunId,
        executionGeneration: {
          kind: 'operation',
          cause: 'repair',
          operationRef: `repair:${ctx.alert.id}:${optionId}`,
        },
        to: action.nodeTo,
        allowedFrom: action.nodeFrom,
        allowTerminal: true,
        extra: {
          identity: {
            finishedAt: null,
            errorMessage: null,
          },
        },
        reason: optionId,
      })
      await setTask(dependencies, {
        taskId: ctx.task.id,
        optionId,
        operationRef: `repair:${ctx.alert.id}:${optionId}`,
        from: action.taskFrom,
        to: 'interrupted',
        finishedAt: now(),
        errorMessage: taskErrorMessage,
        context,
      })
      return {
        before: {
          task: { id: ctx.task.id, status: ctx.task.status },
          nodeRun: { id: action.nodeRunId, status: result.from },
        },
        after: {
          task: { id: ctx.task.id, status: 'interrupted' },
          nodeRun: { id: action.nodeRunId, status: action.nodeTo },
        },
        resume: true,
      }
    }
    case 'review-complete': {
      const completed = await dependencies.review.completeApproved({
        taskId: ctx.task.id,
        docVersionId: action.docVersionId,
        nodeRunId: action.nodeRunId,
        occurredAt: now(),
      })
      if (!completed) {
        throw new ConflictError(
          'repair-preflight-stale',
          `review ${action.docVersionId} changed before ${optionId} could apply`,
        )
      }
      const result = await dependencies.persistence.nodeRuns.set({
        nodeRunId: action.nodeRunId,
        executionGeneration: {
          kind: 'operation',
          cause: 'repair',
          operationRef: `repair:${ctx.alert.id}:${optionId}`,
        },
        to: 'done',
        allowedFrom: action.nodeFrom,
        allowTerminal: true,
        extra: {
          identity: {
            finishedAt: now(),
            errorMessage: null,
          },
        },
        reason: optionId,
      })
      return {
        before: {
          review: { id: action.docVersionId, decision: 'approved' },
          nodeRun: { id: action.nodeRunId, status: result.from },
        },
        after: {
          review: { id: action.docVersionId, outputs: 'complete' },
          nodeRun: { id: action.nodeRunId, status: 'done' },
        },
        resume: action.resume,
      }
    }
    case 'review-unapprove': {
      const changed = await dependencies.review.unapprove({
        taskId: ctx.task.id,
        docVersionId: action.docVersionId,
        nodeRunId: action.nodeRunId,
      })
      if (!changed) {
        throw new ConflictError(
          'repair-preflight-stale',
          `review ${action.docVersionId} changed before ${optionId} could apply`,
        )
      }
      return {
        before: { review: { id: action.docVersionId, decision: 'approved' } },
        after: { review: { id: action.docVersionId, decision: 'pending' } },
        resume: false,
      }
    }
    case 'clarify-reopen': {
      const changed = await dependencies.clarify.reopen({
        taskId: ctx.task.id,
        roundId: action.roundId,
        expectedStatus: action.expectedStatus,
        occurredAt: now(),
      })
      if (!changed) {
        throw new ConflictError(
          'repair-preflight-stale',
          `clarify round ${action.roundId} changed before ${optionId} could apply`,
        )
      }
      return {
        before: {
          clarify: { id: action.roundId, status: action.expectedStatus },
          nodeRun: { id: action.nodeRunId },
        },
        after: { clarify: { id: action.roundId, status: 'awaiting_human' } },
        resume: false,
      }
    }
    case 'cancel-superseded-runs':
      for (const nodeRunId of action.cancel) {
        await dependencies.persistence.nodeRuns.transition({
          nodeRunId,
          event: { kind: 'cancel-by-supersede', reason: action.reason },
          extra: {
            identity: {
              finishedAt: now(),
            },
          },
        })
      }
      return {
        before: { keep: action.keep, active: [action.keep, ...action.cancel] },
        after: { keep: action.keep, canceled: action.cancel },
        resume: false,
      }
    case 'review-dispatch': {
      const result = await dependencies.collaborationRuntime.dispatchReviewNode({
        taskId: ctx.task.id,
        appHome: dependencies.appHome,
        definition: action.definition,
        node: action.node,
        containerRunId: action.containerRunId,
        iteration: action.iteration,
        scopeRoot: action.scopeRoot,
      })
      if (result.kind === 'failed') {
        throw new Error(`dispatchReviewNode failed: ${result.message} — ${result.summary}`)
      }
      if (result.kind === 'canceled') {
        throw new ConflictError(
          'repair-preflight-stale',
          `task ${ctx.task.id} was canceled before ${optionId} could dispatch review`,
        )
      }
      return {
        before: { reviewNode: action.node.id, iteration: action.iteration },
        after: { dispatchResult: result.kind, message: result.message },
        resume: false,
      }
    }
  }
}

async function writeAudit(
  dependencies: TaskRepairDependencies,
  input: Omit<RepairAuditRecord, 'id' | 'alert' | 'appliedAt'> & Readonly<{ alert: ParsedAlert }>,
): Promise<string> {
  const auditId = dependencies.id?.() ?? ulid()
  await dependencies.store.writeAudit({
    ...input,
    id: auditId,
    appliedAt: dependencies.now?.() ?? Date.now(),
  })
  return auditId
}

/**
 * Lifecycle repair for both deployments: the Diagnose panel's options and repairs, and the automatic loop's binding.
 * Task Execution's rows come through `store`, its status writes through `persistence`; Collaboration's review and
 * clarify facts through its repair ports.
 */
export function createTaskRepairOperations(input: TaskRepairDependencies): TaskRepairOperations {
  const dependencies = {
    ...input,
    workspaceReads: selectRepositoryWorkspaceReadQueries(input.workspaceReads),
  }
  async function context(taskId: string, alertId: string): Promise<RepairContext> {
    const [alert, task] = await Promise.all([
      loadAlert(dependencies.store, taskId, alertId),
      loadTask(dependencies.store, taskId),
    ])
    if (alert.resolvedAt !== null) {
      throw new ConflictError(
        'alert-already-resolved',
        `lifecycle alert ${alertId} is already resolved`,
      )
    }
    return { alert, task, definition: parseDefinition(task.workflowSnapshot) }
  }

  async function repairOptions(input: {
    taskId: string
    alertId: string
  }): Promise<RepairOptionsResponse> {
    const ctx = await context(input.taskId, input.alertId)
    const options: RepairOption[] = []
    for (const optionId of REPAIR_OPTION_IDS[ctx.alert.rule]) {
      const definition = OPTION_DEFINITIONS[optionId]
      if (
        isTurnEngineTaskSubject(
          taskSubjectFromDefinition(ctx.task),
          ctx.task.workgroupConfig?.launch.mode,
        ) &&
        definition.revivesExecution === true
      ) {
        options.push({
          ...definition,
          available: false,
          unavailableReasonKey: 'diagnose.repair.common.workgroupUnsupported',
          previewSteps: [],
        })
        continue
      }
      options.push(optionForPreflight(definition, await preflight(dependencies, optionId, ctx)))
    }
    return { alertId: ctx.alert.id, alertRule: ctx.alert.rule, options }
  }

  async function applyRepair(input: RepairExecutionInput): Promise<RepairExecutionResult> {
    const engine = input.now === undefined ? dependencies : { ...dependencies, now: input.now }
    const now = engine.now ?? Date.now
    const ctx = await context(input.taskId, input.alertId)
    const expectedRule = ruleForOptionId(input.optionId)
    if (expectedRule === null) {
      throw new ValidationError(
        'unknown-repair-option',
        `optionId '${input.optionId}' is not a registered repair option`,
      )
    }
    if (expectedRule !== ctx.alert.rule) {
      throw new ValidationError(
        'repair-option-rule-mismatch',
        `optionId '${input.optionId}' belongs to '${expectedRule}', not '${ctx.alert.rule}'`,
      )
    }
    const optionId = REPAIR_OPTION_IDS[expectedRule].find(
      (candidate) => candidate === input.optionId,
    )
    if (optionId === undefined) {
      throw new ValidationError(
        'repair-option-not-implemented',
        `optionId '${input.optionId}' is not implemented`,
      )
    }
    const definition = OPTION_DEFINITIONS[optionId]
    if (
      isTurnEngineTaskSubject(
        taskSubjectFromDefinition(ctx.task),
        ctx.task.workgroupConfig?.launch.mode,
      ) &&
      definition.revivesExecution === true
    ) {
      throw new ValidationError(
        'workgroup-repair-unsupported',
        `repair option '${optionId}' cannot revive a turn-engine workgroup task`,
      )
    }
    const prepared = await preflight(engine, optionId, ctx)
    if (!prepared.available) {
      await writeAudit(engine, {
        alert: ctx.alert,
        optionId,
        actorUserId: input.actorUserId,
        before: { reason: prepared.unavailableReasonKey },
        after: {},
        outcome: 'preflight-stale',
        outcomeMessage: prepared.unavailableReasonKey,
      })
      throw new ConflictError(
        'repair-preflight-stale',
        `preflight for '${optionId}' is no longer available (${prepared.unavailableReasonKey})`,
      )
    }

    let applied: AppliedRepair
    const automaticKick = input.actorUserId === null && optionId === 'S4.kick-task'
    const taskErrorMessage = automaticKick
      ? `RFC-057 repair ${optionId} via alert ${ctx.alert.id}`
      : `RFC-057 repair ${optionId}`
    try {
      applied = await applyAction(
        engine,
        ctx,
        optionId,
        prepared.action,
        taskErrorMessage,
        input.context,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const staleAutomaticTask =
        automaticKick && error instanceof ConflictError && error.code === 'repair-preflight-stale'
      await writeAudit(engine, {
        alert: ctx.alert,
        optionId,
        actorUserId: input.actorUserId,
        before: { task: { id: ctx.task.id, status: ctx.task.status } },
        after: {},
        outcome: staleAutomaticTask ? 'preflight-stale' : 'apply-failed',
        outcomeMessage: staleAutomaticTask ? 'task is no longer pending' : message,
      })
      if (error instanceof ConflictError) throw error
      throw error
    }

    const auditId = await writeAudit(engine, {
      alert: ctx.alert,
      optionId,
      actorUserId: input.actorUserId,
      before: applied.before,
      after: applied.after,
      outcome: 'success',
    })

    if (applied.resume) {
      try {
        await input.resume(ctx.task.id)
      } catch (error) {
        const resumeError = error instanceof Error ? error.message : String(error)
        return {
          response: {
            ok: false,
            auditId,
            outcome: 'apply-failed',
            outcomeMessage: `mutations applied but resume failed: ${resumeError}`,
            resolvedAlertIds: [],
            newAlerts: [],
          },
          resumeError,
        }
      }
    }

    const before = await dependencies.store.openAlerts(ctx.task.id)
    // RFC-633 §2.3: the store resolves the repaired alert and tells the task's fact sink.
    await dependencies.store.resolveAlert({
      taskId: ctx.task.id,
      alertId: ctx.alert.id,
      resolvedAt: now(),
    })
    input.onResolved?.(ctx.task.id)
    const onAlert = input.onAlert
    await runLifecycleInvariants({
      operations: dependencies.persistence.recoveryAdministration,
      scope: { taskId: ctx.task.id },
      now,
      ...(onAlert === undefined ? {} : { onAlert }),
      ...(input.onResolved === undefined ? {} : { onResolved: input.onResolved }),
    })
    await runStuckTaskDetector({
      operations: dependencies.persistence.recoveryAdministration,
      taskIdFilter: [ctx.task.id],
      now,
      ...(onAlert === undefined ? {} : { onAlert }),
      ...(input.onResolved === undefined ? {} : { onResolved: input.onResolved }),
    })
    const after = await dependencies.store.openAlerts(ctx.task.id)
    const afterIds = new Set(after.map((row) => row.id))
    const beforeIds = new Set(before.map((row) => row.id))
    const newAlerts: Array<{ id: string; rule: LifecycleAlertRule }> = []
    for (const row of after) {
      if (!beforeIds.has(row.id) && isLifecycleAlertRule(row.rule)) {
        newAlerts.push({ id: row.id, rule: row.rule })
      }
    }
    return {
      response: {
        ok: true,
        auditId,
        outcome: 'success',
        resolvedAlertIds: before.filter((row) => !afterIds.has(row.id)).map((row) => row.id),
        newAlerts,
      },
    }
  }
  return Object.freeze({
    repairOptions,
    async applyRepair(input: Parameters<RepairOperations['applyRepair']>[0]) {
      const notices = input.notices
      const result = await applyRepair({
        taskId: input.taskId,
        alertId: input.alertId,
        optionId: input.optionId,
        actorUserId: input.actor.user.id,
        context: input.context,
        resume: async (taskId) => {
          await dependencies.resumeTaskAs(input.actor, taskId, input.context)
        },
        // RFC-569: the route's notices (a closed interface); an alert row leaves with its three public fields only.
        onAlert: (row, transition) =>
          notices.alert({ taskId: row.taskId, rule: row.rule, severity: row.severity }, transition),
        onResolved: (taskId) => notices.resolved(taskId),
      })
      return result.response
    },
    automaticRepair(options: AutomaticTaskRepairOptions): TaskLifecycleAutoRepairBinding {
      return {
        resolveOptions: async (alert) =>
          (await repairOptions({ taskId: alert.taskId, alertId: alert.id })).options.slice(),
        applyOption: async (alert, optionId) => {
          const notices = options.notices
          const result = await applyRepair({
            ...(options.now === undefined ? {} : { now: options.now }),
            taskId: alert.taskId,
            alertId: alert.id,
            optionId,
            actorUserId: null,
            // RFC-722: the automatic loop has no inbound request — its events keep both ids null, and it logs no line.
            context: null,
            resume: (taskId) => options.resume.resume(taskId),
            // RFC-671: the repair route's notices object and the same three public fields of a row (RFC-569).
            onAlert: (row, transition) =>
              notices.alert(
                { taskId: row.taskId, rule: row.rule, severity: row.severity },
                transition,
              ),
            onResolved: (taskId) => notices.resolved(taskId),
          })
          return {
            outcome:
              result.resumeError === undefined
                ? result.response.outcome
                : `apply-failed: ${result.resumeError}`,
          }
        },
      }
    },
  })
}
