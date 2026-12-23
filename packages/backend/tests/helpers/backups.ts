// RFC-716 — test helpers over the backup use cases. Before RFC-716 tests called platform's `createBackup`, `rawCopyDb`
// and `maybePreMigrationBackup`, which wrote straight to the final file name; these helpers go through the same
// publication the product uses (staging, read-back, no-clobber publication, receipt), so every archive a test makes is
// one the catalog sees as verified.
import { join } from 'node:path'
import { ulid } from 'ulid'
import { gzipSync } from 'node:zlib'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import {
  assembleRawDbPayload,
  type RawDbPayload,
} from '@/platform/persistence/sqlite/rawDbSnapshot'
import { projectPublishedBackup } from '@/modules/system-operations/application/backupOperations'
import type { AdminBackupReceipt } from '@/modules/system-operations/domain/backup'
import type { BackupReceipt } from '@/modules/system-operations/domain/backupOperation'
import { createLocalBackupStore } from '@/modules/system-operations/infrastructure/local/backupCatalog'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import {
  createSqliteBackupSnapshot,
  portablePayloadSummary,
} from '@/modules/system-operations/infrastructure/local/sqliteBackupSnapshot'
import {
  assemblePortableBackupPayload,
  type AssemblePortableBackupPayloadOptions,
} from '@/modules/system-operations/infrastructure/local/portableBackupPayload'
import type { WorktreeCaptureSummary } from '@/modules/system-operations/application/ports/backupArchiveMembers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import {
  createPostgresqlBackupSnapshot,
  type CreatePostgresqlBackupSnapshotOptions,
} from '@/modules/system-operations/infrastructure/postgresqlAdminBackupCoordinator'
import { Paths } from '@/platform/configuration/installationPaths'

export interface TestBackupOptions {
  readonly contract: LogicalSchemaContract
  readonly db: DbClient
  readonly kind?: 'manual' | 'scheduled'
  readonly includeWorktrees?: boolean
  /** Defaults to Paths.root (as platform's createBackup did). */
  readonly appHome?: string
  /** A fixed clock (deterministic file names). */
  readonly now?: number
}

const noCheckpoint = async () => undefined

/** A database handle for assemblies whose members read none (any use is a test bug). */
const NO_DATABASE = new Proxy({} as PersistenceDb, {
  get(_target, property) {
    throw new Error(`this test assembly reads no database (accessed ${String(property)})`)
  },
})

/** A SQLite portable backup through the backup use case (no preparation participant). */
export async function createBackup(
  options: TestBackupOptions,
): Promise<AdminBackupReceipt & { readonly receipt: BackupReceipt }> {
  const appHome = options.appHome ?? Paths.root
  const published = await createLocalBackupOperations({
    appHome,
    snapshot: () =>
      createSqliteBackupSnapshot({
        appHome,
        contract: options.contract,
        db: options.db,
        // RFC-717: the owners' archive members, as bootstrap binds them.
        members: composeBackupArchiveMembers(),
      }),
    checkpoint: noCheckpoint,
    ...(options.now === undefined ? {} : { now: () => options.now! }),
  }).request(
    { includeWorktrees: options.includeWorktrees === true, kind: options.kind ?? 'manual' },
    { origin: 'internal', requestId: null },
    { prepare: false },
  )
  return { ...projectPublishedBackup(published), receipt: published.receipt }
}

export interface TestRawCopyOptions {
  readonly kind: 'pre-migration' | 'pre-restore'
  readonly appHome: string
  readonly dbPath?: string
  readonly now?: number
  readonly checkpoint?: boolean
  /** The file name stem (defaults to the kind). */
  readonly filenameStem?: string
}

/** A raw copy through the publication (what platform's `rawCopyDb` did, now staged, read back and receipted). */
export async function rawCopy(options: TestRawCopyOptions): Promise<{
  readonly path: string
  readonly sizeBytes: number
  readonly copied: RawDbPayload['copied']
  readonly checkpointed: boolean
  readonly receipt: BackupReceipt
}> {
  const createdAt = options.now ?? Date.now()
  const dbPath = options.dbPath ?? join(options.appHome, 'db.sqlite')
  let payload: RawDbPayload | undefined
  const published = await createLocalBackupStore({
    appHome: options.appHome,
    checkpoint: noCheckpoint,
  }).publish({
    backupId: `bkp_${ulid()}`,
    kind: options.kind,
    fileStem: options.filenameStem ?? options.kind,
    stamp: 'iso',
    createdAt,
    provider: 'sqlite',
    request: { origin: 'internal', requestId: null },
    source: { generationId: null, pointerDigest: null },
    restoreOperationId: null,
    async assemble(root) {
      payload = assembleRawDbPayload({
        root,
        kind: options.kind,
        appHome: options.appHome,
        dbPath,
        createdAt,
        ...(options.checkpoint === undefined ? {} : { checkpoint: options.checkpoint }),
      })
      return {
        manifest: {
          manifestVersion: 1,
          kind: payload.manifest.kind,
          appVersion: payload.manifest.appVersion,
          createdAt: payload.manifest.createdAt,
          provider: 'sqlite',
          schemaDigest: null,
          sourceGenerationId: null,
          migration: payload.manifest.migration,
        },
        members: {
          db: payload.copied.db,
          config: false,
          skillsFiles: 0,
          workflows: null,
          worktrees: null,
        },
        snapshotAt: createdAt,
        sourceIntegrity: payload.integrity,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  })
  return {
    path: published.path,
    sizeBytes: published.receipt.sizeBytes,
    copied: payload!.copied,
    checkpointed: payload!.checkpointed,
    receipt: published.receipt,
  }
}

/** The pre-migration copy the boot preparation asks for (System Operations' policy), as platform's port calls it. */
export async function preMigrationCopy(options: {
  readonly appHome: string
  readonly dbPath: string
  readonly enabled?: boolean
  readonly recordedVersion: number | null
  readonly binaryVersion: number
  readonly corruption?: { readonly errors: readonly string[] } | null
  readonly now?: number
}): Promise<void> {
  await createLocalBackupOperations({
    appHome: options.appHome,
    preMigrationEnabled: options.enabled !== false,
    checkpoint: noCheckpoint,
    ...(options.now === undefined ? {} : { now: () => options.now! }),
  }).preMigrationCopy({
    appHome: options.appHome,
    dbPath: options.dbPath,
    recordedVersion: options.recordedVersion,
    binaryVersion: options.binaryVersion,
    corruption: options.corruption ?? null,
  })
}

/**
 * A PostgreSQL portable backup through the backup use case (what `createPostgresqlProviderBackup` did). RFC-717: the
 * members default to the owners' participants as bootstrap binds them.
 */
export async function createPostgresqlBackup(
  options: Omit<CreatePostgresqlBackupSnapshotOptions, 'members'> & {
    readonly members?: CreatePostgresqlBackupSnapshotOptions['members']
    readonly headContract?: LogicalSchemaContract
    readonly kind?: 'manual' | 'scheduled'
    readonly includeWorktrees?: boolean
    readonly now?: number
  },
): Promise<AdminBackupReceipt & { readonly receipt: BackupReceipt }> {
  const published = await createLocalBackupOperations({
    appHome: options.appHome,
    snapshot: () =>
      createPostgresqlBackupSnapshot({
        ...options,
        members: options.members ?? composeBackupArchiveMembers(),
      }),
    checkpoint: noCheckpoint,
    ...(options.now === undefined ? {} : { now: () => options.now! }),
  }).request(
    { includeWorktrees: options.includeWorktrees === true, kind: options.kind ?? 'manual' },
    { origin: 'internal', requestId: null },
    { prepare: false },
  )
  return { ...projectPublishedBackup(published), receipt: published.receipt }
}

/**
 * What platform's `createPortableBackupArchive` did (one portable archive from a custom database export), now through
 * the publication: the payload is assembled into the staging root, read back and published with a receipt. RFC-717: the
 * custom workflow / worktree producers stand in for those members; the skills tree is the real member's (as before).
 */
export async function createPortableBackupArchive(options: {
  readonly appHome: string
  readonly kind?: 'manual' | 'scheduled'
  readonly includeWorktrees?: boolean
  readonly now?: number
  readonly application: {
    exportWorkflows(destination: string): Promise<number>
    captureWorktrees(stagingDirectory: string): Promise<WorktreeCaptureSummary | void>
  }
  readonly exportDatabase: AssemblePortableBackupPayloadOptions['exportDatabase']
}): Promise<{
  readonly path: string
  readonly sizeBytes: number
  readonly receipt: BackupReceipt
}> {
  const createdAt = options.now ?? Date.now()
  const kind = options.kind ?? 'manual'
  const published = await createLocalBackupStore({
    appHome: options.appHome,
    checkpoint: noCheckpoint,
  }).publish({
    backupId: `bkp_${ulid()}`,
    kind,
    fileStem: kind === 'manual' ? 'agent-workflow' : kind,
    stamp: 'iso',
    createdAt,
    provider: null,
    request: { origin: 'internal', requestId: null },
    source: { generationId: null, pointerDigest: null },
    restoreOperationId: null,
    assemble: async (root) =>
      portablePayloadSummary(
        await assemblePortableBackupPayload({
          root,
          appHome: options.appHome,
          kind,
          includeWorktrees: options.includeWorktrees === true,
          createdAt,
          // The custom producers read no database.
          db: NO_DATABASE,
          members: {
            workflows: {
              exportWorkflows: (destination) => options.application.exportWorkflows(destination),
            },
            skills: composeBackupArchiveMembers().skills,
            worktrees: {
              ...composeBackupArchiveMembers().worktrees,
              async capture(stagingDirectory) {
                return (
                  (await options.application.captureWorktrees(stagingDirectory)) ?? {
                    captured: 0,
                    skipped: [],
                  }
                )
              },
            },
          },
          exportDatabase: options.exportDatabase,
        }),
      ),
  })
  return {
    path: published.path,
    sizeBytes: published.receipt.sizeBytes,
    receipt: published.receipt,
  }
}

/**
 * RFC-716: a minimal intact `.tar.gz` (one member `payload` holding `content`) — what a test that only needs "an archive
 * with these bytes" writes now that the restore door reads every archive (gunzip, tar headers) before anything else.
 */
export function syntheticArchive(content: string): Buffer {
  const data = Buffer.from(content)
  const header = Buffer.alloc(512, 0)
  header.write('payload', 0)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  header.fill(32, 148, 156)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return gzipSync(Buffer.concat([header, data, pad, Buffer.alloc(1024)]))
}
