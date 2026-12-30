// RFC-716 (RFC-294 W9-E, second batch) — one backup attempt and the catalog built from its receipts.
//
// Every local archive writer (manual, scheduled, pre-migration, pre-restore; SQLite and PostgreSQL) is one attempt
// with a time-ordered id (`bkp_<ulid>`, minted when the attempt is accepted) and a phase:
//
//   staged → archived → verified → published
//
// A failure in the writer's process is recorded as a `failed` attempt; an attempt whose writer died is turned into an
// `interrupted` record by the sweep. The commit point is the archive appearing under its final name; a receipt beside
// it (`<name>.tar.gz.receipt.json`) names the backup, its digest (the same value a restore operation records as its
// `artifactDigest`) and what it holds. This file holds the shapes and the pure decisions: catalog classification,
// retention, the recovery ranking the guidance prints, the forensic-copy dedupe and the sweep rule. No I/O.

import { z } from 'zod'
import { DATABASE_PROVIDERS, type DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { OperationRequestContextSchema } from './operationRequest'

export const BACKUP_KINDS = [
  'manual',
  'scheduled',
  'pre-migration',
  'pre-restore',
  'pre-restore-fs',
] as const
export type BackupWriterKind = (typeof BACKUP_KINDS)[number]

export const BACKUP_PHASES = ['staged', 'archived', 'verified', 'published'] as const
export type BackupPhase = (typeof BACKUP_PHASES)[number]
/** An attempt record's phase: `requested` = it failed before staging (preparation, opening the database). */
export const BACKUP_RECORD_PHASES = ['requested', ...BACKUP_PHASES] as const

/** `bkp_` + a ULID (Crockford base32, time-ordered: lexical order is creation order). */
export const BACKUP_ID_PATTERN = /^bkp_[0-9A-HJKMNP-TV-Z]{26}$/

/** Pid-named temporaries whose writer cannot be shown alive are removed after this long without a write. */
export const STALE_TEMPORARY_AGE_MS = 24 * 60 * 60 * 1000
/** Failed and interrupted attempt records kept (newest first). */
export const ATTEMPT_RECORDS_KEPT = 50

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const At = z.number().int().nonnegative()
const BackupIdSchema = z.string().regex(BACKUP_ID_PATTERN)
const Provider = z.enum(DATABASE_PROVIDERS)

export const BackupWriterSchema = z
  .object({
    pid: z.number().int().positive(),
    host: z.string().min(1).max(255),
    appVersion: z.string().min(1).max(200),
  })
  .strict()
export type BackupWriter = z.infer<typeof BackupWriterSchema>

const MigrationIdentitySchema = z
  .object({ lastHash: z.string().nullable(), lastCreatedAt: z.number().nullable() })
  .strict()

const SkippedWorktreeSchema = z
  .object({ taskId: z.string().min(1).max(200), reason: z.string().max(500) })
  .strict()

/** `attempt.json` in the staging directory: what the sweep needs to judge and record an interrupted attempt. */
export const BackupAttemptSchema = z
  .object({
    attemptVersion: z.literal(1),
    backupId: BackupIdSchema,
    kind: z.enum(BACKUP_KINDS),
    provider: Provider.nullable(),
    fileName: z.string().min(1).max(255),
    startedAt: At,
    writer: BackupWriterSchema,
    request: OperationRequestContextSchema,
    source: z
      .object({ generationId: z.string().nullable(), pointerDigest: Digest.nullable() })
      .strict(),
    restoreOperationId: z.string().nullable(),
  })
  .strict()
export type BackupAttempt = z.infer<typeof BackupAttemptSchema>

/** The sidecar receipt `<name>.tar.gz.receipt.json` (canonical JSON). */
export const BackupReceiptSchema = z
  .object({
    receiptVersion: z.literal(1),
    backupId: BackupIdSchema,
    kind: z.enum(BACKUP_KINDS),
    provider: Provider.nullable(),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\]+\.tar\.gz$/),
    /** The time in the file name (the attempt's start); retention orders by it. */
    createdAt: At,
    sizeBytes: z.number().int().nonnegative(),
    /** `sha256:` of the archive bytes — a restore operation's `artifactDigest` for the same file. */
    archiveDigest: Digest,
    manifestDigest: Digest.nullable(),
    manifest: z
      .object({
        manifestVersion: z.union([z.literal(1), z.literal(2)]),
        kind: z.string().min(1).max(64),
        appVersion: z.string().max(200),
        createdAt: At,
        provider: Provider.nullable(),
        schemaDigest: Digest.nullable(),
        sourceGenerationId: z.string().nullable(),
        migration: MigrationIdentitySchema,
      })
      .strict()
      .nullable(),
    members: z
      .object({
        entries: z.number().int().nonnegative(),
        db: z.boolean(),
        config: z.boolean(),
        skillsFiles: z.number().int().nonnegative(),
        workflows: z.number().int().nonnegative().nullable(),
        worktrees: z
          .object({
            captured: z.number().int().nonnegative(),
            skipped: z.array(SkippedWorktreeSchema),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    times: z
      .object({
        startedAt: At,
        snapshotAt: At.nullable(),
        archivedAt: At,
        verifiedAt: At,
        publishedAt: At,
      })
      .strict(),
    writer: BackupWriterSchema,
    request: OperationRequestContextSchema,
    verification: z
      .object({
        method: z.literal('gunzip-sha256-tar-inventory'),
        result: z.literal('ok'),
        entries: z.number().int().nonnegative(),
      })
      .strict(),
    /** Raw copies: the copied database's `quick_check` (`failed` = a forensic copy, never restorable). */
    sourceIntegrity: z.enum(['ok', 'failed', 'unchecked']).nullable(),
    /** Raw copies of a database that failed `quick_check`: the dedupe key of repeated failed boots. */
    source: z
      .object({
        sizeBytes: z.number().int().nonnegative(),
        mtimeMs: z.number().nonnegative(),
        digest: Digest,
      })
      .strict()
      .nullable(),
    migration: z
      .object({ fromVersion: z.number().int().nullable(), toVersion: z.number().int() })
      .strict()
      .nullable(),
    restoreOperationId: z.string().nullable(),
    /** Pre-restore copies come in pairs (database + configuration / skills): the other half's file name. */
    pairedWith: z.string().nullable(),
  })
  .strict()
export type BackupReceipt = z.infer<typeof BackupReceiptSchema>

/** `backups/.attempts/<backupId>.json`: an attempt that did not publish. */
export const BackupAttemptRecordSchema = z
  .object({
    recordVersion: z.literal(1),
    backupId: BackupIdSchema,
    kind: z.enum(BACKUP_KINDS),
    provider: Provider.nullable(),
    outcome: z.enum(['failed', 'interrupted']),
    /** The last phase the attempt reached (`requested`: it failed before its staging was created). */
    phase: z.enum(BACKUP_RECORD_PHASES),
    fileName: z.string().max(255).nullable(),
    startedAt: At,
    endedAt: At,
    writer: BackupWriterSchema.nullable(),
    request: OperationRequestContextSchema.nullable(),
    error: z.object({ code: z.string().min(1).max(160), message: z.string().max(4000) }).strict(),
  })
  .strict()
export type BackupAttemptRecord = z.infer<typeof BackupAttemptRecordSchema>

/** `<name>.tar.gz.check.json`: the retention job's one-time gunzip check of an archive without a receipt. */
export const LegacyArchiveCheckSchema = z
  .object({
    checkVersion: z.literal(1),
    fileName: z.string().min(1).max(255),
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    result: z.enum(['ok', 'damaged']),
    archiveDigest: Digest.nullable(),
    error: z.string().max(2000).nullable(),
    checkedAt: At,
  })
  .strict()
export type LegacyArchiveCheck = z.infer<typeof LegacyArchiveCheckSchema>

export class BackupOperationError extends Error {
  constructor(
    readonly code:
      | 'backup-read-back-failed'
      | 'backup-publication-failed'
      | 'backup-attempt-invalid'
      | 'backup-copy-failed',
    message: string,
  ) {
    super(message)
    this.name = 'BackupOperationError'
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Families (by file name: what retention and every older binary key on)
// ---------------------------------------------------------------------------------------------------------------------

/** The final file name stem of a writer kind (unchanged from before RFC-716). */
export function backupFileStem(kind: BackupWriterKind): string {
  return kind === 'manual' ? 'agent-workflow' : kind
}

/** A scheduled / auto archive is rotated by count, age and total size; the others keep their newest N per family. */
export function isRotatableBackupName(name: string): boolean {
  return name.startsWith('scheduled-') || name.startsWith('auto-')
}

/**
 * The retention family of a protected archive. `pre-restore-*` (the database copy) and `pre-restore-fs-*` (its
 * configuration / skills pair) are separate families (RFC-311 impl-gate P1-5), as before.
 */
export function protectedBackupFamilyOf(name: string): string | null {
  if (isRotatableBackupName(name)) return null
  if (name.startsWith('agent-workflow-')) return 'manual'
  const pre = /^(pre-[a-z]+(?:-fs)?)-/.exec(name)
  return pre ? pre[1]! : 'other-protected'
}

/** The writer kind an archive name implies when it has no receipt (legacy archives). */
export function backupKindOfName(name: string): BackupWriterKind | 'auto' | null {
  if (name.startsWith('agent-workflow-')) return 'manual'
  if (name.startsWith('scheduled-')) return 'scheduled'
  if (name.startsWith('auto-')) return 'auto'
  if (name.startsWith('pre-restore-fs-')) return 'pre-restore-fs'
  if (name.startsWith('pre-restore-')) return 'pre-restore'
  if (name.startsWith('pre-migration-')) return 'pre-migration'
  return null
}

// ---------------------------------------------------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------------------------------------------------

export type BackupCatalogState = 'verified' | 'unreceipted' | 'damaged'

export interface BackupCatalogFacts {
  readonly name: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  /** The parsed sidecar receipt (null: none, or `receiptProblem` says why it is unusable). */
  readonly receipt: BackupReceipt | null
  readonly receiptProblem: string | null
  /** The one-time legacy check of a receipt-less archive (stale ones are ignored here). */
  readonly check: LegacyArchiveCheck | null
}

export interface BackupCatalogEntry {
  readonly name: string
  readonly kind: BackupWriterKind | 'auto' | null
  readonly state: BackupCatalogState
  /** Receipt-less archives: whether the one-time gunzip check has run on these exact bytes. */
  readonly checked: boolean
  readonly reason: string | null
  readonly restorable: boolean
  readonly notRestorableReason: string | null
  readonly createdAt: number
  readonly sizeBytes: number
  readonly backupId: string | null
  readonly archiveDigest: string | null
  readonly verifiedAt: number | null
  readonly provider: DatabaseProvider | null
  readonly forensic: boolean
}

const FORENSIC_NAME = /^pre-migration-unknown-/

/** Cheap classification: receipt and size, or the legacy check; the digest is only re-read by verify / restore. */
export function classifyBackupCatalogEntry(facts: BackupCatalogFacts): BackupCatalogEntry {
  // A receipt that names another file belongs to a renamed or copied archive (the writer always renames the receipt with
  // its archive): it does not describe this file, which is listed like an archive without a receipt (the legacy check
  // reads it once; the restore door still compares the bytes with that receipt's digest).
  const receipt =
    facts.receipt !== null && facts.receipt.fileName === facts.name ? facts.receipt : null
  const receiptProblem =
    facts.receipt !== null && receipt === null
      ? `its receipt names ${facts.receipt.fileName}`
      : facts.receiptProblem
  const check =
    facts.check !== null &&
    facts.check.fileName === facts.name &&
    facts.check.sizeBytes === facts.sizeBytes &&
    facts.check.mtimeMs === facts.mtimeMs
      ? facts.check
      : null
  let state: BackupCatalogState
  let reason: string | null = null
  if (receipt !== null) {
    if (receipt.sizeBytes !== facts.sizeBytes) {
      state = 'damaged'
      reason = `its size (${facts.sizeBytes} bytes) differs from its receipt (${receipt.sizeBytes} bytes)`
    } else state = 'verified'
  } else if (check?.result === 'damaged') {
    state = 'damaged'
    reason = `failed its gzip check${check.error === null ? '' : `: ${check.error}`}`
  } else {
    state = 'unreceipted'
    reason =
      receiptProblem !== null
        ? `receipt unusable (${receiptProblem})`
        : check === null
          ? 'no receipt (made before RFC-716 or by an older binary); not checked yet'
          : 'no receipt (made before RFC-716 or by an older binary); gzip check passed'
  }
  const kind = receipt?.kind ?? backupKindOfName(facts.name)
  const forensic =
    receipt !== null ? receipt.sourceIntegrity === 'failed' : FORENSIC_NAME.test(facts.name)
  const notRestorableReason =
    state === 'damaged'
      ? `damaged: ${reason}`
      : kind === 'pre-restore-fs'
        ? 'configuration and skills only (no database)'
        : forensic
          ? 'forensic copy of a database that failed its integrity check'
          : receipt !== null && !receipt.members.db
            ? 'no database in the archive'
            : null
  return Object.freeze({
    name: facts.name,
    kind,
    state,
    checked: receipt === null && check !== null,
    reason,
    restorable: notRestorableReason === null,
    notRestorableReason,
    createdAt: receipt?.createdAt ?? facts.mtimeMs,
    sizeBytes: facts.sizeBytes,
    backupId: receipt?.backupId ?? null,
    archiveDigest: receipt?.archiveDigest ?? check?.archiveDigest ?? null,
    verifiedAt: receipt?.times.verifiedAt ?? null,
    provider: receipt?.provider ?? null,
    forensic,
  })
}

const newestFirst = (a: BackupCatalogEntry, b: BackupCatalogEntry) =>
  b.createdAt - a.createdAt || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)

export interface RecoveryCandidates {
  /** Verified receipts of restorable archives, newest first. */
  readonly verified: readonly BackupCatalogEntry[]
  /** Receipt-less archives that are not known to be damaged, newest first. */
  readonly unreceipted: readonly BackupCatalogEntry[]
  /** Never recommended: forensic copies, configuration-only copies and damaged archives. */
  readonly notRestorable: readonly BackupCatalogEntry[]
  /** What `Recover with:` names: the newest verified restorable archive, else the newest receipt-less one. */
  readonly recommended: BackupCatalogEntry | null
}

export function rankRecoveryCandidates(entries: readonly BackupCatalogEntry[]): RecoveryCandidates {
  const verified = entries
    .filter((entry) => entry.state === 'verified' && entry.restorable)
    .sort(newestFirst)
  const unreceipted = entries
    .filter((entry) => entry.state === 'unreceipted' && entry.restorable)
    .sort(newestFirst)
  const notRestorable = entries.filter((entry) => !entry.restorable).sort(newestFirst)
  return Object.freeze({
    verified,
    unreceipted,
    notRestorable,
    recommended: verified[0] ?? unreceipted[0] ?? null,
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------------------------------------------------

export interface BackupRetentionPolicy {
  readonly count: number
  readonly days: number
  readonly now: number
  /** Total-size cap over the rotatable set (0 / undefined = off). */
  readonly maxTotalBytes?: number
  /** Per-family cap of the protected families (0 / undefined = never auto-pruned). */
  readonly protectedKeepCount?: number
}

export interface BackupRetentionDecision {
  readonly delete: readonly string[]
  readonly keep: readonly string[]
  /** Damaged archives: never counted, never deleted automatically. */
  readonly excluded: readonly string[]
}

/**
 * RFC-213 / RFC-311 retention on catalog entries. Unchanged rules (rotatable: newest N or newer than D days, then the
 * total-size cap; protected: newest N per family; never the last archive), with two changes: entries are ordered by
 * the receipt's time (modification time without one), and a damaged archive is neither counted nor deleted — so a
 * truncated newer archive can no longer push the good one out (research P3).
 */
export function decideBackupRetention(
  entries: readonly BackupCatalogEntry[],
  policy: BackupRetentionPolicy,
): BackupRetentionDecision {
  const excluded = entries.filter((entry) => entry.state === 'damaged')
  const considered = entries.filter((entry) => entry.state !== 'damaged')
  const rotatable = considered
    .filter((entry) => isRotatableBackupName(entry.name))
    .sort(newestFirst)
  const cutoff = policy.now - policy.days * 86_400_000
  const doomed = new Set<BackupCatalogEntry>()
  rotatable.forEach((entry, index) => {
    if (!(index < policy.count) && !(entry.createdAt > cutoff)) doomed.add(entry)
  })
  if (policy.maxTotalBytes !== undefined && policy.maxTotalBytes > 0) {
    const surviving = rotatable.filter((entry) => !doomed.has(entry))
    let total = surviving.reduce((sum, entry) => sum + entry.sizeBytes, 0)
    for (let index = surviving.length - 1; index >= 1 && total > policy.maxTotalBytes; index--) {
      doomed.add(surviving[index]!)
      total -= surviving[index]!.sizeBytes
    }
  }
  if (policy.protectedKeepCount !== undefined && policy.protectedKeepCount > 0) {
    const families = new Map<string, BackupCatalogEntry[]>()
    for (const entry of considered) {
      const family = protectedBackupFamilyOf(entry.name)
      if (family === null) continue
      families.set(family, [...(families.get(family) ?? []), entry])
    }
    for (const bucket of families.values())
      for (const victim of bucket.sort(newestFirst).slice(policy.protectedKeepCount))
        doomed.add(victim)
  }
  // Never delete the last archive that is not damaged.
  if (doomed.size > 0 && considered.length - doomed.size <= 0) {
    const newest = [...doomed].sort(newestFirst)[0]!
    doomed.delete(newest)
  }
  return Object.freeze({
    delete: [...doomed].map((entry) => entry.name),
    keep: considered.filter((entry) => !doomed.has(entry)).map((entry) => entry.name),
    excluded: excluded.map((entry) => entry.name),
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Forensic copies, attempts, the sweep
// ---------------------------------------------------------------------------------------------------------------------

export interface ForensicSource {
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/** Receipts of earlier forensic copies of a database with this size and modification time (digest compared next). */
export function forensicCandidates(
  receipts: readonly BackupReceipt[],
  source: ForensicSource,
): BackupReceipt[] {
  return receipts.filter(
    (receipt) =>
      receipt.kind === 'pre-migration' &&
      receipt.sourceIntegrity === 'failed' &&
      receipt.source !== null &&
      receipt.source.sizeBytes === source.sizeBytes &&
      receipt.source.mtimeMs === source.mtimeMs,
  )
}

/** The same corrupt database already has a verified forensic copy: a failed boot does not write another one. */
export function forensicDuplicateOf(
  candidates: readonly BackupReceipt[],
  digest: string,
): BackupReceipt | null {
  return candidates.find((receipt) => receipt.source?.digest === digest) ?? null
}

/**
 * Design gate N5: the safety copy of `kind` an interrupted restore already published for its CURRENT acceptance — the
 * same operation id, taken at or after the operation was (re)accepted, and verified in the catalog. A resumed restore
 * reuses it instead of writing a second copy: the live state cannot have changed in between (the boot drives an open
 * operation before anything is served). A copy from an earlier acceptance of the same identity (canceled, then
 * requested again) is never reused — the daemon may have served writes since.
 */
export function reusableSafetyCopy(
  receipts: readonly BackupReceipt[],
  verifiedNames: ReadonlySet<string>,
  input: {
    readonly restoreOperationId: string
    readonly acceptedAt: number
    readonly kind: 'pre-restore' | 'pre-restore-fs'
  },
): BackupReceipt | null {
  return (
    receipts
      .filter(
        (receipt) =>
          receipt.kind === input.kind &&
          receipt.restoreOperationId === input.restoreOperationId &&
          receipt.createdAt >= input.acceptedAt &&
          verifiedNames.has(receipt.fileName),
      )
      .sort(
        (a, b) =>
          b.createdAt - a.createdAt ||
          (a.fileName < b.fileName ? 1 : a.fileName > b.fileName ? -1 : 0),
      )[0] ?? null
  )
}

/** The backups that failed since the last one that was made, as the records tell it. */
export interface RecordedBackupFailures {
  readonly failures: number
  readonly firstFailedAt: number
  readonly lastFailedAt: number
  /** Why the last one failed; `null` when its record does not say. */
  readonly reason: { readonly code: string; readonly message: string } | null
}

/** `madeAt`: when each backup that was made had been started; `null`: none failed since the newest of them. */
export function failuresSinceLastBackup(
  madeAt: readonly number[],
  failed: readonly {
    readonly startedAt: number
    readonly endedAt: number
    readonly error: { readonly code: string; readonly message: string } | null
  }[],
): RecordedBackupFailures | null {
  const lastMadeAt = Math.max(-1, ...madeAt)
  const since = failed
    .filter((attempt) => attempt.startedAt > lastMadeAt)
    .sort((a, b) => a.endedAt - b.endedAt)
  const last = since.at(-1)
  if (last === undefined) return null
  return {
    failures: since.length,
    firstFailedAt: since[0]!.endedAt,
    lastFailedAt: last.endedAt,
    reason: last.error,
  }
}

/** Attempt record ids beyond the newest `keep` (ids are time-ordered). */
export function attemptRecordsToDrop(
  ids: readonly string[],
  keep: number = ATTEMPT_RECORDS_KEPT,
): string[] {
  return [...ids].sort().reverse().slice(keep)
}

/** The last phase an interrupted attempt reached, read from what its staging directory holds. */
export function interruptedPhase(staging: {
  readonly archive: boolean
  readonly receipt: boolean
}): BackupPhase {
  if (staging.receipt) return 'verified'
  if (staging.archive) return 'archived'
  return 'staged'
}

export interface TemporaryWriterFacts {
  /** The writer's pid (from the name or `attempt.json`); null when unknown. */
  readonly pid: number | null
  /** The writer's host from `attempt.json`; null when the temporary does not record one (assumed this host). */
  readonly host: string | null
  /**
   * The temporary's last change: the newest of every entry's modification AND status-change time. Extraction tools
   * reset modification times to the archive's (GNU tar also resets the extraction root), so an extract of an old backup
   * looks years old the moment it is written — but every such reset is itself a status change, which nothing can set
   * back (implementation gate SF1).
   */
  readonly lastChangedMs: number
}

export interface SweepingProcess {
  readonly pid: number
  readonly host: string
  readonly now: number
  isProcessAlive(pid: number): boolean
}

/**
 * Is the writer of this temporary gone? A live writer keeps changing it (its last change stays fresh), so anything
 * unchanged for `STALE_TEMPORARY_AGE_MS` is stale. Otherwise only a writer on this host can be judged: a pid other
 * than this process's that is not alive. This process's own pid is never judged (its threads — the maintenance worker
 * included — may be writing), and a pid that is alive is never swept: pid reuse can only make the sweep skip an entry
 * until the age rule, never remove one in use.
 */
export function temporaryWriterGone(facts: TemporaryWriterFacts, self: SweepingProcess): boolean {
  if (self.now - facts.lastChangedMs > STALE_TEMPORARY_AGE_MS) return true
  if (facts.pid === null) return false
  if (facts.host !== null && facts.host !== self.host) return false
  if (facts.pid === self.pid) return false
  return !self.isProcessAlive(facts.pid)
}

/**
 * What the sweep does with the staging directory of a writer that is gone: an attempt whose archive already appeared
 * under its final name (the commit point) and whose receipt is staged is rolled forward (the receipt is published);
 * anything else is discarded and recorded as `interrupted`.
 */
export function decideGoneStaging(staging: {
  readonly receipt: boolean
  readonly published: boolean
}): 'roll-forward' | 'discard' {
  return staging.receipt && staging.published ? 'roll-forward' : 'discard'
}
