// RFC-724 (RFC-294 W5 step one) — the task workspace reclamation protocol, moved verbatim from source-control
// `application/workspaceMaintenance.ts`: worktree and iso candidates, the task row's lease and the terminal-maintenance
// claim, the deletion order, the final stamp, crash recovery, the webhook-terminal take-over, the legacy unstamped-row heal
// and the claim finalization. Task Execution decides; Source Control's reclamation participant removes directories and
// reports whether they existed.
import { isTaskWorkspaceUnbound } from '@agent-workflow/shared'
import {
  isSingleRootRepository,
  isTerminalTaskStatus,
  type TaskStatus,
} from '@agent-workflow/shared'

import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import { DomainError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import {
  parseCleanupPlan,
  WORKSPACE_PRUNING_LEASE_MS,
  type WorkspaceGcCleanupPlanV1,
} from '../domain/taskWorkspacePrunePlan'
import type {
  TaskWorkspaceGcInput,
  TaskWorkspaceGcReceipt,
  TaskWorkspacePruneCommand,
  TaskWorkspaceReclamationParticipant,
  TaskWorkspaceRecoveryInput,
  TaskWorkspaceRecoveryReceipt,
  WorkspaceMaintenanceStore,
  WorkspaceTaskRecord,
  WorkspaceTaskRepositoryRecord,
  WorkspaceTerminalMaintenance,
} from './ports/taskWorkspacePrune'
import type { TaskWorkspaceFinalizationCommand } from '../public/commands'
import { isTerminalMaintenanceConflict } from './taskExecutionError'

type WorkspaceGcInput = TaskWorkspaceGcInput
type WorkspaceGcReceipt = TaskWorkspaceGcReceipt
type WorkspaceRecoveryInput = TaskWorkspaceRecoveryInput
type WorkspaceRecoveryReceipt = TaskWorkspaceRecoveryReceipt

const log = createLogger('workspace-maintenance')
const HOUR_MS = 60 * 60 * 1_000

type RecoverableClaim = Awaited<ReturnType<WorkspaceTerminalMaintenance['listRecoverable']>>[number]

class WorkspaceMaintenanceConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceMaintenanceConflictError'
  }
}

/**
 * The terminal-maintenance store refuses a claim while the execution plane is
 * still settling (`task-terminal-maintenance-conflict`). That is transient, not
 * a cleanup failure: the tombstone stays and the next pass retries. Treating it
 * as a failure warned on every GC tick and made `finalizeClaimedWorkspace`
 * throw at a task-terminal event.
 */
function isMaintenanceConflict(error: unknown): boolean {
  return error instanceof WorkspaceMaintenanceConflictError || isTerminalMaintenanceConflict(error)
}

/** The reclamation did what it could, and the directory is still there. */
const isDirectoryLeft = (error: unknown): boolean =>
  error instanceof DomainError && error.code === 'workspace-directory-not-removed'

/** How taking up a claimed workspace ended. `busy`: somebody else is at it, or the execution plane is still settling. */
type ClaimedWorkspaceOutcome =
  | {
      readonly kind: 'removed' | 'finalized-missing' | 'already-pruned' | 'not-claimed' | 'busy'
    }
  | { readonly kind: 'failed'; readonly error: unknown }

function isTerminal(task: WorkspaceTaskRecord): boolean {
  return isTerminalTaskStatus(task.status as TaskStatus)
}

function emptyReceipt(): WorkspaceGcReceipt {
  return { scanned: 0, removed: 0, skipped: 0 }
}

/**
 * Provider-neutral durable workspace cleanup. The application protocol owns
 * claim/recovery ordering; Task Execution's store owns the SQL and Source
 * Control's reclamation participant owns Git/worktree mechanics.
 */
export function createTaskWorkspacePruneCommand(input: {
  readonly store: WorkspaceMaintenanceStore
  readonly terminalMaintenance: WorkspaceTerminalMaintenance
  readonly reclamation: TaskWorkspaceReclamationParticipant
}): TaskWorkspacePruneCommand & TaskWorkspaceFinalizationCommand {
  const { store, terminalMaintenance, reclamation: filesystem } = input
  const inFlight = new Set<string>()

  async function ensureClaim(
    plan: WorkspaceGcCleanupPlanV1,
    now: number,
  ): Promise<RecoverableClaim> {
    const existing = await terminalMaintenance.listRecoverable({
      operation: 'workspace-gc',
      rootTaskId: plan.taskId,
    })
    if (existing.length > 1) {
      throw new WorkspaceMaintenanceConflictError(
        `task '${plan.taskId}' has multiple active workspace maintenance claims`,
      )
    }
    const current = existing[0]
    if (current !== undefined) {
      const persisted = parseCleanupPlan(current.cleanupPlanJson)
      if (persisted?.kind !== plan.kind || persisted.taskId !== plan.taskId) {
        throw new WorkspaceMaintenanceConflictError(
          `task '${plan.taskId}' is already claimed by another workspace cleanup`,
        )
      }
      return current
    }

    const members = await terminalMaintenance.snapshotMembers([plan.taskId])
    const cleanupPlanJson = JSON.stringify(plan)
    const claim = await terminalMaintenance.claim({
      rootTaskId: plan.taskId,
      operation: 'workspace-gc',
      members,
      cleanupPlanJson,
      now,
    })
    return {
      claim,
      rootTaskId: plan.taskId,
      state: 'claimed',
      cleanupPlanJson,
      members,
    }
  }

  /** `left`: why an isolation container is still there, although its claim is settled. */
  async function resumeClaim(
    item: RecoverableClaim,
    now: number,
  ): Promise<{ removed: boolean; left?: unknown }> {
    const plan = parseCleanupPlan(item.cleanupPlanJson)
    if (plan === null || plan.taskId !== item.rootTaskId) {
      throw new Error(`workspace maintenance claim '${item.claim.claimId}' has an invalid plan`)
    }
    let claim = item.claim
    let state = item.state
    let removed = false
    let left: unknown

    if (state === 'recovery-required') {
      claim = await terminalMaintenance.transition({ claim, to: 'claimed', now })
      state = 'claimed'
    }

    if (state === 'claimed') {
      const task = (await store.listTasks([plan.taskId]))[0] ?? null
      if (plan.kind === 'workspace-prune') {
        if (task === null) {
          throw new WorkspaceMaintenanceConflictError(
            `task '${plan.taskId}' disappeared during workspace cleanup`,
          )
        }
        if (task.workspacePruningAt === null || !isTerminal(task)) {
          throw new WorkspaceMaintenanceConflictError(
            `task '${plan.taskId}' no longer owns a workspace-prune tombstone`,
          )
        }
        const repositories = await store.listTaskRepositories(plan.taskId)
        removed = await filesystem.removeWorkspace(task, repositories)
      } else {
        try {
          removed = await filesystem.removeIsoContainer(task, plan.taskId)
        } catch (error) {
          // The next pass finds a container that is still there again. Its claim is settled nevertheless: as long as it is
          // held the task cannot be resumed, and an old directory must not be what stops it.
          if (!isDirectoryLeft(error)) throw error
          left = error
        }
      }
      claim = await terminalMaintenance.transition({ claim, to: 'io-complete', now })
      state = 'io-complete'
    }

    if (state === 'io-complete') {
      if (plan.kind === 'workspace-prune') {
        if (!(await store.finalizeWorkspace(plan.taskId, now))) {
          throw new WorkspaceMaintenanceConflictError(
            `task '${plan.taskId}' lost its workspace-prune tombstone`,
          )
        }
        claim = await terminalMaintenance.transition({ claim, to: 'db-finalized', now })
      } else {
        // Transition first. If the process stops before releasing the transient
        // stamp, recovery re-enters the db-finalized branch and releases it;
        // releasing first could let a revive race a not-yet-finalized claim.
        claim = await terminalMaintenance.transition({ claim, to: 'db-finalized', now })
        if (!(await store.releaseIsoClaim(plan.taskId))) {
          throw new WorkspaceMaintenanceConflictError(
            `task '${plan.taskId}' lost its iso workspace claim`,
          )
        }
      }
      state = 'db-finalized'
    }

    if (state === 'db-finalized' || state === 'cleanup-pending') {
      if (plan.kind === 'iso-container' && !(await store.releaseIsoClaim(plan.taskId))) {
        throw new WorkspaceMaintenanceConflictError(
          `task '${plan.taskId}' lost its iso workspace claim`,
        )
      }
      await terminalMaintenance.complete({ claim, now })
    }
    return { removed, left }
  }

  async function finishClaimedWorkspace(
    taskId: string,
    now: number,
  ): Promise<ClaimedWorkspaceOutcome> {
    if (inFlight.has(taskId)) return { kind: 'busy' }
    inFlight.add(taskId)
    try {
      const task = (await store.listTasks([taskId]))[0]
      if (task === undefined) return { kind: 'already-pruned' }
      const existing = await terminalMaintenance.listRecoverable({
        operation: 'workspace-gc',
        rootTaskId: taskId,
      })
      if (task.workspacePrunedAt !== null && existing.length === 0)
        return { kind: 'already-pruned' }
      if (
        task.workspacePrunedAt === null &&
        (task.workspacePruningAt === null || !isTerminal(task))
      ) {
        return { kind: 'not-claimed' }
      }
      const item = await ensureClaim({ v: 1, kind: 'workspace-prune', taskId }, now)
      const result = await resumeClaim(item, now)
      return { kind: result.removed ? 'removed' : 'finalized-missing' }
    } catch (error) {
      if (isMaintenanceConflict(error)) return { kind: 'busy' }
      log.warn('workspace prune failed (durable claim kept for recovery)', {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      })
      return { kind: 'failed', error }
    } finally {
      inFlight.delete(taskId)
    }
  }

  /** Whether every repository of the task is merged; the first one that is not decides. */
  async function isMerged(
    task: WorkspaceTaskRecord,
    repositories: readonly WorkspaceTaskRepositoryRecord[],
  ): Promise<boolean> {
    // Rows predating task_repos retain the task-level root projection.
    const mounts = repositories.length === 0 ? [''] : repositories.map((repo) => repo.mountPath)
    if (isSingleRootRepository(mounts))
      return await filesystem.isMerged(task.worktreePath, task.baseBranch, task.branch)
    for (const { worktreePath, baseBranch, branch } of repositories) {
      if (!(await filesystem.isMerged(worktreePath, baseBranch, branch))) return false
    }
    return true
  }

  async function runWorktree(input: WorkspaceGcInput, now: number): Promise<WorkspaceGcReceipt> {
    if (!input.worktreeAutoGc.enabled) return emptyReceipt()
    const minAgeMs =
      typeof input.worktreeAutoGc.olderThanDays === 'number' &&
      input.worktreeAutoGc.olderThanDays > 0
        ? input.worktreeAutoGc.olderThanDays * 24 * HOUR_MS
        : 0
    const active = new Set(input.activeTaskIds)
    const candidates = await store.listGcCandidates()
    let removed = 0
    let skipped = 0
    let failure: MaintenancePieceFailure | undefined
    /** RFC-747: `undefined` when the workspace cannot be looked at. The next run asks again, the other tasks are done now. */
    const ask = async (
      task: WorkspaceTaskRecord,
      question: () => boolean | Promise<boolean>,
    ): Promise<boolean | undefined> => {
      try {
        return await question()
      } catch (error) {
        log.warn('workspace prune could not look at a workspace', {
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        })
        failure ??= maintenancePieceFailure(task.id, error)
        return undefined
      }
    }

    for (const task of candidates) {
      if (active.has(task.id)) {
        skipped += 1
        continue
      }
      const present =
        !isTaskWorkspaceUnbound(task.worktreePath) &&
        (await ask(task, () => filesystem.exists(task.worktreePath)))
      if (present === undefined) {
        skipped += 1
        continue
      }
      if (!present) {
        if (task.workspacePruningAt !== null) {
          const outcome = await finishClaimedWorkspace(task.id, now)
          if (outcome.kind === 'failed') failure ??= maintenancePieceFailure(task.id, outcome.error)
        } else if (!isTaskWorkspaceUnbound(task.worktreePath)) {
          await store.healMissingWorkspace(task.id, now, task)
        }
        skipped += 1
        continue
      }
      const finishedAt = task.finishedAt ?? task.startedAt
      if (minAgeMs > 0 && now - finishedAt < minAgeMs) {
        skipped += 1
        continue
      }
      if (input.worktreeAutoGc.onlyMerged === true && task.spaceKind !== 'scratch') {
        const repositories = await store.listTaskRepositories(task.id)
        if ((await ask(task, () => isMerged(task, repositories))) !== true) {
          skipped += 1
          continue
        }
      }
      if (!(await store.claimWorkspace(task.id, now))) {
        skipped += 1
        continue
      }
      const outcome = await finishClaimedWorkspace(task.id, now)
      if (outcome.kind === 'removed' || outcome.kind === 'finalized-missing') removed += 1
      else skipped += 1
      if (outcome.kind === 'failed') failure ??= maintenancePieceFailure(task.id, outcome.error)
    }
    return { scanned: candidates.length, removed, skipped, failure }
  }

  async function runIso(input: WorkspaceGcInput, now: number): Promise<WorkspaceGcReceipt> {
    const { found: taskIds, failure: unread } = await filesystem.listIsoTaskIds()
    if (taskIds.length === 0) return { ...emptyReceipt(), failure: unread }
    const active = new Set(input.activeTaskIds)
    const tasks = new Map((await store.listTasks(taskIds)).map((task) => [task.id, task]))
    let removed = 0
    let skipped = 0
    let failure = unread

    for (const taskId of taskIds) {
      if (active.has(taskId)) {
        skipped += 1
        continue
      }
      const task = tasks.get(taskId) ?? null
      if (task !== null && (!isTerminal(task) || task.status === 'interrupted')) {
        skipped += 1
        continue
      }
      if (task !== null && (await store.hasLiveOrRevivableChild(taskId))) {
        skipped += 1
        continue
      }
      // What a wrapper has done that goes on when the task is resumed lies in here, for as long as the task has its own folder.
      if (
        task?.status === 'failed' &&
        task.workspacePrunedAt === null &&
        (await store.hasWrapperToTakeUp(taskId))
      ) {
        skipped += 1
        continue
      }
      if (task !== null && task.workspacePrunedAt === null) {
        const existing = await terminalMaintenance.listRecoverable({
          operation: 'workspace-gc',
          rootTaskId: taskId,
        })
        if (existing.length > 1) {
          skipped += 1
          continue
        }
        let item = existing[0]
        if (
          item !== undefined &&
          parseCleanupPlan(item.cleanupPlanJson)?.kind !== 'iso-container'
        ) {
          skipped += 1
          continue
        }
        if (item === undefined) {
          if (!(await store.claimIsoWorkspace(taskId, now))) {
            skipped += 1
            continue
          }
          try {
            item = await ensureClaim({ v: 1, kind: 'iso-container', taskId }, now)
          } catch (error) {
            await store.releaseIsoClaim(taskId, now)
            log.warn('iso worktree GC could not acquire terminal maintenance', {
              taskId,
              error: error instanceof Error ? error.message : String(error),
            })
            skipped += 1
            if (!isMaintenanceConflict(error)) failure ??= maintenancePieceFailure(taskId, error)
            continue
          }
        }
        if (inFlight.has(taskId)) {
          skipped += 1
          continue
        }
        inFlight.add(taskId)
        try {
          const result = await resumeClaim(item, now)
          if (result.removed) removed += 1
          else skipped += 1
          if (result.left !== undefined) failure ??= maintenancePieceFailure(taskId, result.left)
        } catch (error) {
          log.warn('iso worktree GC failed (durable claim kept for recovery)', {
            taskId,
            error: error instanceof Error ? error.message : String(error),
          })
          skipped += 1
          if (!isMaintenanceConflict(error)) failure ??= maintenancePieceFailure(taskId, error)
        } finally {
          inFlight.delete(taskId)
        }
        continue
      }
      try {
        if (await filesystem.removeIsoContainer(task, taskId)) removed += 1
        else skipped += 1
      } catch (error) {
        log.warn('iso worktree GC failed', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        })
        skipped += 1
        failure ??= maintenancePieceFailure(taskId, error)
      }
    }
    return { scanned: taskIds.length, removed, skipped, failure }
  }

  async function recover(recoveryInput: WorkspaceRecoveryInput): Promise<WorkspaceRecoveryReceipt> {
    const now = recoveryInput.now ?? Date.now()
    const active = new Set(recoveryInput.activeTaskIds)
    let completed = 0
    let failed = 0
    let skipped = 0
    let failure: MaintenancePieceFailure | undefined
    const taskFailed = (taskId: string, error: unknown): void => {
      failed += 1
      if (!isTerminalMaintenanceConflict(error)) failure ??= maintenancePieceFailure(taskId, error)
    }
    const interrupted = await terminalMaintenance.listRecoverable({ operation: 'workspace-gc' })
    for (const item of interrupted) {
      if (inFlight.has(item.rootTaskId)) {
        skipped += 1
        continue
      }
      inFlight.add(item.rootTaskId)
      try {
        const { left } = await resumeClaim(item, now)
        if (left === undefined) completed += 1
        else taskFailed(item.rootTaskId, left)
      } catch (error) {
        taskFailed(item.rootTaskId, error)
        log.warn('workspace maintenance recovery failed', {
          taskId: item.rootTaskId,
          claimId: item.claim.claimId,
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        inFlight.delete(item.rootTaskId)
      }
    }

    // boot（单实例锁 + 孤儿已收割）接管全部 webhook-terminal 认领；周期 ticker 只接管过期租约。
    const webhookClaims = await store.listStaleWebhookClaims(
      recoveryInput.webhookClaims === 'all'
        ? Number.MAX_SAFE_INTEGER
        : now - WORKSPACE_PRUNING_LEASE_MS,
    )
    for (const row of webhookClaims) {
      if (active.has(row.id) || inFlight.has(row.id)) {
        skipped += 1
        continue
      }
      if (!(await store.reclaimWebhookWorkspace(row.id, row.workspacePruningAt, now))) {
        skipped += 1
        continue
      }
      const outcome = await finishClaimedWorkspace(row.id, now)
      if (outcome.kind === 'removed' || outcome.kind === 'finalized-missing') completed += 1
      else if (outcome.kind === 'failed') taskFailed(row.id, outcome.error)
      else skipped += 1
    }

    // RFC-165 R3-2-r4 / RFC-359 W3-T15-B：tombstone 列出现之前就被 GC 删掉目录的终态任务补上
    // workspace_pruned_at，复活路径据此确定性 410 而不是复活幽灵。此前只有 SQLite boot 的
    // reconcileLegacyPrunedWorkspaces 做这件事。
    let healed = 0
    for (const row of await store.listUnstampedTerminalWorkspaces()) {
      try {
        if (await filesystem.exists(row.worktreePath)) continue
      } catch (error) {
        taskFailed(row.id, error)
        log.warn('workspace maintenance recovery could not look at a workspace', {
          taskId: row.id,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      if (await store.healMissingWorkspace(row.id, now, row)) healed += 1
    }
    if (healed > 0) log.info('reconciled legacy pruned workspaces', { healed })
    return { completed, failed, skipped, healed, failure }
  }

  return Object.freeze({
    async runGcPhase(gcInput: WorkspaceGcInput): Promise<WorkspaceGcReceipt> {
      const now = gcInput.now ?? Date.now()
      switch (gcInput.phase) {
        case 'worktree':
          return await runWorktree(gcInput, now)
        case 'iso':
          return await runIso(gcInput, now)
      }
    },
    recover,
    async finalizeClaimedWorkspace(taskId: string, at?: number): Promise<void> {
      const outcome = await finishClaimedWorkspace(taskId, at ?? Date.now())
      if (outcome.kind === 'failed') {
        throw new Error(`workspace-prune-finalization-failed:${taskId}`)
      }
    },
  })
}
