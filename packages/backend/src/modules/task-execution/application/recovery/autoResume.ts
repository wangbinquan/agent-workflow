// RFC-108 T18 (AR-03) — boot auto-resume (DEFAULT OFF, decision D1).
//
// `reapOrphanRuns` flips every task that was running across a daemon restart to
// `interrupted` (errorSummary='daemon-restart') and then waits for a human to
// click Resume. When `autoResumeOnBoot` is enabled, this closes that loop: each
// such task is re-driven automatically AT BOOT, but only through every guard the
// rest of RFC-108 built —
//   • circuit-breaker  (recordAutoRecoveryAttempt → skip if it quarantines),
//   • quarantine flag   (isAutoRecoverySuspended → skip),
//   • continuation intent + durable owner claim (same command path as a human),
//   • recovery audit     (a recovery_events row per resume),
//   • resumeTask itself  (revision CAS + snapshot-lost / live-child-survived
//                         escalation already refuse unsafe resumes and the
//                         breaker counts those failures toward quarantine).
//
// The actual resume is injected so this stays unit-testable without the full
// launch machinery; task-execution/composition/taskAutoResume.ts passes a thunk that calls the task resume command.

import { taskIdsWithRepoPrepRow } from './taskWorkspacePhase'
import { taskWorkspacePhase } from '@agent-workflow/shared'

import type { TaskAutoResumeCommand } from '../ports/taskAutoResumeCommand'
import type { TaskRecoveryOperations } from '../ports/taskRecoveryOperations'
import { recordRecoveryEvent } from './recoveryEvents'
import {
  type BreakerConfig,
  isAutoRecoverySuspended,
  recordAutoRecoveryAttempt,
} from './autoRecoveryBreaker'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('auto-resume')

export interface AutoResumeOptions {
  readonly taskIds?: readonly string[]
  operations: TaskRecoveryOperations
  breaker: BreakerConfig
  /** Resume one task. Throws on an unsafe/failed resume (counted by the breaker). */
  resume: (taskId: string) => Promise<void>
  /**
   * RFC-287 G7（plan.md T13⑥「boot reap / auto-resume 识别『准备未完成』**改重跑
   * 准备**」）：仓库准备未完成的任务不能走 resume（它必然撞
   * `task-repo-prep-incomplete`），要重跑的是准备本身。注入而非直调，避免
   * autoResume → task 的新依赖边。缺省不传 = 退回「跳过」，老调用方不受影响。
   */
  retryRepoPrep?: (taskId: string) => Promise<void>
  now?: () => number
}

export interface AutoResumeResult {
  resumed: string[]
  skipped: string[]
}

/**
 * Auto-resume every task that a daemon restart left `interrupted`. Idempotent:
 * resumeTask submits the same canonical continuation intent as a human command,
 * so a task already being driven has one durable winner; a second pass finds
 * nothing because successful resumes leave `running`/terminal.
 */
export async function autoResumeInterruptedTasks(
  opts: AutoResumeOptions,
): Promise<AutoResumeResult> {
  const { operations, breaker, resume, retryRepoPrep } = opts
  const now = opts.now ?? Date.now
  // RFC-187 T13 (Codex P1-7①) — a SECOND wedge shape this sweep must also catch: the
  // human answered a clarify, the answer + its pending continuation row committed, and the
  // daemon died before fire-and-forget `resumeTask` took over. The reaper flips that
  // pending row to `interrupted` but leaves the TASK `awaiting_human` (it only reaps
  // pending/running tasks), so the query above misses it and the answered continuation is
  // wedged forever. Such a task IS resumable: the engine's entry pass revives the killed
  // continuation and the normal adoption drives it. Only tasks with a killed continuation
  // qualify — a task legitimately parked awaiting a human answer has no such row and MUST
  // stay parked.
  // RFC-186 PR-2 (audit §5 F1): turn-engine workgroups (leader_worker /
  // free_collab) are NOW resumable — `resumeTask`→`runTask`→`runWorkgroupEngine`
  // re-derives everything from durable rows, adopts pending host runs, and (PR-2)
  // reconciles a `running` assignment whose node_run is terminal. The old RFC-165
  // exclusion (`!isTurnEngineWorkgroupTask`) that left them `interrupted` forever
  // — the direct cause of 3/10 production tasks wedged permanently — is removed.
  // Single-agent host + dynamic_workflow were already included.
  //
  // RFC-187 T13 — plus the awaiting_human-with-killed-continuation shape above. The join
  // can repeat a task (several killed continuations), and a task could in principle appear
  // in both sets, so merge by id.
  const candidates = await operations.listAutoResumeCandidates()

  // RFC-317 T50（LC-05）—— 一次查出这批候选里谁有 `__repo_prep__` 行。
  // 此前这里根本不看准备行，于是**存量**物化失败的任务行（空路径、无墓碑、也从来
  // 没有过准备行）会被路由去 `retryRepoPrep()`——而 AC-11 的重试入口对它不存在。
  const prepRowTaskIds = await taskIdsWithRepoPrepRow(
    operations,
    candidates.map((candidate) => candidate.id),
  )

  const resumed: string[] = []
  const skipped: string[] = []
  for (const t of candidates) {
    if (opts.taskIds !== undefined && !opts.taskIds.includes(t.id)) continue
    // The failure boundary includes eligibility and accounting. A broken task must
    // neither bypass the breaker nor prevent the next task from getting a driver.
    let preparing = false
    try {
      // RFC-287 G7 / RFC-317 T50: unfinished preparation needs its own retry.
      // No retry port means no attempt. Pruned tasks still follow normal resume.
      preparing =
        taskWorkspacePhase({
          worktreePath: t.worktreePath,
          workspacePruningAt: t.workspacePruningAt,
          workspacePrunedAt: t.workspacePrunedAt,
          hasRepoPrepRow: prepRowTaskIds.has(t.id),
        }) === 'preparing'
      const dispatch = preparing ? retryRepoPrep : resume
      if (dispatch === undefined) {
        log.info('auto-resume skipped a task still awaiting repository preparation', {
          taskId: t.id,
        })
        skipped.push(t.id)
        continue
      }
      if (
        (await isAutoRecoverySuspended(operations, t.id)) ||
        (await recordAutoRecoveryAttempt(operations, t.id, breaker, now())).suspended
      ) {
        skipped.push(t.id)
        continue
      }
      await dispatch(t.id)
      await recordRecoveryEvent(operations, {
        taskId: t.id,
        kind: 'auto-resume',
        reason: preparing ? 'autoResumeOnBoot:repo-prep' : 'autoResumeOnBoot',
        before: { status: t.status },
        after: { status: 'pending' },
        now: now(),
      })
      resumed.push(t.id)
    } catch (err) {
      log.warn(preparing ? 'auto repo-prep retry failed' : 'auto-resume failed', {
        taskId: t.id,
        error: err instanceof Error ? err.message : String(err),
      })
      skipped.push(t.id)
    }
  }
  if (resumed.length > 0 || skipped.length > 0) {
    log.info('boot auto-resume swept interrupted tasks', {
      resumed: resumed.length,
      skipped: skipped.length,
    })
  }
  return { resumed, skipped }
}

export function createTaskAutoResumeCommand(
  deps: Required<Pick<AutoResumeOptions, 'operations' | 'resume' | 'retryRepoPrep'>>,
): TaskAutoResumeCommand {
  const run: TaskAutoResumeCommand['run'] = (command) =>
    autoResumeInterruptedTasks({ ...deps, ...command })
  return Object.freeze<TaskAutoResumeCommand>({
    run,
    async resumeRecovered(command) {
      if (command.taskIds.length > 0) await run(command)
    },
  })
}
