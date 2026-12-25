// RFC-739: what a target says about the generation in it — the state it recorded and the receipt it was activated with.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { closeAfter } from '@/platform/contracts/closing'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import { EpochSwitchError } from '../../domain/epochSwitch/model'
import { readEpochTargetEvidence } from './installationProbe'
import type { SwitchDatabases } from './switchDatabases'

export type TargetEvidenceReader = NonNullable<EpochSwitchDependencies['targetEvidence']>
type SqliteTargetReader = (
  generationId: string,
  relativePath: string,
) => ReturnType<TargetEvidenceReader>

export function createTargetEvidence(input: {
  readonly databases: Pick<SwitchDatabases, 'open'>
  readonly sqliteTarget: SqliteTargetReader
}): TargetEvidenceReader {
  return async (generationId, location) => {
    switch (location.kind) {
      case 'sqlite-file':
        return await input.sqliteTarget(generationId, location.relativePath)
      case 'postgresql-target':
        return await closeAfter(input.databases.open(location.profileRef), ({ runtime }) =>
          closeAfter(openConversionTarget({ runtime }), (connection) =>
            readEpochTargetEvidence(connection, generationId),
          ),
        )
    }
  }
}

/** A target file beside the installation's own database. */
export function installationSqliteTarget(appHome: string): SqliteTargetReader {
  return async (generationId, relativePath) => {
    const path = join(appHome, relativePath)
    if (!existsSync(path)) return null
    const database = openSqliteForRead(path)
    try {
      const row = database
        .query(
          'SELECT state, activation_receipt_digest FROM aw_meta_generations WHERE generation_id = ?',
        )
        .get(generationId) as {
        state: 'prepared' | 'active' | 'retired'
        activation_receipt_digest: string | null
      } | null
      return row
        ? { state: row.state, activationReceiptDigest: row.activation_receipt_digest }
        : null
    } finally {
      database.close()
    }
  }
}

/** A hosted job converts into the platform's PostgreSQL database and nothing else. */
export async function hostedSqliteTarget(): Promise<never> {
  throw new EpochSwitchError('v3-hosted-target-provider')
}
