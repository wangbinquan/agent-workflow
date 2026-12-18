// RFC-370 v3 V5 — the backup catalog. Listing uses only the durable rows.
// RFC-718: verification downloads the archive object and reads it back once (`databaseBackupReadBack.ts`: the object
// client's size and SHA-256 check, gzip and tar, the archive's manifest and hosted sidecar), then compares the archive
// with the catalog row. A missing object is `backup-archive-unavailable`; bytes that are not the recorded archive, a
// broken archive or an archive that disagrees with its row are `backup-archive-damaged`. A building row whose heartbeat
// expired is listed as failed (the next request or prune fails it in the database: `databaseBackups.ts` `recover()`).
import { tablesOf } from '@/platform/persistence/sessionTables'
import { desc, eq } from 'drizzle-orm'
import { HostedBackupCatalogSchema, HostedBackupVerificationSchema } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CrewStationStreamObjectStorage } from '@/platform/crewstation/objectStorage'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type { HostedBackupCatalogQueries } from '../../application/ports/adminBackupCoordinator'
import {
  HOSTED_BACKUP_STALE_MS,
  HostedBackupContents,
  hostedBackupHeartbeatExpired,
  hostedBackupReference,
} from './databaseBackupFormat'
import {
  HostedBackupArchiveDamagedError,
  HostedBackupArchiveUnavailableError,
  readBackHostedBackupObject,
  type HostedBackupArchiveFacts,
} from './databaseBackupReadBack'

/** Every difference between the archive and its catalog row (empty: they agree). */
function archiveRowDifferences(
  archive: HostedBackupArchiveFacts,
  row: {
    readonly id: string
    readonly kind: string
    readonly schemaDigest: string
    readonly sourceGenerationId: string
    readonly contents: HostedBackupContents
  },
): string[] {
  const { sidecar } = archive
  const differences: string[] = []
  if (sidecar.backupId !== row.id) differences.push('backup id')
  if (sidecar.kind !== row.kind) differences.push('kind')
  if (sidecar.schemaDigest !== row.schemaDigest) differences.push('schema digest')
  if (sidecar.sourceGenerationId !== row.sourceGenerationId) differences.push('source generation')
  if (
    sidecar.contents.workflows !== row.contents.workflows ||
    sidecar.contents.skills !== row.contents.skills
  )
    differences.push('contents')
  return differences
}

export function createHostedBackupCatalog(input: {
  readonly db: PersistenceDb
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly protectedBackupIds: () => Promise<readonly string[]>
  readonly now?: () => number
  readonly workDirectory?: string
  /** RFC-718 test seam: the heartbeat expiry (`HOSTED_BACKUP_STALE_MS`). */
  readonly staleAfterMs?: number
}): HostedBackupCatalogQueries {
  const now = input.now ?? Date.now
  const staleAfterMs = input.staleAfterMs ?? HOSTED_BACKUP_STALE_MS
  return {
    async list() {
      const protectedIds = new Set(await input.protectedBackupIds())
      const { hostedDatabaseBackups } = tablesOf(input.db)
      const rows = await input.db
        .select()
        .from(hostedDatabaseBackups)
        .orderBy(desc(hostedDatabaseBackups.createdAt), desc(hostedDatabaseBackups.id))
        .limit(101)
      const at = now()
      return HostedBackupCatalogSchema.parse({
        hasMore: rows.length > 100,
        backups: rows.slice(0, 100).map((row) => ({
          id: row.id,
          kind: row.kind,
          state: hostedBackupHeartbeatExpired(row, at, staleAfterMs) ? 'failed' : row.state,
          createdAt: row.createdAt,
          sizeBytes: row.sizeBytes,
          protected: protectedIds.has(row.id),
        })),
      })
    },
    async verify(id) {
      const { hostedDatabaseBackups } = tablesOf(input.db)
      const [row] = await input.db
        .select()
        .from(hostedDatabaseBackups)
        .where(eq(hostedDatabaseBackups.id, id))
        .limit(1)
      if (!row) throw new NotFoundError('backup-not-found', 'The backup does not exist.')
      if (
        row.state !== 'ready' ||
        row.objectId === null ||
        row.sha256 === null ||
        row.sizeBytes === null ||
        row.schemaDigest === null ||
        row.sourceGenerationId === null ||
        row.contentsJson === null
      )
        throw new ConflictError('backup-not-ready', 'Only a completed backup can be verified.')
      const recorded = { id: row.objectId, sha256: row.sha256, size: row.sizeBytes }
      const contents = HostedBackupContents.parse(JSON.parse(row.contentsJson))
      let archive: HostedBackupArchiveFacts
      try {
        archive = await readBackHostedBackupObject({
          objects: input.objects,
          object: recorded,
          ...(input.workDirectory === undefined ? {} : { workDirectory: input.workDirectory }),
        })
      } catch (error) {
        if (error instanceof HostedBackupArchiveUnavailableError)
          throw new ConflictError(
            'backup-archive-unavailable',
            'The backup archive no longer exists in object storage.',
          )
        if (error instanceof HostedBackupArchiveDamagedError)
          throw new ConflictError(
            'backup-archive-damaged',
            `The backup archive in object storage is damaged: ${error.reason}.`,
          )
        throw error
      }
      const differences = archiveRowDifferences(archive, {
        id: row.id,
        kind: row.kind,
        schemaDigest: row.schemaDigest,
        sourceGenerationId: row.sourceGenerationId,
        contents,
      })
      if (differences.length > 0)
        throw new ConflictError(
          'backup-archive-damaged',
          `The backup archive in object storage disagrees with the catalog: ${differences.join(', ')}.`,
        )
      return HostedBackupVerificationSchema.parse({
        backupId: row.id,
        verifiedAt: now(),
        reference: hostedBackupReference(recorded),
        schemaDigest: row.schemaDigest,
        sourceGenerationId: row.sourceGenerationId,
        sizeBytes: row.sizeBytes,
        workflows: contents.workflows,
        skills: contents.skills,
      })
    },
  }
}
