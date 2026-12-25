// RFC-739: the proof behind an operator's "this table is empty, archive it" — counted in the source itself, before anything
// is planned on that word.
import { Database } from 'bun:sqlite'
import { closeAfter } from '@/platform/contracts/closing'
import { captureLiveSqliteSnapshot } from '@/platform/persistence/migration/freeze/liveSnapshot'
import type { EpochSourceLocation } from '@/platform/persistence/migration/run/types'
import { collectSourceFingerprint } from '@/platform/persistence/migration/sourceCatalog'
import { tableCatalogDigest } from '@/platform/persistence/migration/sourceDispositions'
import { postgresqlHistoryConnection } from '@/platform/persistence/schema/history/connection'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import { EpochSwitchError } from '../../domain/epochSwitch/model'
import type { SwitchDatabases } from '../epochSwitch/switchDatabases'

async function countSourceTables(
  databases: Pick<SwitchDatabases, 'source'>,
  source: EpochSourceLocation,
  operationRoot: string,
) {
  if (source.kind === 'sqlite-file')
    return await closeAfter(captureLiveSqliteSnapshot({ ...source, operationRoot }), (snapshot) => {
      // RFC-398 allow-list: captureLiveSqliteSnapshot just used VACUUM INTO.
      const database = new Database(snapshot.path, { readonly: true })
      try {
        return collectSourceFingerprint(database)
      } finally {
        database.close()
      }
    })
  const server = databases.source(source)
  if (server)
    return await closeAfter(server, async ({ runtime }) => {
      const connection = await runtime.providerPool().reserve()
      try {
        return await collectSourceFingerprint(postgresqlHistoryConnection(connection))
      } finally {
        connection.release()
      }
    })
  throw new EpochSwitchError('v3-backup-empty-table-decisions-require-source-catalog', {
    category: 'source-blocked',
  })
}

export function createEmptyTableProof(
  databases: Pick<SwitchDatabases, 'source'>,
): NonNullable<EpochSwitchDependencies['resolveEmptyTables']> {
  return async ({ source, decisions, operationRoot }) => {
    if (!decisions.length) return []
    const fingerprint = await countSourceTables(databases, source, operationRoot)
    return decisions.map((decision) => {
      if (fingerprint.tableRows[decision.table] !== 0)
        throw new EpochSwitchError('v3-empty-table-not-empty', { category: 'source-blocked' })
      return {
        ...decision,
        catalogDigest: tableCatalogDigest(fingerprint, decision.table),
        disposition: 'archived' as const,
      }
    })
  }
}
