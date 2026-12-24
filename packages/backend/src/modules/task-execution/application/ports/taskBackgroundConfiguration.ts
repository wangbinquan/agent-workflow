import type { Config } from '@agent-workflow/shared'

/** Settings facts that Task Execution's start-up recovery and periodic rounds go by. */
export type TaskBackgroundConfiguration = Pick<
  Config,
  | 'autoRepair'
  | 'maxAutoRecoveriesPerWindow'
  | 'autoRecoveryWindowMs'
  | 'autoKillStalledChild'
  | 'heartbeatStallMs'
  | 'periodicOrphanReconcileMs'
  | 'autoResumeOnBoot'
>

export interface TaskBackgroundConfigurationQuery {
  read(): TaskBackgroundConfiguration | Promise<TaskBackgroundConfiguration>
}
