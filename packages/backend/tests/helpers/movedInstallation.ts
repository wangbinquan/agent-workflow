// RFC-349 moved an installation from SQLite to PostgreSQL and left the manifest of the move behind, with the digest of the
// archive it kept: the tables that have no place on PostgreSQL. RFC-739: a switch finds that archive through the pointer the
// installation had when the switch began.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { createDatabaseMigrationManifest } from '@/modules/system-operations/domain/databaseMigration'
import type { EpochSwitchJournalPayload } from '@/modules/system-operations/domain/epochSwitch/model'
import { writeDatabaseGenerationAtomic } from '@/platform/persistence/generationStore'
import { bytesDigest, valueDigest } from '@/platform/persistence/migration/conversion/digest'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'

const OPERATION = 'dbm_moved_to_postgresql'
const SCHEMA = valueDigest('the schema of the moved installation')

/** Where the move left its archive, and the pointer as a journal records it. `archiveDigest` is null when it kept none. */
export function movedToPostgresql(
  appHome: string,
  archiveDigest: string | null,
): {
  readonly archiveRoot: string
  readonly pointer: EpochSwitchJournalPayload['source']['pointer']
} {
  const archiveRoot = join(appHome, 'database-migrations', OPERATION)
  mkdirSync(archiveRoot, { recursive: true })
  const { payload: begun } = createDatabaseMigrationManifest({
    operationId: OPERATION,
    idempotencyKey: 'moved-to-postgresql',
    sourceGenerationId: 'dbg_original_sqlite',
    sourceSchemaDigest: SCHEMA,
    sourceDatabaseFingerprint: 'sqlite:original',
    target: PostgresqlDatabaseConfigSchema.parse({ provider: 'postgresql', urlEnv: 'MOVED_URL' }),
    ownerId: 'dbo_moved_to_postgresql',
    ownerLeaseExpiresAt: 60_000,
    tableCounts: { source: 222, active: 216, archiveOnly: 6 },
    now: 1,
  })
  const payload = {
    ...begun,
    phase: 'accepting-writes' as const,
    legacyArchiveDigest: archiveDigest,
  }
  const manifest = { payload, digest: valueDigest(payload) }
  writeFileSync(join(archiveRoot, 'manifest.json'), canonicalSchemaJson(manifest))
  const pointerPath = join(appHome, 'database-generation.json')
  writeDatabaseGenerationAtomic({
    pointerPath,
    payload: {
      version: 1,
      generationId: 'dbg_moved_to_postgresql',
      provider: 'postgresql',
      operationId: OPERATION,
      schemaDigest: SCHEMA,
      manifestDigest: manifest.digest,
      activatedAt: 1,
    },
  })
  const bytes = readFileSync(pointerPath)
  return {
    archiveRoot,
    pointer: { bytesBase64: bytes.toString('base64'), digest: bytesDigest(bytes) },
  }
}
