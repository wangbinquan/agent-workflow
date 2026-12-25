// RFC-739: the PostgreSQL catalogs this release carries, one per schema version and server major. A SQLite switch never asks
// for them, so they are read at the first question, once; a target's own server decides which one it must match.
import { closeAfter } from '@/platform/contracts/closing'
import {
  HistoryCatalogCache,
  readPostgresqlMajor,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import { postgresqlHistoryConnection } from '@/platform/persistence/schema/history/connection'
import { EpochSwitchError } from '../../domain/epochSwitch/model'
import type { SwitchDatabases } from './switchDatabases'

export interface TargetCatalogs {
  released(): readonly PostgresqlCatalogArtifact[]
  /** The server majors this release has a catalog for. */
  majors(): readonly number[]
  /** The target port tells which target it opened or checked last: its server is the one the next lookup asks. */
  follow(profileRef: string): void
  readonly cache: HistoryCatalogCache
}

export function createTargetCatalogs(input: {
  readonly artifacts: () => readonly PostgresqlCatalogArtifact[]
  readonly databases: Pick<SwitchDatabases, 'open'>
}): TargetCatalogs {
  let artifacts: readonly PostgresqlCatalogArtifact[] | undefined
  let target: string | null = null
  const released = () => (artifacts ??= input.artifacts())
  return {
    released,
    majors: () => released().map((artifact) => artifact.postgresqlMajor),
    follow(profileRef) {
      target = profileRef
    },
    cache: new HistoryCatalogCache(async (plan) => {
      if (target === null) throw new EpochSwitchError('v3-target-profile-missing')
      const major = await closeAfter(input.databases.open(target), ({ runtime }) =>
        readPostgresqlMajor(postgresqlHistoryConnection(runtime.providerPool())),
      )
      const artifact = released().find(
        (candidate) => candidate.planDigest === plan.digest && candidate.postgresqlMajor === major,
      )
      if (!artifact)
        throw new EpochSwitchError('v3-catalog-unavailable', { category: 'catalog-unavailable' })
      return artifact
    }),
  }
}
