// Bind the native baseline mechanism to this binary's embedded schema and metadata roster.
import type { Database } from 'bun:sqlite'
import { persistenceHead } from './persistenceHead'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import {
  createSqliteBaseline as createNativeBaseline,
  ensureSqliteBaselineTemplateFile as ensureNativeBaselineTemplateFile,
  installSqliteBaseline as installNativeBaseline,
  stampHydratedSqliteBaselineMetadata as stampNativeHydratedBaselineMetadata,
  type SqliteBaselineOptions,
} from '@/platform/persistence/sqlite/baseline'
export type { SqliteBaselineOptions } from '@/platform/persistence/sqlite/baseline'
const definition = () => ({ head: persistenceHead(), metaTables: EPOCH2_META_TABLES })
export function createSqliteBaseline(options: SqliteBaselineOptions = {}): Database {
  return createNativeBaseline(definition(), options)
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
