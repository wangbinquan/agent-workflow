import { resolveMemoryInjectionBudget, type MemoryInjectionBudget } from '@agent-workflow/shared'
import type { MemoryInjectionConfigurationQuery } from '@/modules/memory/application/ports/injectionConfiguration'

/** What the agent run that is starting may get from each scope. */
export type MemoryInjectionBudgetSource = () =>
  | MemoryInjectionBudget
  | Promise<MemoryInjectionBudget>

/** The daemon's source: a configuration that cannot be read leaves the default budget in force, not a run without memories. */
export function createMemoryInjectionBudgetSource(
  configuration: MemoryInjectionConfigurationQuery,
): MemoryInjectionBudgetSource {
  return async () => {
    try {
      return resolveMemoryInjectionBudget((await configuration.read()).memoryInjectionBudget)
    } catch {
      return resolveMemoryInjectionBudget()
    }
  }
}
