import type { Config } from '@agent-workflow/shared'

/** The settings one round of scheduled tasks goes by; read anew for each round, so a change applies without a restart. */
export type ScheduledTaskConfiguration = Pick<
  Config,
  'scheduledTasksEnabled' | 'scheduledTasksMaxFailures' | 'defaultRuntime'
>

export interface ScheduledTaskConfigurationQuery {
  read(): ScheduledTaskConfiguration | Promise<ScheduledTaskConfiguration>
}
