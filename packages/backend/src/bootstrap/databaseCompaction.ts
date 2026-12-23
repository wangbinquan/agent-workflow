// What `agent-workflow db compact` runs (RFC-311 T20): the platform's offline compaction over this home's installed
// database. A file of its own because the command needs nothing else of the command assembly (`commandBootstraps.ts`).
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { getLogicalSchemaContract } from './persistenceSchema'
import { readConfig } from '@/platform/configuration/fileConfiguration'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  compactInstalledDatabase,
  type OfflineCompaction,
} from '@/platform/persistence/offlineCompaction'

export function compactDatabase(): OfflineCompaction {
  return compactInstalledDatabase({
    // `db compact` is an offline maintenance command. A mistyped AGENT_WORKFLOW_HOME must not materialize config.json
    // or emit config bootstrap logs, so the file is only read, and only once a database was found.
    config: () => (readConfig(Paths.config) ?? DEFAULT_CONFIG).database,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract: getLogicalSchemaContract(),
  })
}
