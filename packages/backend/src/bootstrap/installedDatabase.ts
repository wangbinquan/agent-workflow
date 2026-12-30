// What the commands that use the installed database as it is ask first: nothing is created, prepared or migrated for them.
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { persistenceSchemaBinding } from './persistenceSchema'
import { admitInstalledDatabase } from '@/modules/system-operations/composition/installedDatabase'
import { readConfig } from '@/platform/configuration/fileConfiguration'
import { Paths } from '@/platform/configuration/installationPaths'

/** Only read: a mistyped AGENT_WORKFLOW_HOME gets no config.json. */
export const installedConfiguration = () => readConfig(Paths.config) ?? DEFAULT_CONFIG

/** Whether this release takes the installation in this home at all. */
export const admitInstallation = () => {
  const { autoEpochMigration, database } = installedConfiguration()
  return admitInstalledDatabase({
    config: database,
    generationPointerPath: Paths.databaseGenerationPointer,
    liveSchema: persistenceSchemaBinding,
    autoEpochMigration,
  })
}
