// Manual recovery chooses the same neutral installation/configuration ports
// as daemon boot. Local paths remain in the explicit file preparation branch.
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { Paths } from '@/platform/configuration/installationPaths'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import type { MigratedDatabase } from '../application/databaseMigrateCommand'
import type { DatabaseConfigurationPort } from '../application/ports/databaseConfiguration'
import type { DatabaseInstallationPort } from '../application/ports/databaseInstallation'
import { prepareDatabaseProviderForBoot } from '../composition'

export type ManualDatabaseMigrationOptions =
  | {
      readonly kind: 'selected'
      readonly configuration: DatabaseConfigurationPort
      readonly installation: DatabaseInstallationPort<MigratedDatabase>
    }
  | {
      readonly kind: 'file'
      /** RFC-524: the caller selects it (the `migrate` command: the local config file). */
      readonly configuration: DatabaseConfigurationPort
    }

export async function prepareManualDatabaseMigration(
  contract: LogicalSchemaContract,
  liveSchema: RuntimeSchemaBinding,
  options: ManualDatabaseMigrationOptions,
): Promise<MigratedDatabase> {
  const configuration = options.configuration
  // Retain the original read-before-contract/preparation ordering. A selected
  // installation receives this same instance for its later provider activation/re-read.
  const config = await configuration.read()
  if (options.kind === 'selected') {
    return await prepareDatabaseProviderForBoot({
      config,
      contract,
      configuration,
      installation: options.installation,
    })
  }
  const { autoEpochMigration, backupOnMigration } = loadConfig(Paths.config)
  return await prepareDatabaseProviderForBoot({
    config,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract,
    liveSchema,
    lockPath: Paths.lock,
    sqliteOptions: { migrationsFolder: '' },
    autoEpochMigration,
    backupOnMigration,
  })
}
