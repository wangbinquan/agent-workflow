// What `agent-workflow db compact` runs (RFC-311 T20): the platform's offline compaction over this home's installed
// database. A file of its own because the command needs nothing else of the command assembly (`commandBootstraps.ts`).
import { admitInstallation, installedConfiguration } from './installedDatabase'
import { getLogicalSchemaContract } from './persistenceSchema'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  compactInstalledDatabase,
  type OfflineCompaction,
} from '@/platform/persistence/offlineCompaction'

export async function compactDatabase(): Promise<OfflineCompaction> {
  await admitInstallation()
  return compactInstalledDatabase({
    config: () => installedConfiguration().database,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract: getLogicalSchemaContract(),
  })
}
