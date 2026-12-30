// RFC-716 — the ports of the backup use cases (`../backupOperations.ts`). The local backups directory (publication,
// catalog, attempt records, sweep) is one store; the live database's snapshot and the raw file copies are the provider
// and file mechanisms the archive members come from.
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type {
  BackupAttemptRecord,
  BackupCatalogFacts,
  BackupReceipt,
  BackupWriterKind,
  LegacyArchiveCheck,
} from '../../domain/backupOperation'
import type { OperationRequestContext } from '../../domain/operationRequest'

/** What a writer staged into the archive root (the receipt's content-describing half). */
export interface BackupPayloadSummary {
  readonly manifest: BackupReceipt['manifest']
  readonly members: Omit<BackupReceipt['members'], 'entries'>
  readonly snapshotAt: number | null
  readonly sourceIntegrity: BackupReceipt['sourceIntegrity']
  readonly source: BackupReceipt['source']
  readonly migration: BackupReceipt['migration']
  readonly pairedWith: string | null
}

export interface BackupPublicationRequest {
  readonly backupId: string
  readonly kind: BackupWriterKind
  /** The final name's stem (`agent-workflow`, `scheduled`, `pre-migration-<from>-<to>`, `pre-restore`, …). */
  readonly fileStem: string
  /** The final name's time format: ISO (most families) or epoch milliseconds (`pre-restore-fs`, as before). */
  readonly stamp: 'iso' | 'epoch-ms'
  readonly createdAt: number
  readonly provider: DatabaseProvider | null
  readonly request: OperationRequestContext
  readonly source: { readonly generationId: string | null; readonly pointerDigest: string | null }
  readonly restoreOperationId: string | null
  assemble(root: string): Promise<BackupPayloadSummary>
}

export interface PublishedBackup {
  readonly path: string
  readonly receipt: BackupReceipt
}

export interface BackupSweepResult {
  /** Stale temporaries removed (pid-named and legacy pid-less ones). */
  readonly removed: number
  /** Interrupted publications completed (archive already under its final name). */
  readonly rolledForward: number
  /** Interrupted attempts discarded and recorded. */
  readonly interrupted: number
  readonly bytes: number
  readonly orphanSidecars: number
  /** HTTP upload leftovers (daemon start only). */
  readonly uploads: number
  /** Temporaries left alone because their writer may be alive. */
  readonly live: number
  /** RFC-747: the first leftover that could not be dealt with, named by its place in the home. The others were. */
  readonly failure?: MaintenancePieceFailure
}

export interface BackupArchiveVerification {
  readonly path: string
  readonly ok: boolean
  readonly digest: string | null
  readonly sizeBytes: number
  /** `matches`: digest, size and name equal the receipt beside it; `differs`: they do not; `none`: no receipt. */
  readonly receipt: 'matches' | 'differs' | 'none'
  readonly backupId: string | null
  readonly problems: readonly string[]
  /** `--deep`: extract and check the database payload (`quick_check`, the logical envelope digest). */
  readonly deep: { readonly ok: boolean; readonly detail: string } | null
}

/** The installation's local backups directory. */
export interface BackupStore {
  publish(request: BackupPublicationRequest): Promise<PublishedBackup>
  sweep(options: { readonly underDaemonLock: boolean }): BackupSweepResult
  /** What the sweep would remove now (doctor; nothing is changed). */
  staleTemporaries(): BackupSweepResult
  catalog(): BackupCatalogFacts[]
  receipts(): BackupReceipt[]
  attempts(limit: number): BackupAttemptRecord[]
  /** The one-time gunzip check of an archive without a receipt (written beside it). */
  checkLegacy(name: string): Promise<LegacyArchiveCheck>
  /** Remove an archive and its sidecars (retention). */
  remove(name: string): void
  /** Record an attempt that failed before its publication started (preparation, the database snapshot). */
  recordFailedAttempt(record: BackupAttemptRecord): void
  /** The path of a catalog archive (a reused safety copy). */
  pathOf(name: string): string
  /** A full read-back of `target` (a catalog name or a path), compared with its receipt. */
  verify(target: string, options: { readonly deep: boolean }): Promise<BackupArchiveVerification>
}

/** The live database's portable payload (SQLite: VACUUM INTO + logical export; PostgreSQL: logical export). */
export interface BackupSnapshotPort {
  readonly provider: DatabaseProvider
  source(): { readonly generationId: string | null; readonly pointerDigest: string | null }
  assemble(
    root: string,
    input: {
      readonly kind: 'manual' | 'scheduled'
      readonly includeWorktrees: boolean
      readonly createdAt: number
    },
  ): Promise<BackupPayloadSummary>
}

/** Raw byte copies of a SQLite file and of the configuration / skills (pre-migration and pre-restore copies). */
export interface RawCopyPort {
  /** Size and modification time of the database file; null when it does not exist (a fresh install). */
  facts(dbPath: string): { readonly sizeBytes: number; readonly mtimeMs: number } | null
  digest(dbPath: string): Promise<string>
  assembleDatabase(
    root: string,
    input: {
      readonly kind: 'pre-migration' | 'pre-restore'
      readonly dbPath: string
      readonly createdAt: number
      /** Compute the copied file's digest (a forensic copy's dedupe key). */
      readonly digest: boolean
    },
  ): Promise<{
    readonly summary: Omit<BackupPayloadSummary, 'sourceIntegrity' | 'migration' | 'pairedWith'>
    readonly integrity: 'ok' | 'failed' | 'unchecked'
  }>
  /** Configuration and skills only (`pre-restore-fs`); null when the home has neither. */
  hasFilesystemState(): boolean
  assembleFilesystem(root: string): Promise<BackupPayloadSummary>
}

/** RFC-716: the copy the SQLite boot preparation asks for (structurally the platform's `PreMigrationCopyRequest`). */
export interface PreMigrationCopyInput {
  readonly appHome: string
  readonly dbPath: string
  readonly recordedVersion: number | null
  readonly binaryVersion: number
  readonly corruption: { readonly errors: readonly string[] } | null
}
