// `agent-workflow migrate` on an installation of its own. RFC-739: the steps are system-operations'
// (`application/databaseMigrateCommand.ts`); the converter is loaded when the command asks for the upgrade.
import { composeLocalMigrateCommand } from '@/modules/system-operations/composition/databaseMigrateCommand'
import { getLogicalSchemaContract, persistenceSchemaBinding } from './persistenceSchema'

export function migrateCommand(): Promise<{ readonly output: string }> {
  return composeLocalMigrateCommand({
    contract: getLogicalSchemaContract(),
    liveSchema: persistenceSchemaBinding,
    runAutomaticUpgrade: () =>
      import('./epochSwitchProgram').then((program) => program.runAutomaticUpgrade({})),
  })()
}
