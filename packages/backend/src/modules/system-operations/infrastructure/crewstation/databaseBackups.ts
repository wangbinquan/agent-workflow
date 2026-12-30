// RFC-370 v3 V5 — hosted database backups. One building slot; the archive is
// published through the neutral object journal in the same transaction that
// makes the catalog row ready, and released in the same transaction that
// retires it. Pruning is a pure catalog decision: physical unpinning happens in
// the hosted object maintenance job behind the release horizon, so no platform
// outage can block a backup, a prune or a later restore.
// RFC-718: the archive object is downloaded once (size and digest checked) before the row becomes ready; a building row renews its
// `updatedAt` while its builder lives (heartbeat), so a row whose builder is gone fails after HOSTED_BACKUP_STALE_MS even
// in the current execution epoch; the failure cleanup is retried in process; `retire` is a user's delete.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, desc, eq, inArray, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import type { CrewStationStreamObjectStorage } from '@/platform/crewstation/objectStorage'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { WorkflowArchiveExport } from '../../application/ports/backupArchiveMembers'
import { DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { startInterval } from '@/platform/background/intervalTimer'
import type { AdminBackupCoordinatorPort } from '../../application/ports/adminBackupCoordinator'
import type {
  HostedObjectPublications,
  HostedObjectReceipt,
} from '@/platform/content/hostedObjectPublications'
import type { DatabaseBackupMaintenance } from '../../public/commands'
import { BackupOperationError, failuresSinceLastBackup } from '../../domain/backupOperation'
import {
  createHostedDatabaseBackupArchive,
  hostedBackupFileContent,
} from './databaseBackupArtifact'
import {
  HOSTED_BACKUP_HEARTBEAT_MS,
  HOSTED_BACKUP_OWNER,
  HOSTED_BACKUP_STALE_MS,
  hostedBackupReference,
} from './databaseBackupFormat'
import { downloadHostedBackupObject } from './databaseBackupReadBack'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'

/** Settled catalog rows are kept this long for the administrator's history. */
export const HOSTED_BACKUP_HISTORY_MS = 30 * 86_400_000
/** RFC-747: the epoch of a backup that the end of its daemon cut short: it was interrupted, it did not fail. */
const INTERRUPTED_EPOCH = 0
/** RFC-718: in-process attempts of a failed build's cleanup write (then the heartbeat expiry fails the row). */
const CLEANUP_ATTEMPTS = 3
const CLEANUP_RETRY_MS = 1_000

export class HostedBackupWorktreesUnsupportedError extends DomainError {
  constructor() {
    super(
      'hosted-backup-worktrees-unsupported',
      'Hosted backups contain the database only; task workspaces live on CrewStation persistent volumes and are recovered by platform actions.',
      'validation',
      undefined,
    )
    this.name = 'HostedBackupWorktreesUnsupportedError'
  }
}

export function createHostedDatabaseBackups(input: {
  readonly db: PersistenceDb
  readonly fence: CrewStationMutationFence
  readonly publications: HostedObjectPublications
  /** RFC-718: the archive object is downloaded once (size and digest checked) before the row becomes ready. */
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly installation: string
  readonly objectSpaceId: string
  readonly keyFingerprint: string
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly openSource: () => Promise<PostgresqlLogicalSource>
  /** RFC-717: Resource Catalog's workflow YAML export, the hosted archive's only member besides the database. */
  readonly workflows: WorkflowArchiveExport
  readonly assertBornHosted: () => Promise<void>
  /** The active restored generation retains its source backup for its lifetime. */
  readonly protectedBackupIds: () => Promise<readonly string[]>
  readonly workDirectory?: string
  readonly now?: () => number
  /** Infrastructure test seam; production builds the standalone archive. */
  readonly buildArchive?: typeof createHostedDatabaseBackupArchive
  /** RFC-718 test seams: heartbeat period, heartbeat expiry, the cleanup retry's wait, and each renewal's outcome. */
  readonly heartbeatMs?: number
  readonly staleAfterMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly onHeartbeat?: (beat: { readonly renewed: boolean }) => void
}) {
  const now = input.now ?? Date.now
  const buildArchive = input.buildArchive ?? createHostedDatabaseBackupArchive
  const heartbeatMs = input.heartbeatMs ?? HOSTED_BACKUP_HEARTBEAT_MS
  const staleAfterMs = input.staleAfterMs ?? HOSTED_BACKUP_STALE_MS
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms))
  const log = createLogger('hosted-database-backups')
  const session = databaseSessionFor(input.db)
  const write = async <T>(operation: (tx: PersistenceDb) => Promise<T>): Promise<T> => {
    const lease = input.fence.current()
    return session.transaction(async (tx) => {
      await input.fence.assertHeld(tx, lease)
      return operation(tx)
    })
  }
  const retireInTx = async (
    tx: PersistenceDb,
    ids: readonly string[],
    from: readonly ('building' | 'ready')[],
    to: 'failed' | 'released',
  ) => {
    if (ids.length === 0) return 0
    const { hostedDatabaseBackups } = tablesOf(tx)
    const rows = await tx
      .update(hostedDatabaseBackups)
      .set({ state: to, activeSlot: null, updatedAt: now() })
      .where(
        and(
          inArray(hostedDatabaseBackups.id, [...ids]),
          inArray(hostedDatabaseBackups.state, [...from]),
        ),
      )
      .returning({ id: hostedDatabaseBackups.id })
    // A building backup may own a pending archive upload; either way the owner
    // reference ends here and maintenance settles the object.
    await input.publications.release(
      { owner: HOSTED_BACKUP_OWNER, keys: rows.map((row) => row.id) },
      tx,
    )
    return rows.length
  }
  /** A building row of an earlier execution epoch can never complete; neither can one whose heartbeat expired
   * (RFC-718: its builder is gone, in this epoch too). The age is re-checked by the update itself, so a row a live
   * builder renewed meanwhile is kept. */
  const recover = async (): Promise<number> =>
    write(async (tx) => {
      const { hostedDatabaseBackups } = tablesOf(tx)
      const { epoch } = input.fence.current()
      const rows = await tx
        .update(hostedDatabaseBackups)
        .set({
          state: 'failed',
          activeSlot: null,
          epoch: sql`CASE WHEN ${hostedDatabaseBackups.epoch} = ${epoch} THEN ${hostedDatabaseBackups.epoch} ELSE ${INTERRUPTED_EPOCH} END`,
          updatedAt: now(),
        })
        .where(
          and(
            eq(hostedDatabaseBackups.state, 'building'),
            or(
              ne(hostedDatabaseBackups.epoch, epoch),
              lt(hostedDatabaseBackups.updatedAt, now() - staleAfterMs),
            ),
          ),
        )
        .returning({ id: hostedDatabaseBackups.id })
      if (rows.length > 0)
        await input.publications.release(
          { owner: HOSTED_BACKUP_OWNER, keys: rows.map((row) => row.id) },
          tx,
        )
      return rows.length
    })
  /** RFC-718: a building backup renews its row while it lives; a renewal that finds the row no longer building (another
   * process failed it) stops the build. A renewal that fails is retried at the next beat. */
  const startHeartbeat = (id: string) => {
    let lost: Error | null = null
    let beating: Promise<void> | null = null
    const beat = async () => {
      try {
        const renewed = await write(async (tx) => {
          const { hostedDatabaseBackups } = tablesOf(tx)
          return tx
            .update(hostedDatabaseBackups)
            .set({ updatedAt: now() })
            .where(
              and(eq(hostedDatabaseBackups.id, id), eq(hostedDatabaseBackups.state, 'building')),
            )
            .returning({ id: hostedDatabaseBackups.id })
        })
        if (renewed.length === 0) lost = new Error('hosted-backup-no-longer-building')
        input.onHeartbeat?.({ renewed: renewed.length > 0 })
      } catch (error) {
        log.warn('hosted backup heartbeat failed; retrying at the next beat', {
          backupId: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    // RFC-529: the platform's fixed-rate timer (no direct setInterval in a business module).
    const timer = startInterval({
      owner: 'system-operations.hosted-backup-heartbeat',
      everyMs: heartbeatMs,
      tick: () => {
        if (beating !== null || lost !== null) return
        beating = beat().finally(() => {
          beating = null
        })
      },
    })
    return {
      assertBuilding(): void {
        if (lost !== null) throw lost
      },
      async stop(): Promise<void> {
        timer.stop()
        await beating
      },
    }
  }
  /** RFC-718: the failure cleanup is retried in process; when every attempt fails, the heartbeat expiry fails the row. */
  const failBuilding = async (id: string): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      try {
        await write((tx) => retireInTx(tx, [id], ['building'], 'failed'))
        return
      } catch (error) {
        if (attempt >= CLEANUP_ATTEMPTS) {
          log.warn(
            'hosted backup failure cleanup did not commit; the row fails when its heartbeat expires',
            {
              backupId: id,
              attempts: attempt,
              error: error instanceof Error ? error.message : String(error),
            },
          )
          return
        }
        await sleep(CLEANUP_RETRY_MS * attempt)
      }
    }
  }
  /** RFC-718: the uploaded object is downloaded once, to its end; the object client checks its size and SHA-256 against
   * the upload receipt, i.e. against the archive that was built (read back locally by RFC-716 before the upload). */
  const readBack = async (receipt: HostedObjectReceipt): Promise<void> => {
    try {
      await downloadHostedBackupObject({ objects: input.objects, object: receipt })
    } catch (error) {
      throw new BackupOperationError(
        'backup-read-back-failed',
        `hosted backup read-back failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const purgeHistory = async (): Promise<number> =>
    write(async (tx) => {
      const { hostedDatabaseBackups } = tablesOf(tx)
      const rows = await tx
        .delete(hostedDatabaseBackups)
        .where(
          and(
            inArray(hostedDatabaseBackups.state, ['failed', 'released']),
            lte(hostedDatabaseBackups.updatedAt, now() - HOSTED_BACKUP_HISTORY_MS),
          ),
        )
        .returning({ id: hostedDatabaseBackups.id })
      return rows.length
    })

  const backup: AdminBackupCoordinatorPort = {
    async request(options) {
      if (options.includeWorktrees) throw new HostedBackupWorktreesUnsupportedError()
      await recover()
      const id = crypto.randomUUID()
      const kind = options.kind ?? 'manual'
      const createdAt = now()
      await write(async (tx) => {
        const { hostedDatabaseBackups } = tablesOf(tx)
        const active = await tx
          .select({ id: hostedDatabaseBackups.id })
          .from(hostedDatabaseBackups)
          .where(eq(hostedDatabaseBackups.state, 'building'))
          .limit(1)
        if (active.length)
          throw new DomainError(
            'backup-in-progress',
            'A database backup is already running.',
            'conflict',
            undefined,
          )
        // Committed before the snapshot: this opens the backup's horizon window.
        await insertOne(tx, hostedDatabaseBackups, {
          id,
          epoch: input.fence.current().epoch,
          kind,
          state: 'building',
          activeSlot: 'global',
          createdAt,
          updatedAt: createdAt,
        })
      })
      const heartbeat = startHeartbeat(id)
      try {
        const archive = await buildArchive({
          backupId: id,
          kind,
          createdAt,
          installation: input.installation,
          objectSpaceId: input.objectSpaceId,
          keyFingerprint: input.keyFingerprint,
          contract: input.contract,
          metaTables: input.schemaHistory.metaTables,
          source: await input.openSource(),
          workflows: input.workflows,
          db: input.db,
          assertBornHosted: input.assertBornHosted,
          assertAuthority: async () => {
            heartbeat.assertBuilding()
            await write(async () => undefined)
          },
          ...(input.workDirectory === undefined ? {} : { workDirectory: input.workDirectory }),
          now,
        })
        try {
          const { sidecar } = archive
          const content = await hostedBackupFileContent(archive.path)
          heartbeat.assertBuilding()
          const [object] = await input.publications.publish(
            [
              {
                owner: HOSTED_BACKUP_OWNER,
                key: id,
                // Deterministic lifetime: a restored catalog re-adopts this pin.
                attempt: id,
                content,
              },
            ],
            {
              // RFC-718: never ready before the stored object was read back once.
              async readBack([receipt]) {
                heartbeat.assertBuilding()
                await readBack(receipt!)
                heartbeat.assertBuilding()
              },
              async commit(tx, [receipt]) {
                const { hostedDatabaseBackups } = tablesOf(tx)
                const updated = await tx
                  .update(hostedDatabaseBackups)
                  .set({
                    state: 'ready',
                    activeSlot: null,
                    objectId: receipt!.id,
                    sha256: receipt!.sha256,
                    sizeBytes: receipt!.size,
                    schemaDigest: sidecar.schemaDigest,
                    sourceGenerationId: sidecar.sourceGenerationId,
                    contentsJson: JSON.stringify(sidecar.contents),
                    snapshotAt: sidecar.snapshotAt,
                    updatedAt: now(),
                  })
                  .where(
                    and(
                      eq(hostedDatabaseBackups.id, id),
                      eq(hostedDatabaseBackups.state, 'building'),
                    ),
                  )
                  .returning({ id: hostedDatabaseBackups.id })
                if (updated.length !== 1) throw new Error('hosted-backup-no-longer-building')
              },
            },
          )
          return {
            path: hostedBackupReference(object!),
            sizeBytes: object!.size,
            contents: { ...sidecar.contents, db: true, config: true },
            // RFC-716 (additive output fields): the catalog id and the object's digest.
            backupId: id,
            archiveDigest: `sha256:${content.sha256}`,
          }
        } finally {
          archive.dispose()
        }
      } catch (error) {
        await heartbeat.stop()
        await failBuilding(id)
        throw error
      } finally {
        await heartbeat.stop()
      }
    },
    async scheduledFailures() {
      const { hostedDatabaseBackups } = tablesOf(input.db)
      const settled = await input.db
        .select({
          state: hostedDatabaseBackups.state,
          epoch: hostedDatabaseBackups.epoch,
          createdAt: hostedDatabaseBackups.createdAt,
          updatedAt: hostedDatabaseBackups.updatedAt,
        })
        .from(hostedDatabaseBackups)
        .where(
          and(
            eq(hostedDatabaseBackups.kind, 'scheduled'),
            ne(hostedDatabaseBackups.state, 'building'),
          ),
        )
      // A released backup was made and retired later. A failed row keeps no reason.
      return failuresSinceLastBackup(
        settled.filter((row) => row.state !== 'failed').map((row) => row.createdAt),
        settled
          .filter((row) => row.state === 'failed' && row.epoch !== INTERRUPTED_EPOCH)
          .map((row) => ({ startedAt: row.createdAt, endedAt: row.updatedAt, error: null })),
      )
    },
  }

  const maintenance: DatabaseBackupMaintenance = {
    async prune(options) {
      await recover()
      const protectedIds = new Set(await input.protectedBackupIds())
      const { hostedDatabaseBackups } = tablesOf(input.db)
      const ready = await input.db
        .select()
        .from(hostedDatabaseBackups)
        .where(eq(hostedDatabaseBackups.state, 'ready'))
        .orderBy(desc(hostedDatabaseBackups.createdAt), desc(hostedDatabaseBackups.id))
      const scheduled = ready.filter((row) => row.kind === 'scheduled')
      const manual = ready.filter((row) => row.kind === 'manual')
      const cutoff = now() - options.retentionDays * 86_400_000
      const remove = new Set(
        scheduled
          .filter((row, index) => index >= options.retentionCount && row.createdAt <= cutoff)
          .map((row) => row.id),
      )
      if ((options.protectedKeepCount ?? 0) > 0)
        for (const row of manual.slice(options.protectedKeepCount)) remove.add(row.id)
      if ((options.maxTotalBytes ?? 0) > 0) {
        const retained = scheduled.filter((row) => !remove.has(row.id))
        let bytes = retained.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0)
        for (const row of [...retained].reverse()) {
          if (bytes <= options.maxTotalBytes!) break
          if (protectedIds.has(row.id)) continue
          remove.add(row.id)
          bytes -= row.sizeBytes ?? 0
        }
      }
      // Preserve the newest usable backup, and every active restored root,
      // independently of count, age and byte policies.
      if (ready[0]) remove.delete(ready[0].id)
      for (const id of protectedIds) remove.delete(id)
      const deleted =
        remove.size === 0
          ? 0
          : await write((tx) => retireInTx(tx, [...remove], ['ready'], 'released'))
      await purgeHistory()
      return { deleted, kept: ready.length - deleted }
    },
  }

  return {
    backup,
    maintenance,
    recover,
    /** RFC-718: a user's delete (`DELETE /api/backup/:backupId`): only a completed backup that is not the active
     * restore source. Like a prune, it releases the catalog reference; maintenance unpins behind the horizon. */
    async retire(id: string): Promise<void> {
      if ((await input.protectedBackupIds()).includes(id))
        throw new DomainError(
          'backup-restore-source-protected',
          'The backup this database was restored from is retained.',
          'conflict',
          undefined,
        )
      await write(async (tx) => {
        const { hostedDatabaseBackups } = tablesOf(tx)
        const [row] = await tx
          .select({ id: hostedDatabaseBackups.id })
          .from(hostedDatabaseBackups)
          .where(eq(hostedDatabaseBackups.id, id))
          .limit(1)
        if (!row) throw new NotFoundError('backup-not-found', 'The backup does not exist.')
        if ((await retireInTx(tx, [id], ['ready'], 'released')) === 0)
          throw new DomainError(
            'backup-not-ready',
            'Only a completed backup can be removed.',
            'conflict',
            undefined,
          )
      })
    },
  }
}
