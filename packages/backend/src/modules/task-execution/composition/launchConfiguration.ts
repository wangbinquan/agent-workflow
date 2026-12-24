import { resolveTaskStartLaunchConfiguration } from '../application/launchConfiguration'
import type { TaskLaunchConfigurationQueries } from '../application/ports/taskLaunchConfiguration'

/** What a drive starts with, read from the configuration as it stands at that moment. Composing it reads nothing. */
export function composeTaskLaunchConfiguration(queries: TaskLaunchConfigurationQueries) {
  return Object.freeze({ start: () => resolveTaskStartLaunchConfiguration(queries) })
}
