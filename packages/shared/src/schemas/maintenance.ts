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

const FailureReasonSchema = z.object({
  code: z.string(),
  /** At most `FAILURE_MESSAGE_LIMIT` characters; one that was cut has a "…" behind them. */
  message: z.string(),
})
export type FailureReason = z.infer<typeof FailureReasonSchema>

/** A longer reason is cut here; the daemon log has all of it. */
export const FAILURE_MESSAGE_LIMIT = 2_000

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
  reason: FailureReasonSchema.nullable(),
})
export type FailingJob = z.infer<typeof FailingJobSchema>

/** How many more pieces of a job keep failing than the answer lists. */
export const FailingJobsNotListedSchema = z.object({
  job: FailingJobKeySchema,
  /** They fail for the same reason as some that are listed: the `failingRowKey` of those. Absent: for another one. */
  rowKey: z.string().optional(),
  count: z.number().int().positive(),
})
export type FailingJobsNotListed = z.infer<typeof FailingJobsNotListedSchema>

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

/**
 * A webhook that could not be received this many times in a row is set aside. The daemon goes on reporting it but no longer
 * tries it, so from here on its count does not say how often it was tried, and the page must not say so.
 */
export const WEBHOOK_SPOOL_QUARANTINE_AFTER = 5

/** An entry whose job may be one this version has no name for (`ReadMaintenanceStatusSchema`). */
export type FailingEntry = Omit<FailingJob, 'job'> & { readonly job: string }

export const isSetAsideWebhook = ({
  job,
  piece,
  failures,
}: Pick<FailingEntry, 'job' | 'piece' | 'failures'>): boolean =>
  job === 'webhook-spool-replay' &&
  piece !== undefined &&
  failures >= WEBHOOK_SPOOL_QUARANTINE_AFTER

const ID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g
/** The status of an HTTP answer, or any other number. */
const HTTP_STATUS_OR_NUMBER =
  /\b(?:HTTP(?:\/[\d.]+)?|error:|status(?: code)?:?) [1-5]\d\d(?!\d)|\d+/gi

/**
 * A reason without what differs from one piece to the next: the piece's own name (an address also without its `.git`, or
 * with a `/` behind it), ids, and numbers. A code host that is down gives every repository a text of its own, with its
 * address and the milliseconds the try took, and there is one reason all the same. The status of an HTTP answer stays:
 * 403 and 502 are two reasons.
 */
export function commonReason({ code, message }: FailureReason, piece?: string): string {
  const name = (piece ?? '').replace(/\/+$/, '').replace(/\.git$/, '')
  const withoutName =
    name === ''
      ? message
      : message.replace(
          new RegExp(
            `(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.git)?/?(?![\\w-])`,
            'g',
          ),
          '…',
        )
  return JSON.stringify([
    code,
    withoutName
      .replace(ID, '#')
      .replace(HTTP_STATUS_OR_NUMBER, (found) => (/^\d/.test(found) ? '#' : found)),
  ])
}

/**
 * Equal for what stands in one row of the settings page: it fails for the same reason. Webhooks that were set aside stand
 * apart from those still tried, and nothing says that two entries without a reason have the same one.
 */
export const failingRowKey = (entry: FailingEntry): string =>
  entry.reason === null
    ? JSON.stringify([entry.job, entry.piece ?? null])
    : `${isSetAsideWebhook(entry) ? 'set aside ' : ''}${commonReason(entry.reason, entry.piece)}`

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

const ActiveRunSchema = z.object({
  runId: z.string(),
  cycleKey: z.string().nullable(),
  job: MaintenanceJobKeySchema,
  startedAt: z.number().int().nonnegative(),
  counters: MaintenanceCountersSchema,
})
const LastRunSchema = z.object({
  runId: z.string(),
  job: MaintenanceJobKeySchema,
  outcome: z.enum(['succeeded', 'failed', 'deferred']),
  finishedAt: z.number().int().nonnegative(),
  counters: MaintenanceCountersSchema,
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
})
const WaitingRunSchema = z.object({
  runId: z.string(),
  job: MaintenanceJobKeySchema,
  state: z.enum(['pending', 'deferred']),
  since: z.number().int().nonnegative(),
})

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
  active: ActiveRunSchema.nullable(),
  last: LastRunSchema.nullable(),
  /** Runs that wait; a run that failed is no longer waiting (`failingJobs` lists what keeps failing). */
  backlog: z.array(WaitingRunSchema),
  /**
   * What of the background work failed the last time it was tried, the longest failing first: every job that fails as a
   * whole, and of the pieces as many as there is room for. No threshold is applied (`isFailingLongEnough` is the
   * page's), but what keeps failing has the first claim to the room. Optional for older embedded callers.
   */
  failingJobs: z.array(FailingJobSchema).optional(),
  /** The pieces that keep failing and found no room above. */
  failingJobsNotListed: z.array(FailingJobsNotListedSchema).optional(),
})
export type MaintenanceStatus = z.infer<typeof MaintenanceStatusSchema>

/** The entries that can be read: one from a daemon of another version costs itself, not the whole status. */
const readable = <Entry extends z.ZodType>(entry: Entry) =>
  z.array(z.unknown()).transform((all) =>
    all.flatMap((one) => {
      const read = entry.safeParse(one)
      return read.success ? [read.data] : []
    }),
  )
const anyJob = { job: z.string() }

/**
 * The same status as a page reads it, which stays open while the daemon behind it is replaced. A newer daemon has jobs
 * the page does not know: they keep their key. An older one lists runs that failed among the waiting ones.
 */
export const ReadMaintenanceStatusSchema = MaintenanceStatusSchema.extend({
  active: ActiveRunSchema.extend(anyJob).nullable(),
  last: LastRunSchema.extend(anyJob).nullable(),
  backlog: readable(WaitingRunSchema.extend(anyJob)),
  failingJobs: readable(FailingJobSchema.extend(anyJob)).optional(),
  failingJobsNotListed: readable(FailingJobsNotListedSchema.extend(anyJob)).optional(),
})
export type ReadMaintenanceStatus = z.infer<typeof ReadMaintenanceStatusSchema>
