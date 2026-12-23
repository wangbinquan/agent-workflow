// Bind the native baseline mechanism to this binary's embedded schema and metadata roster, and build in-memory databases
// from it. Production installs a baseline into a file or copies the template file; only tests deserialize one (RFC-733).
import { Database } from 'bun:sqlite'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import {
  ensureSqliteBaselineTemplateFile as ensureNativeBaselineTemplateFile,
  installSqliteBaseline as installNativeBaseline,
  serializeSqliteBaseline,
  stampHydratedSqliteBaselineMetadata as stampNativeHydratedBaselineMetadata,
  type SqliteBaselineOptions,
} from '@/platform/persistence/sqlite/baseline'
export type { SqliteBaselineOptions } from '@/platform/persistence/sqlite/baseline'
type BaselineDefinition = Parameters<typeof installNativeBaseline>[0]
const definition = () => ({ head: persistenceHead(), metaTables: EPOCH2_META_TABLES })
/** Deserialize a pre-serialized SQLite baseline template and stamp per-instance metadata. */
export function hydrateSqliteBaseline(
  definition: BaselineDefinition,
  serialized: Uint8Array,
  options: SqliteBaselineOptions = {},
): Database {
  const database = Database.deserialize(serialized)
  try {
    stampNativeHydratedBaselineMetadata(definition, database, options)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}
/** Deserialize copies the template; connection-local FK enforcement is set on every copy. */
export function createSqliteBaselineFor(
  definition: BaselineDefinition,
  options: SqliteBaselineOptions = {},
): Database {
  return hydrateSqliteBaseline(definition, serializeSqliteBaseline(definition), options)
}
export function createSqliteBaseline(options: SqliteBaselineOptions = {}): Database {
  return createSqliteBaselineFor(definition(), options)
}
export function installSqliteBaseline(
  database: Database,
  options: SqliteBaselineOptions = {},
): void {
  installNativeBaseline(definition(), database, options)
}
export function ensureSqliteBaselineTemplateFile(): string | null {
  return ensureNativeBaselineTemplateFile(definition())
}
export function stampHydratedSqliteBaselineMetadata(
  database: Database,
  options: SqliteBaselineOptions = {},
): void {
  stampNativeHydratedBaselineMetadata(definition(), database, options)
}
