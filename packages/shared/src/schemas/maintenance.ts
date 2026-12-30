// RFC-338 — maintenance scheduling and status contracts shared by the daemon
// and Settings. Heavy cleanup can keep the historical hourly cadence or run
// once at an explicit IANA wall-clock time. Correctness/recovery jobs do not
// consume this schedule.

import { z } from 'zod'
import { isValidIanaTz } from '../scheduleTime'

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export const MaintenanceScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('hourly') }),
  z.object({
    kind: z.literal('daily'),
    at: z.string().regex(HHMM_RE, 'invalid-time'),
    timezone: z.string().min(1).refine(isValidIanaTz, { message: 'invalid-timezone' }),
  }),
])
export type MaintenanceSchedule = z.infer<typeof MaintenanceScheduleSchema>

export const MAINTENANCE_JOB_KEYS = [
  'worktreeGc',
  'webhookDeliveryGc',
  'eventsArchive',
  'retentionSweep',
  'taskArchive',
  'backupPrune',
  'pluginGenerationGc',
  'developmentUploadGc',
  'developmentRetentionSweep',
  'employeeInputGc',
  'intentScratchGc',
  'tokenAuditGc',
  'workspaceRecovery',
  'intentRecovery',
  'lifecycleInvariants',
  'stuckTaskDetector',
  'hostedObjectRecovery',
  'humanGateRecovery',
  'walCheckpoint',
] as const

export const MaintenanceJobKeySchema = z.enum(MAINTENANCE_JOB_KEYS)
export type MaintenanceJobKey = z.infer<typeof MaintenanceJobKeySchema>

/**
 * The daemon's own background jobs whose failures are counted (RFC-747). The backend decides for every job it declares
 * whether it is counted, and is held to this list by type: one key too many or too few does not compile there.
 */
export const COUNTED_DAEMON_JOB_KEYS = [
  'task-auto-repair',
  'task-heartbeat-kill',
  'task-orphan-reconcile',
  'scheduled-tasks',
  'workgroup-room-continuation',
  'mcp-runtime-tests',
  'webhook-terminal-control',
  'human-gate-continuation',
  'committed-event-dispatcher',
  'memory-distill',
  'digital-employee-os',
  'event-center',
  'webhook-spool-replay',
  'fusion-reconcile',
  'resource-limits',
  'task-idle-timeout',
  'scheduled-backup',
  'submodule-refresh',
  'review-experiments',
  'process-insight',
  'development-wake',
  'observation-projection',
  'observation-backfill',
  'observation-retention',
  'observation-statistic-jobs',
  'observation-hint-merger',
  'observation-version-poller',
  'hosted-execution-settlement',
  'hosted-workspace-command-reconciliation',
  'hosted-workspace-lifecycle',
  'hosted-recovery-requests',
] as const
export type CountedDaemonJobKey = (typeof COUNTED_DAEMON_JOB_KEYS)[number]

/** `humanGateRecovery` only names rows written by older releases; nothing runs it, so it can never fail. */
export const FailingJobKeySchema = z.enum([
  ...COUNTED_DAEMON_JOB_KEYS,
  ...MaintenanceJobKeySchema.exclude(['humanGateRecovery']).options,
])
export type FailingJobKey = z.infer<typeof FailingJobKeySchema>

/** One thing that failed the last time it was tried: a whole job, or one piece of its work. */
export const FailingJobSchema = z.object({
  job: FailingJobKeySchema,
  /** What of the job fails, as the administrator reads it (a repository address, a task id); absent: the whole job. */
  piece: z.string().optional(),
  /** Failures in a row; one success drops the entry. */
  failures: z.number().int().positive(),
  firstFailedAt: z.number().int().nonnegative(),
  lastFailedAt: z.number().int().nonnegative(),
  /** The last failure's reason; `null` when the record it was read from holds none. */
  reason: z.object({ code: z.string(), message: z.string() }).nullable(),
})
export type FailingJob = z.infer<typeof FailingJobSchema>

/** A job that runs every second fails three times in three seconds, so the count alone does not say "keeps failing". */
export const FAILING_JOB_THRESHOLD = { failures: 3, spanMs: 60_000 } as const

export function isFailingLongEnough(
  entry: Pick<FailingJob, 'failures' | 'firstFailedAt' | 'lastFailedAt'>,
): boolean {
  return (
    entry.failures >= FAILING_JOB_THRESHOLD.failures &&
    entry.lastFailedAt - entry.firstFailedAt >= FAILING_JOB_THRESHOLD.spanMs
  )
}

export const MaintenanceJobClassSchema = z.enum(['cleanup', 'recovery', 'checkpoint'])
export type MaintenanceJobClass = z.infer<typeof MaintenanceJobClassSchema>

export const MaintenanceWorkerStateSchema = z.enum(['starting', 'ready', 'degraded', 'stopped'])
export type MaintenanceWorkerState = z.infer<typeof MaintenanceWorkerStateSchema>

const MaintenanceCountersSchema = z.record(z.string(), z.number().finite())

export const DatabaseRuntimeTelemetrySchema = z.object({
  version: z.literal(1),
  provider: z.enum(['sqlite', 'postgresql']),
  poolWait: z
    .object({
      windowMs: z.number().int().positive(),
      sampleCount: z.number().int().nonnegative(),
      acquiredCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      p50Ms: z.number().finite().nonnegative(),
      p95Ms: z.number().finite().nonnegative(),
      maxMs: z.number().finite().nonnegative(),
    })
    .nullable(),
})
export type DatabaseRuntimeTelemetry = z.infer<typeof DatabaseRuntimeTelemetrySchema>

export const MaintenanceStatusSchema = z.object({
  version: z.literal(1),
  worker: z.object({
    state: MaintenanceWorkerStateSchema,
    lastHeartbeatAt: z.number().int().nonnegative().nullable(),
    error: z.string().nullable(),
  }),
  /** Rolling main-thread timer gap; optional for older embedders. */
  eventLoop: z
    .object({
      samplePeriodMs: z.number().int().positive(),
      windowMs: z.number().int().positive(),
      sampleCount: z.number().int().nonnegative(),
      maxGapMs: z.number().finite().nonnegative(),
    })
    .optional(),
  /** Provider mechanism telemetry; optional for older embedded callers. */
  database: DatabaseRuntimeTelemetrySchema.optional(),
  schedule: MaintenanceScheduleSchema,
  nextRunAt: z.number().int().nonnegative().nullable(),
  active: z
    .object({
      runId: z.string(),
      cycleKey: z.string().nullable(),
      job: MaintenanceJobKeySchema,
      startedAt: z.number().int().nonnegative(),
      counters: MaintenanceCountersSchema,
    })
    .nullable(),
  last: z
    .object({
      runId: z.string(),
      job: MaintenanceJobKeySchema,
      outcome: z.enum(['succeeded', 'failed', 'deferred']),
      finishedAt: z.number().int().nonnegative(),
      counters: MaintenanceCountersSchema,
      errorCode: z.string().optional(),
      errorMessage: z.string().optional(),
    })
    .nullable(),
  /** Runs that wait; a run that failed is no longer waiting (`failingJobs` lists what keeps failing). */
  backlog: z.array(
    z.object({
      runId: z.string(),
      job: MaintenanceJobKeySchema,
      state: z.enum(['pending', 'deferred']),
      since: z.number().int().nonnegative(),
    }),
  ),
  /**
   * Every background job, or piece of one, that failed the last time it was tried, the longest failing first. No
   * threshold is applied here (`isFailingLongEnough` is the page's); optional for older embedded callers.
   */
  failingJobs: z.array(FailingJobSchema).optional(),
})
export type MaintenanceStatus = z.infer<typeof MaintenanceStatusSchema>
