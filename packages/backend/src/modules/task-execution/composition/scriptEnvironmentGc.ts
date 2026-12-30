import { createLogger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ScriptEnvironmentFiles } from '../application/ports/scriptEnvironments'
import { createScriptEnvironmentGcCommand } from '../application/scriptEnvironmentGc'
import { createScriptEnvironmentUse } from '../infrastructure/scriptEnvironmentUse'

/** The standalone worker's files. */
export { createFileScriptEnvironments } from '../infrastructure/local/fileScriptEnvironments'

export function composeScriptEnvironmentGcCommand(
  db: PersistenceDb,
  files: ScriptEnvironmentFiles,
) {
  return createScriptEnvironmentGcCommand({
    files,
    use: createScriptEnvironmentUse(db),
    log: createLogger('script-environment-gc'),
  })
}
