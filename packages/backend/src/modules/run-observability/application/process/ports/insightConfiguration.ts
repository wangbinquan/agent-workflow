import type { Config } from '@agent-workflow/shared'

export type ProcessInsightConfiguration = Pick<Config, 'processInsightSchedule'>

/** Whether analyses are also queued on a schedule; read at each look, so an edit applies without a restart. */
export interface ProcessInsightConfigurationQuery {
  read(): ProcessInsightConfiguration | Promise<ProcessInsightConfiguration>
}
