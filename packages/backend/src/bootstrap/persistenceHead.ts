// RFC-395 AD-3: this release's schema history — where its files are, and the meta tables it declares.
import { resolve } from 'node:path'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { IS_EMBEDDED, SCHEMA_HISTORY_FILES } from '@/platform/embedded/embeddedFiles.generated'
import { schemaHistoryFiles } from '@/platform/persistence/schema/history/artifacts'
import { createSchemaHeadSource } from '@/platform/persistence/schema/schemaHeadSource'

const source = createSchemaHeadSource({
  files: IS_EMBEDDED
    ? () => SCHEMA_HISTORY_FILES
    : () => schemaHistoryFiles(resolve(import.meta.dir, '../../db/schema-history/epoch2')),
  metaTables: EPOCH2_META_TABLES,
})

export const persistenceHistory = source.history
export const persistenceHead = source.head
export const persistencePostgresqlCatalogs = source.postgresqlCatalogs
export const persistenceCatalogCache = source.catalogCache
