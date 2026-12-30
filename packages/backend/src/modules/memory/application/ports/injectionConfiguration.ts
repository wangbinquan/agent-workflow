import type { Config } from '@agent-workflow/shared'

/** The setting the memory injection follows: how much memory an agent run gets from each scope. */
export type MemoryInjectionConfiguration = Pick<Config, 'memoryInjectionBudget'>

/** Read again at the start of every agent run, so an edit applies to the next run, also inside a running task. */
export interface MemoryInjectionConfigurationQuery {
  read(): MemoryInjectionConfiguration | Promise<MemoryInjectionConfiguration>
}
