// P-4-04: resource-limit enforcement.
//
// The daemon runs `enforceLimits` on a 1Hz tick. It scans every task in
// `status='running'` and:
//   1. cancels the task with error `task-time-limit-exceeded` when
//      `now - started_at > max_duration_ms`
//   2. cancels the task with error `task-token-limit-exceeded` when
//      `sum(node_runs.tok_total) > max_total_tokens`
//
// Cancellation is best-effort: we call `cancelTask` which signals the
// scheduler's AbortController if one exists. If the daemon was restarted
// orphan logic (P-4-07) has already flipped the row to `interrupted`, this
// tick is a no-op for that task.
//
// RFC-477: moved from services/limits.ts. The policy is task-execution application code over its own ports: task facts
// (`TaskResourceLimitFacts`) and the cancel audit (`TaskResourceLimitAudit`, implemented by system-operations and
// handed in by bootstrap).

import type { TaskRoundFailureNews } from './ports/periodicRounds'
import type { TaskResourceLimitFacts } from './ports/taskResourceLimitFacts'
import type { TaskResourceLimitAudit } from './ports/taskResourceLimitAudit'
import { callRowHumanWait } from './taskResourceUsage'
import { errorText } from '@/platform/errors/errorText'
import { createLogger, type Logger } from '@/platform/logging/logger'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

const log: Logger = createLogger('limits')

export interface EnforceLimitsResult {
  scanned: number
  /** Task ids that were canceled by this tick. */
  canceled: string[]
}

export interface ResourceLimitOperations {
  readonly persistence: TaskResourceLimitFacts & TaskResourceLimitAudit
  readonly cancelTask: (
    taskId: string,
    reason: { readonly summary: string; readonly message: string },
  ) => Promise<void>
}

/** `taskFailed` hears of a task over its limit that this tick could not stop; the tasks after it are still checked. */
export async function enforceLimits(
  operations: ResourceLimitOperations,
  taskFailed: TaskRoundFailureNews,
  now: number = Date.now(),
): Promise<EnforceLimitsResult> {
  // RFC-311 (audit L1-9): this runs at 1Hz — checkOne consumes exactly five
  // scalar columns, but the former select() decoded every running task's
  // workflow_snapshot / inputs / ref_closure_json JSON once per second,
  // forever. (The token SUM below stays per-tick: it only fires for tasks
  // with a configured cap and walks idx_node_runs_task; deferring it would
  // delay the cancel, which is a behavior change this pass must not make.)
  const running = await operations.persistence.listRunningTasks()
  const canceled: string[] = []

  for (const t of running) {
    try {
      const reason = await checkOne(operations.persistence, t, now)
      if (reason === null) continue

      let refusal: { readonly error: unknown } | null = null
      try {
        await operations.cancelTask(t.id, reason)
      } catch (error) {
        // Usually the task ended between the scan and this cancel. Whatever happened, the write below tells whether the
        // task is canceled; one that still runs is scanned again on the next tick.
        log.debug('limit cancel refused', { taskId: t.id, error: String(error) })
        refusal = { error }
      }
      // The cancel above already lands the limit-specific reason in the same write
      // (RFC-368 implementation gate P2-1). This rewrite stays for the race where a
      // concurrent user cancel landed first: RFC-097 (audit S-14): only
      // on rows where the cancel actually landed — a task that reached
      // done/failed between the scan and the cancel keeps its real terminal
      // message instead of being painted over with limit copy, and no limit cancel
      // is counted or audited for it.
      const landed = await operations.persistence.writeLimitReason({
        taskId: t.id,
        summary: reason.summary,
        message: reason.message,
      })
      if (!landed) {
        // A task that ended by itself is not scanned again, and its failure goes with it.
        if (refusal !== null && taskFailed(t.id, refusal.error))
          log.warn('a task over its limit was not stopped', {
            taskId: t.id,
            summary: reason.summary,
            error: recordedFailure(refusal.error, 'job-failed').message,
          })
        continue
      }
      canceled.push(t.id)
      log.warn('limit exceeded', { taskId: t.id, summary: reason.summary })
      // RFC-108 T3 (AR-11): durable audit of the resource-limit cancel.
      await operations.persistence.recordLimitCancellation({
        taskId: t.id,
        reason: reason.summary,
        now,
      })
    } catch (error) {
      log.error('limit enforcement failed for a task', { taskId: t.id, error: errorText(error) })
      taskFailed(t.id, error)
    }
  }

  return { scanned: running.length, canceled }
}

async function checkOne(
  persistence: TaskResourceLimitFacts,
  t: Awaited<ReturnType<TaskResourceLimitFacts['listRunningTasks']>>[number],
  now: number,
): Promise<{ summary: string; message: string } | null> {
  if (typeof t.maxDurationMs === 'number' && t.maxDurationMs > 0) {
    // RFC-207 §3.8 — the accumulated running time, NOT wall clock since creation:
    // a task that sat parked on a question for a week has not been "running" for a
    // week, and killing it the moment a human finally answers is the opposite of
    // what a duration limit is for.
    const elapsed = t.runningMs + (t.runningSince === null ? 0 : now - t.runningSince)
    if (elapsed > t.maxDurationMs) {
      // RFC-243 §4.5 — a parent waiting on a child execution stays 'running'
      // (D6, no status bubbling), so its clock keeps accruing while the child
      // sits on a HUMAN gate. That wait is RFC-207-parked time in spirit:
      //   ① deduct the call rows' accounted human-wait (durable ledger the
      //     call handler keeps in wrapper_progress_json, incl. the live
      //     segment), and
      //   ② while any child is CURRENTLY awaiting_*, defer the kill this tick
      //     (covers the poll-granularity gap of the ledger) — alert only.
      // Both are no-ops for tasks without call rows (single cheap query only
      // on the over-limit path).
      const wait = await callRowHumanWait(persistence, t.id, now)
      const effective = elapsed - wait.waitMs
      if (effective > t.maxDurationMs) {
        if (wait.childAwaiting) {
          log.warn(
            'duration limit exceeded but a child execution awaits human input — kill deferred (RFC-243 §4.5)',
            {
              taskId: t.id,
              elapsed,
              deductedMs: wait.waitMs,
            },
          )
        } else {
          return {
            summary: 'task-time-limit-exceeded',
            message: `task ran ${effective}ms (human-wait deducted), exceeding configured limit ${t.maxDurationMs}ms`,
          }
        }
      }
    }
  }
  if (typeof t.maxTotalTokens === 'number' && t.maxTotalTokens > 0) {
    const total = await persistence.sumTaskTokens(t.id)
    if (total > t.maxTotalTokens) {
      return {
        summary: 'task-token-limit-exceeded',
        message: `task consumed ${total} tokens, exceeding configured limit ${t.maxTotalTokens}`,
      }
    }
  }
  return null
}
