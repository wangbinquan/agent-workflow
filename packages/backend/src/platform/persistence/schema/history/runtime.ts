import type { HistoryVersion } from './types'
import type { MetaTableDeclaration } from './meta'
import { HistoryCatalogCache, postgresqlCatalogLoader } from './catalog'

/**
 * The binary's schema history: its head, the lineage, the PostgreSQL catalogs and the epoch-2 meta tables. RFC-549: the
 * composition root hands it in (bootstrap's `persistenceSchemaBinding.history`); platform never reads it from module state.
 */
export interface SchemaHistoryRuntime {
  readonly head: () => HistoryVersion
  readonly metaTables: readonly MetaTableDeclaration[]
  /** The oldest installed version this binary brings up (`upgradableFrom`); null brings up every one. */
  readonly floor: () => number | null
  /**
   * The lineage, oldest first. Given a PostgreSQL major, every version must carry the catalog of that major, or the call
   * throws `catalog-postgresql-major` (RFC-744: the upgrade stores it with each row, for older binaries to open).
   */
  readonly history?: ((postgresqlMajor?: number) => readonly HistoryVersion[]) | undefined
  readonly catalogCache?: (() => HistoryCatalogCache) | undefined
}
export function runtimeHistoryAdmission(
  runtime: Pick<SchemaHistoryRuntime, 'head' | 'metaTables' | 'catalogCache'>,
) {
  const binary = runtime.head()
  return {
    binary,
    metaTables: runtime.metaTables,
    catalogCache:
      runtime.catalogCache?.() ??
      new HistoryCatalogCache(
        postgresqlCatalogLoader(binary.postgresqlCatalog ? [binary.postgresqlCatalog] : []),
      ),
  }
}
