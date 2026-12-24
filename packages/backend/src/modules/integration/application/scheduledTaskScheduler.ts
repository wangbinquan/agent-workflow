// RFC-159/RFC-375 — claim due schedules and run a bounded batch.
// The daemon's `scheduled-tasks` job says when (`DAEMON_CADENCE.scheduledTasks`); whether anything runs is decided here.
// RFC-438：自 services/scheduledTaskScheduler.ts 迁入 integration application；广播改走变更通知端口。

import { computeNextRunAt, ScheduleSpecSchema } from '@agent-workflow/shared'

import type { BuildScheduleLaunch } from './ports/scheduledLaunch'
import type { ScheduledTaskConfigurationQuery } from './ports/scheduledTaskConfiguration'
import {
  fireSchedule,
  type Row,
  type ScheduleAuthorityRuntime,
  type ScheduledTaskOperations,
} from './scheduledTasks'

export const SCHEDULE_MAX_IN_FLIGHT = 32 // R2-a: dispatched-but-not-done cap = backlog bound
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * SELECT ≤`limit` due rows and CAS-advance each `next_run_at` to the next slot
 * strictly after `now` (the claim). A row whose `next_run_at` changed under us
 * (another tick raced) is dropped. Returns the rows we claimed (carrying their
 * pre-advance `next_run_at` = the fired slot). NEVER writes `last_run_at` here
 * (R4-1 — that would self-block the firedAt-guarded display writes).
 */
export async function pollAndClaim(
  operations: ScheduledTaskOperations,
  now: number,
  limit: number,
): Promise<readonly Row[]> {
  return await operations.persistence.pollAndClaim({
    now,
    limit,
    decide(row) {
      try {
        return {
          kind: 'claim',
          nextRunAt: computeNextRunAt(
            ScheduleSpecSchema.parse(JSON.parse(row.scheduleSpec)),
            now,
            row.nextRunAt ?? now,
          ),
        }
      } catch (err) {
        return { kind: 'disable', error: `schedule-spec-invalid: ${msgOf(err)}` }
      }
    },
  })
}

/** Success: reset the streak (unconditional) + write display fields under the firedAt guard. */
async function recordSuccess(
  operations: ScheduledTaskOperations,
  id: string,
  taskId: string,
  firedAt: number,
): Promise<void> {
  await operations.persistence.recordSuccess({
    id,
    taskId,
    firedAt,
    recordedAt: Date.now(),
  })
}

/**
 * Failure: atomic `consecutive_failures + 1` and auto-disable in ONE statement
 * (SET reads OLD values, so `+1 >= max` matches the new count). `WHERE enabled=1
 * RETURNING enabled` makes the auto-disable fire exactly once — only the fire that
 * crosses the threshold sees enabled=1 → 0. Display fields are firedAt-guarded.
 */
async function recordFailure(
  operations: ScheduledTaskOperations,
  id: string,
  message: string,
  firedAt: number,
  maxFailures: number,
  onAutoDisable?: (id: string) => void,
): Promise<void> {
  const result = await operations.persistence.recordFailure({
    id,
    message,
    firedAt,
    maxFailures,
    recordedAt: Date.now(),
  })
  if (result.autoDisabled) onAutoDisable?.(id)
}

async function fireClaimed(
  operations: ScheduledTaskOperations,
  row: Row,
  buildLaunch: BuildScheduleLaunch,
  identityAccess: ScheduleAuthorityRuntime,
  maxFailures: number,
  onAutoDisable?: (id: string) => void,
  defaultRuntime?: string | null,
): Promise<void> {
  const firedAt = row.nextRunAt ?? Date.now() // the claimed slot (pre-advance)
  try {
    const { taskId } = await fireSchedule(
      operations,
      row,
      buildLaunch,
      Date.now(),
      identityAccess,
      { kind: 'automatic', occurrenceAt: firedAt },
      defaultRuntime,
    )
    await recordSuccess(operations, row.id, taskId, firedAt)
    operations.notifications.notify({
      type: 'scheduled.fired',
      id: row.id,
      ownerUserId: row.ownerUserId,
    })
  } catch (err) {
    await recordFailure(operations, row.id, msgOf(err), firedAt, maxFailures, onAutoDisable)
    // A failure changed last_status (and possibly auto-disabled) — refresh the UI.
    operations.notifications.notify({
      type: 'scheduled.updated',
      id: row.id,
      ownerUserId: row.ownerUserId,
    })
  }
}

/** RFC-737: one round of the daemon's `scheduled-tasks` job; nothing runs while scheduled tasks are switched off. */
export function createScheduledTaskRound(input: {
  readonly operations: ScheduledTaskOperations
  readonly identityAccess: ScheduleAuthorityRuntime
  readonly buildLaunch: BuildScheduleLaunch
  readonly configuration: ScheduledTaskConfigurationQuery
}): () => Promise<void> {
  return async () => {
    const current = await input.configuration.read()
    if (current.scheduledTasksEnabled === false) return
    await runDueSchedulesOnce(input.operations, {
      buildLaunch: input.buildLaunch,
      identityAccess: input.identityAccess,
      maxFailures: current.scheduledTasksMaxFailures,
      defaultRuntime: current.defaultRuntime,
    })
  }
}

/** Deterministic single pass (poll+claim+fire, awaiting every fire). */
export async function runDueSchedulesOnce(
  operations: ScheduledTaskOperations,
  opts: {
    buildLaunch: BuildScheduleLaunch
    identityAccess: ScheduleAuthorityRuntime
    now?: number
    maxFailures?: number
    limit?: number
    onAutoDisable?: (id: string) => void
    defaultRuntime?: string | null
  },
): Promise<readonly Row[]> {
  const claimed = await pollAndClaim(
    operations,
    opts.now ?? Date.now(),
    opts.limit ?? SCHEDULE_MAX_IN_FLIGHT,
  )
  for (const row of claimed) {
    await fireClaimed(
      operations,
      row,
      opts.buildLaunch,
      opts.identityAccess,
      opts.maxFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES,
      opts.onAutoDisable,
      opts.defaultRuntime,
    )
  }
  return claimed
}
