// What the settings page calls the daemon's background jobs, and where an administrator goes on from one that keeps
// failing (RFC-747). Every table is typed by job: a job that is counted but has no entry here does not compile.

import type { LinkProps } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import type {
  CountedDaemonJobKey,
  FailingEntry,
  FailingJobKey,
  MaintenanceJobKey,
} from '@agent-workflow/shared'
import type { MaintenanceStandstill } from '@/i18n/failingJobs'

const MAINTENANCE_JOB_I18N: Record<MaintenanceJobKey, string> = {
  worktreeGc: 'settings.maintenance.jobs.worktreeGc',
  webhookDeliveryGc: 'settings.maintenance.jobs.webhookDeliveryGc',
  eventsArchive: 'settings.maintenance.jobs.eventsArchive',
  retentionSweep: 'settings.maintenance.jobs.retentionSweep',
  taskArchive: 'settings.maintenance.jobs.taskArchive',
  backupPrune: 'settings.maintenance.jobs.backupPrune',
  pluginGenerationGc: 'settings.maintenance.jobs.pluginGenerationGc',
  developmentUploadGc: 'settings.maintenance.jobs.developmentUploadGc',
  developmentRetentionSweep: 'settings.maintenance.jobs.developmentRetentionSweep',
  employeeInputGc: 'settings.maintenance.jobs.employeeInputGc',
  intentScratchGc: 'settings.maintenance.jobs.intentScratchGc',
  tokenAuditGc: 'settings.maintenance.jobs.tokenAuditGc',
  workspaceRecovery: 'settings.maintenance.jobs.workspaceRecovery',
  intentRecovery: 'settings.maintenance.jobs.intentRecovery',
  lifecycleInvariants: 'settings.maintenance.jobs.lifecycleInvariants',
  stuckTaskDetector: 'settings.maintenance.jobs.stuckTaskDetector',
  hostedObjectRecovery: 'settings.maintenance.jobs.hostedObjectRecovery',
  humanGateRecovery: 'settings.maintenance.jobs.humanGateRecovery',
  walCheckpoint: 'settings.maintenance.jobs.walCheckpoint',
}

const isKeyOf = <Key extends string>(table: Record<Key, unknown>, key: string): key is Key =>
  Object.hasOwn(table, key)

/** A job of a newer daemon goes by its key. */
export const maintenanceJobName = (t: TFunction, job: string): string =>
  isKeyOf(MAINTENANCE_JOB_I18N, job) ? t(MAINTENANCE_JOB_I18N[job]) : job

type FailingMaintenanceJobKey = Exclude<FailingJobKey, CountedDaemonJobKey>

const MAINTENANCE_STANDSTILL: Record<FailingMaintenanceJobKey, MaintenanceStandstill> = {
  worktreeGc: 'notCleaned',
  webhookDeliveryGc: 'notCleaned',
  eventsArchive: 'notCleaned',
  retentionSweep: 'notCleaned',
  taskArchive: 'notCleaned',
  backupPrune: 'notCleaned',
  pluginGenerationGc: 'notCleaned',
  developmentUploadGc: 'notCleaned',
  developmentRetentionSweep: 'notCleaned',
  employeeInputGc: 'notCleaned',
  intentScratchGc: 'notCleaned',
  tokenAuditGc: 'notCleaned',
  workspaceRecovery: 'notFinished',
  intentRecovery: 'notFinished',
  hostedObjectRecovery: 'notFinished',
  lifecycleInvariants: 'alertsNotUpdated',
  stuckTaskDetector: 'alertsNotUpdated',
  walCheckpoint: 'databaseLogGrows',
}

/** A page an entry links to, under the name the page has anyway. */
export interface JobPage {
  readonly label: string
  readonly to: LinkProps['to']
  readonly search?: LinkProps['search']
}

const RECOVERY_SETTINGS: JobPage = {
  label: 'settings.tabRecovery',
  to: '/settings',
  search: { tab: 'recovery' },
}
const EVENT_CENTER: JobPage = { label: 'nav.events', to: '/events' }
const OBSERVABILITY: JobPage = { label: 'nav.observability', to: '/observability' }

const JOB_PAGES: Record<CountedDaemonJobKey, JobPage | null> = {
  'task-auto-repair': RECOVERY_SETTINGS,
  'task-heartbeat-kill': RECOVERY_SETTINGS,
  'task-orphan-reconcile': null,
  'scheduled-tasks': { label: 'nav.scheduled', to: '/scheduled' },
  'workgroup-room-continuation': null,
  'mcp-runtime-tests': { label: 'nav.mcps', to: '/mcps' },
  'webhook-terminal-control': { ...EVENT_CENTER, search: { tab: 'deliveries' } },
  'human-gate-continuation': null,
  'committed-event-dispatcher': EVENT_CENTER,
  'memory-distill': {
    label: 'memory.tab.distillJobs',
    to: '/memory',
    search: { tab: 'distill-jobs' },
  },
  'digital-employee-os': null,
  'event-center': EVENT_CENTER,
  'webhook-spool-replay': null,
  'fusion-reconcile': { label: 'memory.tab.fusion', to: '/memory', search: { tab: 'fusion' } },
  'resource-limits': null,
  'task-idle-timeout': null,
  // The page that lists the backups and restores one.
  'scheduled-backup': { label: 'settings.tabGc', to: '/settings', search: { tab: 'gc' } },
  'submodule-refresh': { label: 'nav.repos', to: '/repos' },
  'review-experiments': null,
  'process-insight': OBSERVABILITY,
  'development-wake': null,
  'observation-projection': OBSERVABILITY,
  'observation-backfill': OBSERVABILITY,
  'observation-retention': OBSERVABILITY,
  'observation-statistic-jobs': OBSERVABILITY,
  'observation-hint-merger': OBSERVABILITY,
  'observation-version-poller': OBSERVABILITY,
  'hosted-execution-settlement': null,
  'hosted-workspace-command-reconciliation': null,
  'hosted-workspace-lifecycle': null,
  'hosted-recovery-requests': null,
}

/** Where a job's own sentence would claim more than one failing piece of it means, what stands still for that piece. */
const PIECE_STANDSTILL: Partial<Record<string, string>> = {
  'event-center': 'failingJobs.eventNotReceived',
} satisfies Partial<Record<FailingJobKey, string>>

/** The jobs whose pieces are tasks. The containers of a hosted deployment have other owners too, which are no ids. */
const COUNTED_BY_TASK: ReadonlySet<string> = new Set<CountedDaemonJobKey>([
  'task-orphan-reconcile',
  'workgroup-room-continuation',
  'human-gate-continuation',
  'resource-limits',
  'task-idle-timeout',
  'hosted-workspace-lifecycle',
])
const TASK_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

export interface FailingJobTexts {
  readonly name: string
  /** What stands still while it fails; unknown for a job of a newer daemon. */
  readonly standstill: string | null
  readonly page: JobPage | null
  /** The task its piece is. */
  readonly taskId: string | null
}

/** How the page speaks of a job, or of the piece of its work that fails. A job of a newer daemon goes by its key. */
export function failingJobTexts(
  t: TFunction,
  { job, piece }: Pick<FailingEntry, 'job' | 'piece'>,
): FailingJobTexts {
  if (isKeyOf(MAINTENANCE_STANDSTILL, job))
    return {
      name: maintenanceJobName(t, job),
      standstill: t(`failingJobs.maintenance.${MAINTENANCE_STANDSTILL[job]}`),
      page: null,
      taskId: null,
    }
  if (!isKeyOf(JOB_PAGES, job)) return { name: job, standstill: null, page: null, taskId: null }
  return {
    name: t(`failingJobs.jobs.${job}.name`),
    standstill: t(
      (piece !== undefined && PIECE_STANDSTILL[job]) || `failingJobs.jobs.${job}.standstill`,
    ),
    page: JOB_PAGES[job],
    taskId: piece !== undefined && COUNTED_BY_TASK.has(job) && TASK_ID.test(piece) ? piece : null,
  }
}
