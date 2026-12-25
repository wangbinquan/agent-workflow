// RFC-395 AD-3: one synchronous head source for runtime, installers and test factories. RFC-739: the assembly states where
// the history files are and which meta tables this release declares; whatever is read or compiled once is kept here.
import {
  readHistoryPostgresqlCatalogs,
  readPostgresqlCatalogOf,
  readSchemaHeadFile,
  readSchemaHistoryFiles,
} from './history/artifacts'
import { HistoryCatalogCache } from './history/catalog'
import type { PostgresqlCatalogArtifact } from './history/catalogModel'
import type { MetaTableDeclaration } from './history/meta'
import { SchemaHistoryError, type HistoryVersion } from './history/types'
import { projectLogicalSchemaContract } from './logicalContract'

export interface SchemaHeadSource {
  /** The lineage, oldest first; its last version is the very object `head` answers. */
  readonly history: (postgresqlMajor?: number) => readonly HistoryVersion[]
  readonly head: (postgresqlMajor?: number) => HistoryVersion
  /** Every catalog of the lineage: a database switch from an old release asks which majors there are. */
  readonly postgresqlCatalogs: () => readonly PostgresqlCatalogArtifact[]
  readonly catalogCache: () => HistoryCatalogCache
}

export function createSchemaHeadSource(input: {
  readonly files: () => Readonly<Record<string, string>>
  readonly metaTables: readonly MetaTableDeclaration[]
}): SchemaHeadSource {
  const { metaTables } = input
  const histories = new Map<number | undefined, readonly HistoryVersion[]>()
  const heads = new Map<number | undefined, HistoryVersion>()
  let listed: Readonly<Record<string, string>> | undefined
  let catalogs: readonly PostgresqlCatalogArtifact[] | undefined
  let cache: HistoryCatalogCache | undefined
  const files = () => (listed ??= input.files())

  const history = (postgresqlMajor?: number): readonly HistoryVersion[] => {
    const known = histories.get(postgresqlMajor)
    if (known) return known
    const versions = readSchemaHistoryFiles(files(), postgresqlMajor, metaTables)
    if (!versions.length)
      throw new SchemaHistoryError('empty', 'embedded epoch-2 history is missing')
    const existingHead = heads.get(postgresqlMajor)
    const lineage =
      existingHead !== undefined &&
      versions.at(-1)!.contract.version === existingHead.contract.version
        ? Object.freeze([...versions.slice(0, -1), existingHead])
        : versions
    histories.set(postgresqlMajor, lineage)
    if (existingHead === undefined) heads.set(postgresqlMajor, lineage.at(-1)!)
    return lineage
  }
  const postgresqlCatalogs = () =>
    (catalogs ??= Object.freeze(
      history().flatMap((version) => readHistoryPostgresqlCatalogs(files(), version, metaTables)),
    ))
  return Object.freeze({
    history,
    head(postgresqlMajor?: number) {
      const known = heads.get(postgresqlMajor)
      if (known) return known
      const head = readSchemaHeadFile(files(), postgresqlMajor, metaTables)
      heads.set(postgresqlMajor, head)
      return head
    },
    postgresqlCatalogs,
    // RFC-704 T1b: nothing is read until a PostgreSQL database is looked at, so a daemon on SQLite pays nothing; then the
    // one catalog of that version and server is read, not the whole lineage.
    catalogCache: () =>
      (cache ??= new HistoryCatalogCache(async (plan, _metaTables, postgresqlMajor) =>
        readPostgresqlCatalogOf(files(), plan, postgresqlMajor),
      )),
  })
}

/** RFC-634 Track A2: the logical contract is compiled on first access; a process that never asks does not pay for it. */
export function createLogicalContractSource(
  schema: Parameters<typeof projectLogicalSchemaContract>[0],
): () => ReturnType<typeof projectLogicalSchemaContract> {
  let contract: ReturnType<typeof projectLogicalSchemaContract> | undefined
  return () => (contract ??= projectLogicalSchemaContract(schema))
}
