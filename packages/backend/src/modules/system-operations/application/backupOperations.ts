// RFC-716 (RFC-294 W9-E, second batch) — the backup use cases. Every local archive writer is one attempt published
// through the store (staging, read-back, no-clobber publication, receipt): manual and scheduled backups (both
// providers), the pre-migration copy the SQLite boot preparation asks for (a forensic copy on a corrupt database), and
// the pre-restore safety copies of a SQLite restore. Retention, the listing, verification and the sweep read the
// catalog of receipts. The policies (when a pre-migration copy is due, forensic dedupe, which archives to keep) are
// this module's; platform keeps the mechanisms.
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'
import {
  ATTEMPT_RECORDS_KEPT,
  backupFileStem,
  BackupOperationError,
  classifyBackupCatalogEntry,
  decideBackupRetention,
  failuresSinceLastBackup,
  forensicCandidates,
  forensicDuplicateOf,
  reusableSafetyCopy,
  type BackupAttemptRecord,
  type BackupCatalogEntry,
  type BackupRetentionPolicy,
  type RecordedBackupFailures,
} from '../domain/backupOperation'
import { SCHEDULED_REQUEST_CONTEXT, type OperationRequestContext } from '../domain/operationRequest'
import type { AdminBackupReceipt } from '../domain/backup'
import { SCHEDULED_BACKUP_REQUEST } from '../domain/backup'
import type { AdminBackupCoordinatorPort } from './ports/adminBackupCoordinator'
import type {
  BackupArchiveVerification,
  BackupSnapshotPort,
  BackupStore,
  BackupSweepResult,
  PreMigrationCopyInput,
  PublishedBackup,
  RawCopyPort,
} from './ports/backupOperations'

export interface BackupOperationsDependencies {
  readonly store: BackupStore
  /** The live database's snapshot, resolved on first use (an assembly that only takes raw copies never opens it). */
  readonly snapshot?: () => BackupSnapshotPort | Promise<BackupSnapshotPort>
  /** The manual backup's preparation participant (Source Control's credential-in-path gate). */
  readonly prepare?: () => Promise<void>
  readonly raw: RawCopyPort
  /** `backupOnMigration`: false is the operator's explicit opt-out of the pre-migration copy. */
  readonly preMigrationEnabled: boolean
  /** The one-time legacy check's budget per retention run (the rest waits for the next run). */
  readonly legacyCheckBudget?: { readonly bytes: number; readonly ms: number }
  newBackupId(): string
  now(): number
  readonly log: {
    info(message: string, fields?: Record<string, unknown>): void
    warn(message: string, fields?: Record<string, unknown>): void
  }
}

export interface BackupListing {
  /** Newest first. */
  readonly entries: readonly BackupCatalogEntry[]
  /** The most recent failed or interrupted attempts, newest first. */
  readonly attempts: readonly BackupAttemptRecord[]
  readonly temporaries: { readonly count: number; readonly bytes: number }
}

export interface BackupPruneResult {
  readonly deleted: number
  readonly kept: number
  /** Damaged archives: not counted, not deleted. */
  readonly excluded: number
  /** Archives without a receipt checked this run. */
  readonly checked: number
  readonly swept: number
  /** RFC-747: the first archive that could not be checked or deleted, or the unfinished sweep. */
  readonly failure?: MaintenancePieceFailure
}

export interface BackupOperations {
  request(
    input: Readonly<{ includeWorktrees: boolean; kind?: 'manual' | 'scheduled' }>,
    context: OperationRequestContext,
    options: { readonly prepare: boolean },
  ): Promise<PublishedBackup>
  preMigrationCopy(input: PreMigrationCopyInput): Promise<void>
  preRestoreCopies(input: {
    readonly restoreOperationId: string
    /** The operation's current acceptance: only copies taken since then are reused on a resume (design gate N5). */
    readonly acceptedAt: number
    readonly livePath: string | null
  }): Promise<{ readonly database: string | null; readonly filesystem: string | null }>
  list(): BackupListing
  /** RFC-747: the scheduled backups that failed since the last one that was made, as recorded; `null`: none. */
  scheduledFailures(): RecordedBackupFailures | null
  verify(
    target: string | 'all',
    options: { readonly deep: boolean },
  ): Promise<BackupArchiveVerification[]>
  sweep(options: { readonly underDaemonLock: boolean }): BackupSweepResult
  prune(policy: Omit<BackupRetentionPolicy, 'now'>): Promise<BackupPruneResult>
}

// One backupPrune run is one maintenance Worker slice: a pause / stop waits 10 s for it, then terminates the Worker
// (`platform/background/maintenanceWorkerSupervisor.ts` drain). ~0.6 s per 400 MB measured, so 1 GiB / 2 s keeps the slice
// well inside that; the first archive is always checked (one larger than the budget is read alone in its run).
const DEFAULT_LEGACY_CHECK_BUDGET = { bytes: 1024 * 1024 * 1024, ms: 2_000 }

/** The sweep as a whole, if it cannot go through the leftovers at all; one that is stuck is named by the sweep itself. */
const TEMPORARIES = 'backups'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const newestFirst = (a: BackupCatalogEntry, b: BackupCatalogEntry) =>
  b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1)

export function createBackupOperations(deps: BackupOperationsDependencies): BackupOperations {
  const sweepBeforeBackup = () => {
    try {
      const swept = deps.store.sweep({ underDaemonLock: false })
      if (swept.removed + swept.interrupted + swept.rolledForward + swept.orphanSidecars > 0)
        deps.log.warn('swept stale backup temporaries', { ...swept })
    } catch (error) {
      // A sweep problem never blocks a backup.
      deps.log.warn('backup temporaries could not be swept', { error: messageOf(error) })
    }
  }

  const catalogEntries = () =>
    deps.store.catalog().map(classifyBackupCatalogEntry).sort(newestFirst)

  const operations: BackupOperations = {
    async request(input, context, options) {
      sweepBeforeBackup()
      const kind = input.kind ?? 'manual'
      const backupId = deps.newBackupId()
      const createdAt = deps.now()
      let snapshot: BackupSnapshotPort
      try {
        if (options.prepare) await deps.prepare?.()
        if (deps.snapshot === undefined)
          throw new Error('backup: this assembly has no database snapshot')
        snapshot = await deps.snapshot()
      } catch (error) {
        // An attempt that fails before its staging exists is recorded too (proposal goal 2: a scheduled backup's
        // failure is not only a log line; implementation gate nit).
        const { code, message } = recordedFailure(error, 'backup-failed')
        try {
          deps.store.recordFailedAttempt({
            recordVersion: 1,
            backupId,
            kind,
            provider: null,
            outcome: 'failed',
            phase: 'requested',
            fileName: null,
            startedAt: createdAt,
            endedAt: deps.now(),
            writer: null,
            request: context,
            error: { code: code.slice(0, 160), message: message.slice(0, 4000) },
          })
        } catch (recordError) {
          deps.log.warn('failed backup attempt could not be recorded', {
            backupId,
            error: messageOf(recordError),
          })
        }
        throw error
      }
      return await deps.store.publish({
        backupId,
        kind,
        fileStem: backupFileStem(kind),
        stamp: 'iso',
        createdAt,
        provider: snapshot.provider,
        request: context,
        source: snapshot.source(),
        restoreOperationId: null,
        assemble: (root) =>
          snapshot.assemble(root, { kind, includeWorktrees: input.includeWorktrees, createdAt }),
      })
    },

    async preMigrationCopy(input) {
      if (!deps.preMigrationEnabled) return
      const facts = deps.raw.facts(input.dbPath)
      if (facts === null) return // a fresh install has nothing to lose
      const corrupt = input.corruption !== null
      if (
        !corrupt &&
        input.recordedVersion !== null &&
        input.recordedVersion >= input.binaryVersion
      )
        return // up to date: no pending schema upgrade
      sweepBeforeBackup()
      if (corrupt) {
        // Repeated failed boots on the same corrupt database keep ONE forensic copy (research P2b).
        const candidates = forensicCandidates(deps.store.receipts(), facts).filter((receipt) =>
          catalogEntries().some(
            (entry) => entry.name === receipt.fileName && entry.state === 'verified',
          ),
        )
        if (candidates.length > 0) {
          const duplicate = forensicDuplicateOf(candidates, await deps.raw.digest(input.dbPath))
          if (duplicate !== null) {
            deps.log.warn('a forensic copy of this corrupt database already exists', {
              backup: duplicate.fileName,
              backupId: duplicate.backupId,
            })
            return
          }
        }
      }
      const createdAt = deps.now()
      try {
        const published = await deps.store.publish({
          backupId: deps.newBackupId(),
          kind: 'pre-migration',
          fileStem: `pre-migration-${input.recordedVersion ?? 'unknown'}-${input.binaryVersion}`,
          stamp: 'iso',
          createdAt,
          provider: 'sqlite',
          request: { origin: 'boot', requestId: null },
          source: { generationId: null, pointerDigest: null },
          restoreOperationId: null,
          async assemble(root) {
            const copied = await deps.raw.assembleDatabase(root, {
              kind: 'pre-migration',
              dbPath: input.dbPath,
              createdAt,
              digest: corrupt,
            })
            return {
              ...copied.summary,
              sourceIntegrity: corrupt ? 'failed' : copied.integrity,
              source: corrupt ? copied.summary.source : null,
              migration: { fromVersion: input.recordedVersion, toVersion: input.binaryVersion },
              pairedWith: null,
            }
          },
        })
        deps.log.info(corrupt ? 'forensic copy written' : 'pre-migration backup written', {
          path: published.path,
          backupId: published.receipt.backupId,
          from: input.recordedVersion,
          to: input.binaryVersion,
        })
      } catch (error) {
        throw new BackupOperationError(
          'backup-copy-failed',
          corrupt
            ? `the forensic copy of the corrupt database could not be written: ${messageOf(error)}`
            : `the pre-migration backup could not be written (${messageOf(error)}). ` +
                `The database has pending schema upgrades (version ${input.recordedVersion ?? 'unknown'} -> ${input.binaryVersion}) and is not upgraded without its rollback copy: ` +
                'fix the cause (free disk space, make the backups directory writable) and start again, ' +
                'or set backupOnMigration=false to upgrade without a rollback copy.',
        )
      }
    },

    async preRestoreCopies(input) {
      sweepBeforeBackup()
      const createdAt = deps.now()
      const request = { origin: 'restore', requestId: null } as const
      // Design gate N5: a resumed restore reuses the copies it already published for this acceptance.
      const receipts = deps.store.receipts()
      const verifiedNames = new Set(
        catalogEntries()
          .filter((entry) => entry.state === 'verified')
          .map((entry) => entry.name),
      )
      const reusable = (kind: 'pre-restore' | 'pre-restore-fs') => {
        const receipt = reusableSafetyCopy(receipts, verifiedNames, {
          restoreOperationId: input.restoreOperationId,
          acceptedAt: input.acceptedAt,
          kind,
        })
        if (receipt === null) return null
        deps.log.info('reusing the safety copy this restore already published', {
          restoreOperationId: input.restoreOperationId,
          backup: receipt.fileName,
          backupId: receipt.backupId,
        })
        return { path: deps.store.pathOf(receipt.fileName), receipt }
      }
      // The database copy first (as before RFC-716: when it fails, no configuration copy is taken); the configuration /
      // skills copy names it as its pair. Both receipts carry the restore operation's id. RFC-749: a file of no bytes has
      // nothing to keep, as one that is missing; its copy could only fail, and with it the restore that is the way out.
      const live = input.livePath
      const database =
        live !== null && (deps.raw.facts(live)?.sizeBytes ?? 0) > 0
          ? (reusable('pre-restore') ??
            (await deps.store.publish({
              backupId: deps.newBackupId(),
              kind: 'pre-restore',
              fileStem: backupFileStem('pre-restore'),
              stamp: 'iso',
              createdAt,
              provider: 'sqlite',
              request,
              source: { generationId: null, pointerDigest: null },
              restoreOperationId: input.restoreOperationId,
              async assemble(root) {
                const copied = await deps.raw.assembleDatabase(root, {
                  kind: 'pre-restore',
                  dbPath: live,
                  createdAt,
                  digest: false,
                })
                return {
                  ...copied.summary,
                  sourceIntegrity: copied.integrity,
                  source: null,
                  migration: null,
                  pairedWith: null,
                }
              },
            })))
          : null
      const filesystem = deps.raw.hasFilesystemState()
        ? (reusable('pre-restore-fs') ??
          (await deps.store.publish({
            backupId: deps.newBackupId(),
            kind: 'pre-restore-fs',
            fileStem: backupFileStem('pre-restore-fs'),
            stamp: 'epoch-ms',
            createdAt,
            provider: null,
            request,
            source: { generationId: null, pointerDigest: null },
            restoreOperationId: input.restoreOperationId,
            assemble: async (root) => ({
              ...(await deps.raw.assembleFilesystem(root)),
              pairedWith: database?.receipt.fileName ?? null,
            }),
          })))
        : null
      return { database: database?.path ?? null, filesystem: filesystem?.path ?? null }
    },

    list() {
      const temporaries = deps.store.staleTemporaries()
      return Object.freeze({
        entries: catalogEntries(),
        attempts: deps.store.attempts(10),
        temporaries: {
          count: temporaries.removed + temporaries.interrupted + temporaries.rolledForward,
          bytes: temporaries.bytes,
        },
      })
    },

    scheduledFailures() {
      const scheduled = ({ kind }: { readonly kind: BackupCatalogEntry['kind'] }) =>
        kind === 'scheduled'
      return failuresSinceLastBackup(
        // One that was damaged later on had been made all the same.
        catalogEntries()
          .filter(scheduled)
          .map((entry) => entry.createdAt),
        // An attempt the daemon's end cut short is recorded as well: it was interrupted, it did not fail.
        deps.store
          .attempts(ATTEMPT_RECORDS_KEPT)
          .filter((attempt) => scheduled(attempt) && attempt.outcome === 'failed'),
      )
    },

    async verify(target, options) {
      const targets = target === 'all' ? catalogEntries().map((entry) => entry.name) : [target]
      const results: BackupArchiveVerification[] = []
      for (const name of targets) results.push(await deps.store.verify(name, options))
      return results
    },

    sweep: (options) => deps.store.sweep(options),

    async prune(policy) {
      let failure: MaintenancePieceFailure | undefined
      let swept = 0
      try {
        const result = deps.store.sweep({ underDaemonLock: false })
        swept = result.removed + result.interrupted + result.rolledForward + result.orphanSidecars
        failure = result.failure
      } catch (error) {
        deps.log.warn('backup temporaries could not be swept', { error: messageOf(error) })
        failure ??= maintenancePieceFailure(TEMPORARIES, error)
      }
      // The one-time check of archives without a receipt (made before RFC-716 or by an older binary), newest first,
      // bounded per run: a home with many large archives spreads the reads over the hourly runs.
      const budget = deps.legacyCheckBudget ?? DEFAULT_LEGACY_CHECK_BUDGET
      const started = deps.now()
      let checked = 0
      let bytes = 0
      for (const entry of catalogEntries().filter(
        (candidate) =>
          candidate.backupId === null && !candidate.checked && candidate.state === 'unreceipted',
      )) {
        if (
          checked > 0 &&
          (bytes + entry.sizeBytes > budget.bytes || deps.now() - started > budget.ms)
        )
          break
        try {
          const result = await deps.store.checkLegacy(entry.name)
          checked++
          bytes += entry.sizeBytes
          if (result.result === 'damaged')
            deps.log.warn('a backup archive without a receipt failed its gzip check', {
              backup: entry.name,
              error: result.error,
            })
        } catch (error) {
          deps.log.warn('a backup archive could not be checked', {
            backup: entry.name,
            error: messageOf(error),
          })
          failure ??= maintenancePieceFailure(entry.name, error)
        }
      }
      const decision = decideBackupRetention(catalogEntries(), { ...policy, now: deps.now() })
      let deleted = 0
      for (const name of decision.delete) {
        try {
          deps.store.remove(name)
          deleted++
        } catch (error) {
          deps.log.warn('prune: unlink failed', { file: name, error: messageOf(error) })
          failure ??= maintenancePieceFailure(name, error)
        }
      }
      if (decision.excluded.length > 0)
        deps.log.warn('damaged backup archives are not counted by retention and not deleted', {
          archives: decision.excluded,
        })
      return {
        deleted,
        kept: decision.keep.length,
        excluded: decision.excluded.length,
        checked,
        swept,
        failure,
      }
    },
  }
  return Object.freeze(operations)
}

export function projectPublishedBackup(published: PublishedBackup): AdminBackupReceipt {
  const members = published.receipt.members
  return Object.freeze({
    path: published.path,
    sizeBytes: published.receipt.sizeBytes,
    contents: Object.freeze({
      workflows: members.workflows ?? 0,
      skills: members.skillsFiles,
      db: members.db,
      config: members.config,
    }),
    backupId: published.receipt.backupId,
    archiveDigest: published.receipt.archiveDigest,
  })
}

/**
 * The administration port over the local backup use cases: every request runs the manual path's preparation
 * participant. The PostgreSQL deployment's scheduled backup goes through this port too (RFC-426: it prepares).
 */
export function createLocalBackupPort(operations: BackupOperations): AdminBackupCoordinatorPort {
  return Object.freeze({
    async request(input, context) {
      return projectPublishedBackup(
        await operations.request(input, context ?? { origin: 'cli', requestId: null }, {
          prepare: true,
        }),
      )
    },
    scheduledFailures: async () => operations.scheduledFailures(),
  } satisfies AdminBackupCoordinatorPort)
}

/**
 * The SQLite deployment's backup: the port above, and its scheduled backup, which never runs the manual path's
 * preparation participant (RFC-426, unchanged; `scheduledPreparation: false`).
 */
export function createLocalBackupCoordinator(
  operations: BackupOperations,
  options: { readonly scheduledPreparation: boolean },
): { readonly backup: AdminBackupCoordinatorPort; scheduledBackup(): Promise<unknown> } {
  return Object.freeze({
    backup: createLocalBackupPort(operations),
    scheduledBackup: async () =>
      projectPublishedBackup(
        await operations.request(SCHEDULED_BACKUP_REQUEST, SCHEDULED_REQUEST_CONTEXT, {
          prepare: options.scheduledPreparation,
        }),
      ),
  })
}
