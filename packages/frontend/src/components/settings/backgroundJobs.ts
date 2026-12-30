// What the settings page calls the daemon's background jobs, and where an administrator goes on from one that keeps
// failing (RFC-747). Every table is typed by job: a job that is counted but has no entry here does not compile.

import type { LinkProps } from '@tanstack/react-router'
import type { CountedDaemonJobKey, FailingJobKey, MaintenanceJobKey } from '@agent-workflow/shared'
import type { MaintenanceStandstill } from '@/i18n/failingJobs'

export const MAINTENANCE_JOB_I18N: Record<MaintenanceJobKey, string> = {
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
  'resource-limits': { label: 'settings.tabLimits', to: '/settings', search: { tab: 'limits' } },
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

const isMaintenanceJob = (job: FailingJobKey): job is FailingMaintenanceJobKey =>
  job in MAINTENANCE_STANDSTILL

/** The text keys of a job's name and of what stands still while it fails, and the page to look at. */
export function failingJobTexts(job: FailingJobKey): {
  readonly name: string
  readonly standstill: string
  readonly page: JobPage | null
} {
  return isMaintenanceJob(job)
    ? {
        name: MAINTENANCE_JOB_I18N[job],
        standstill: `failingJobs.maintenance.${MAINTENANCE_STANDSTILL[job]}`,
        page: null,
      }
    : {
        name: `failingJobs.jobs.${job}.name`,
        standstill: `failingJobs.jobs.${job}.standstill`,
        page: JOB_PAGES[job],
      }
}
