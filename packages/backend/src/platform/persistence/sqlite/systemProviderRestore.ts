import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { recordedLiveLogicalContract } from '@/platform/persistence/schema/history/logicalHistory'
import { admitSqliteHistorySync } from '@/platform/persistence/schema/history/admission'
import type { SchemaHistoryRuntime } from '../schema/history/runtime'
// RFC-213 PR-1a — the SQLite restore mechanisms (daemon stopped).
//
// RFC-715 (RFC-294 W9-E): the restore use case (stage, replacement, generation publication, verification, task
// suspension, recovery event) moved to System Operations (`modules/system-operations/infrastructure/local/
// sqliteRestoreGeneration.ts`), which installs every restore as a NEW generation directory and switches the pointer
// once. What stays here are the neutral archive / file checks every restore path shares (design-gate corrections of
// the RFC-213 v1 draft, design/RFC-213-disaster-recovery/design.md §3, §10 订正账):
//
//   - version gate = MIGRATION IDENTITY (the recorded epoch-2 history version), never a file count;
//   - the incoming DB's WAL is consolidated and quick_checked before anything is replaced;
//   - the raw database and the logical payload of a v2 archive must agree;
//   - an old DB and its name-keyed skills tree are one restore generation (RFC-223 PR-5).

import { Database } from 'bun:sqlite'
import { cpSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { quickCheckDbFile } from '@/db/integrity'
import { extractTarGz, tarGz } from '@/platform/persistence/archive'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
import { readLogicalDatabaseBackupEnvelope } from '@/platform/persistence/logicalDatabaseExport'
import { verifyLogicalDatabaseSourceMatchesArtifact } from '@/platform/persistence/logicalDatabaseRestore'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { Paths } from '@/platform/configuration/installationPaths'
import { type BackupManifest, readManifest } from './systemBackupManifest'

/** The restore path owns the newly opened SQLite generation itself, so its
 * recovery audit lands through the same provider transaction mechanism before
 * that handle closes. Business services never receive this DbClient. */
export async function verifyPortableDatabasePayload(
  staging: string,
  manifest: BackupManifest | null,
  prefix: 'stage refused' | 'restore refused',
  currentContract: LogicalSchemaContract,
  schemaHistory: SchemaHistoryRuntime,
): Promise<void> {
  if (manifest?.manifestVersion !== 2) return
  const database = manifest.database
  const contract = await recordedLiveLogicalContract(
    database.schemaDigest,
    currentContract,
    schemaHistory,
  )
  if (database.provider !== 'sqlite' || database.rawSqlitePath !== 'db.sqlite') {
    throw new Error(
      `${prefix}: this restore path requires a matching SQLite raw+logical database payload`,
    )
  }
  if (!contract) {
    throw new Error(
      `${prefix}: recorded contract is not in this binary's epoch-2 history; use the matching binary or db migration restore-backup`,
    )
  }
  const artifactRoot = join(staging, database.logicalPath)
  const envelope = readLogicalDatabaseBackupEnvelope({
    artifactRoot,
    expectedFileDigest: database.envelopeFileDigest,
  })
  if (
    envelope.payload.sourceProvider !== database.provider ||
    envelope.payload.sourceGenerationId !== database.sourceGenerationId ||
    envelope.payload.schemaDigest !== database.schemaDigest
  ) {
    throw new Error(`${prefix}: logical database envelope differs from the backup manifest`)
  }

  const rawPath = join(staging, database.rawSqlitePath)
  const source = openSqliteLogicalSource({
    path: rawPath,
    contract,
    metaTables: schemaHistory.metaTables,
  })
  try {
    const snapshot = await source.preflight()
    await verifyLogicalDatabaseSourceMatchesArtifact({
      artifactRoot,
      expectedManifestDigest: envelope.payload.logicalManifestDigest,
      expectedLegacyArchiveFileDigest: envelope.payload.legacyArchiveFileDigest,
      contract,
      source: {
        provider: 'sqlite',
        assertUnchanged: () => source.assertUnchanged(snapshot),
        readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
      },
      expectedTableRows: snapshot.tableRows,
    })
  } catch {
    throw new Error(`${prefix}: raw and logical database payload verification failed`)
  } finally {
    await source.close()
  }
}

export type RestoreDirection = 'same' | 'forward' | 'downgrade'

export class RestoreDowngradeError extends Error {
  constructor(backupCreatedAt: number, currentMaxWhen: number) {
    super(
      `restore refused: backup is NEWER than this binary ` +
        `(backup migration ${backupCreatedAt} > binary ${currentMaxWhen}); ` +
        `you cannot downgrade — upgrade the binary or pick an older backup`,
    )
    this.name = 'RestoreDowngradeError'
  }
}

export class RestoreIntegrityError extends Error {
  constructor(public readonly checkErrors: string[]) {
    super(`restore refused: the backup DB failed integrity check: ${checkErrors.join('; ')}`)
    this.name = 'RestoreIntegrityError'
  }
}

export class RestoreSafetyBackupError extends Error {
  constructor(cause: unknown) {
    super(
      `restore aborted: the pre-restore safety backup failed ` +
        `(${cause instanceof Error ? cause.message : String(cause)}); ` +
        `the current data is untouched. Pass --no-safety-backup to override`,
    )
    this.name = 'RestoreSafetyBackupError'
  }
}

export class RestorePreMigrationBinaryError extends Error {
  constructor(backupVersion: string, currentVersion: string) {
    super(
      `restore refused: this is a pre-migration backup from binary ${backupVersion} ` +
        `but you are running ${currentVersion}. Forward-rolling it here would just ` +
        `re-run the migration that broke. Switch back to ${backupVersion} then ` +
        `\`restore --no-migrate\`, or pass --no-migrate to restore as-is`,
    )
    this.name = 'RestorePreMigrationBinaryError'
  }
}

export function recordedEpoch2Version(
  staging: string,
  schemaHistory: SchemaHistoryRuntime,
  skipIntegrityCheck = false,
): number {
  const path = join(staging, 'db.sqlite')
  if (!existsSync(path)) throw new Error('restore refused: backup contains no db.sqlite')
  if (!skipIntegrityCheck) {
    const check = quickCheckDbFile(path)
    if (!check.ok) throw new RestoreIntegrityError(check.errors)
  }
  let db: Database | undefined
  try {
    try {
      db = openSqliteForRead(path)
      db.query('SELECT name FROM sqlite_schema LIMIT 1').get()
    } catch (error) {
      throw new RestoreIntegrityError([
        `${error instanceof Error ? error.message : String(error)}; ` +
          '--skip-integrity-check cannot restore an unreadable SQLite database; use a readable verified backup or recover it with SQLite recovery tools first',
      ])
    }
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'aw_meta_schema_history'").get())
      throw new Error('epoch-1 backup requires offline db migration restore-backup')
    const row = db
      .query(
        'SELECT version, artifact_json FROM aw_meta_schema_history ORDER BY version DESC LIMIT 1',
      )
      .get() as { version: number; artifact_json: string } | null
    if (!row) throw new Error('restore recorded epoch-2 contract missing')
    admitSqliteHistorySync(db, {
      binary: JSON.parse(row.artifact_json),
      metaTables: schemaHistory.metaTables,
    })
    return row.version
  } finally {
    db?.close()
  }
}
export interface RestorePlan {
  manifest: BackupManifest | null
  backupLastCreatedAt: number | null
  currentMaxWhen: number
  direction: RestoreDirection
}

/** Pure decision: where does this backup sit relative to the running binary? */
/** Fold an incoming copy's WAL frames into the file (a raw copy of a live DB carries them). Corruption is left to
 * the quick_check that follows. */
export function consolidateIncomingWal(incomingDb: string): void {
  if (!existsSync(`${incomingDb}-wal`)) return
  try {
    const c = new Database(incomingDb, { readwrite: true })
    c.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    c.close()
  } catch {
    /* corrupt — quick_check below will refuse it */
  }
}

export function computeRestoreDirection(
  backupLastCreatedAt: number | null,
  currentMaxWhen: number,
): RestoreDirection {
  // A legacy backup with no recorded identity is treated as older (forward).
  if (backupLastCreatedAt == null) return 'forward'
  if (backupLastCreatedAt > currentMaxWhen) return 'downgrade'
  if (backupLastCreatedAt === currentMaxWhen) return 'same'
  return 'forward'
}

/** Inspect the incoming archive and history without touching live state (for --dry-run). */
export async function planRestore(
  tarballPath: string,
  opts: {
    migrationsFolder?: string
    appHome?: string
    skipIntegrityCheck?: boolean
    /** RFC-549: the binary's schema history. */
    schemaHistory: SchemaHistoryRuntime
  },
): Promise<RestorePlan> {
  const appHome = opts.appHome ?? Paths.root
  const staging = join(appHome, 'backups', `.plan-${Date.now()}-${process.pid}`)
  mkdirSync(staging, { recursive: true })
  try {
    await extractTarGz(tarballPath, staging)
    const manifest = readManifest(staging)
    const currentMaxWhen = opts.schemaHistory.head().contract.version
    const backupLastCreatedAt = recordedEpoch2Version(
      staging,
      opts.schemaHistory,
      opts.skipIntegrityCheck,
    )
    return {
      manifest,
      backupLastCreatedAt,
      currentMaxWhen,
      direction: computeRestoreDirection(backupLastCreatedAt, currentMaxWhen),
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * Impl-gate P1-1 (2026-07-22) — FULL entry validation before STAGING a hot
 * restore. Planning does not verify every application payload; a staged tarball that later
 * failed `restoreBackup` on boot used to loop forever: marker + tarball survive
 * a failed apply, so every startup re-failed identically until someone hand-rm'd
 * `.restore-pending/` (which no error message mentioned). Validate here exactly
 * what the boot apply will enforce — db.sqlite present, WAL consolidated,
 * quick_check (unless the caller passes the same escape hatch it will stage),
 * downgrade refused — so a bad upload is rejected at the door with the daemon
 * still healthy. (Boot-side failures are additionally self-healing now — see
 * applyPendingRestoreIfAny — but door-front rejection is the primary defence.)
 */
export async function validateBackupForStage(
  tarballPath: string,
  opts: {
    contract: LogicalSchemaContract
    migrationsFolder?: string
    appHome?: string
    skipIntegrityCheck?: boolean
    schemaHistory: SchemaHistoryRuntime
    /** RFC-715: a cold restore validates through the same door and keeps its own wording. */
    refusal?: 'stage refused' | 'restore refused'
  },
): Promise<RestorePlan> {
  const refusal = opts.refusal ?? 'stage refused'
  const appHome = opts.appHome ?? Paths.root
  const staging = join(appHome, 'backups', `.stage-validate-${Date.now()}-${process.pid}`)
  mkdirSync(staging, { recursive: true })
  try {
    await extractTarGz(tarballPath, staging)
    const manifest = readManifest(staging)
    const incomingDb = join(staging, 'db.sqlite')
    if (!existsSync(incomingDb)) {
      throw new Error(`${refusal}: backup contains no db.sqlite (not a backup tarball?)`)
    }
    const currentMaxWhen = opts.schemaHistory.head().contract.version
    const backupLastCreatedAt = recordedEpoch2Version(
      staging,
      opts.schemaHistory,
      opts.skipIntegrityCheck,
    )
    const direction = computeRestoreDirection(backupLastCreatedAt, currentMaxWhen)
    if (direction === 'downgrade') {
      throw new RestoreDowngradeError(backupLastCreatedAt!, currentMaxWhen)
    }
    consolidateIncomingWal(incomingDb)
    if (opts.skipIntegrityCheck !== true) {
      const check = quickCheckDbFile(incomingDb)
      if (!check.ok) throw new RestoreIntegrityError(check.errors)
    }
    await verifyPortableDatabasePayload(
      staging,
      manifest,
      refusal,
      opts.contract,
      opts.schemaHistory,
    )
    assertBackupSkillsPayload(staging, incomingDb, refusal)
    return { manifest, backupLastCreatedAt, currentMaxWhen, direction }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * Impl-gate P1-4 — safety copy of the FILESYSTEM state a restore destroys:
 * config.json (overwritten) + skills/ (deleted then replaced; its source of
 * truth IS the filesystem). Bundled as `pre-restore-fs-<ts>.tar.gz` next to the
 * DB safety copy. Fail-closed like the DB copy (caller wraps in
 * RestoreSafetyBackupError). Returns the tarball path, or null when neither
 * exists (fresh home — nothing to protect).
 */
export async function snapshotFsStateForSafety(
  appHome: string,
  now: number,
): Promise<string | null> {
  const config = join(appHome, 'config.json')
  const skills = join(appHome, 'skills')
  if (!existsSync(config) && !existsSync(skills)) return null
  const backupsDir = join(appHome, 'backups')
  mkdirSync(backupsDir, { recursive: true })
  const staging = join(backupsDir, `.pre-restore-fs-${now}-${process.pid}`)
  if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    if (existsSync(config)) cpSync(config, join(staging, 'config.json'))
    if (existsSync(skills)) cpSync(skills, join(staging, 'skills'), { recursive: true })
    const out = join(backupsDir, `pre-restore-fs-${now}.tar.gz`)
    await tarGz(staging, out)
    return out
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function dbHasSkillRows(dbPath: string): boolean {
  const db = openSqliteForRead(dbPath)
  try {
    const table = db
      .query("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='skills' LIMIT 1")
      .get()
    if (table === null) return false
    return db.query('SELECT 1 AS present FROM skills LIMIT 1').get() !== null
  } finally {
    db.close()
  }
}

export function assertBackupSkillsPayload(
  staging: string,
  incomingDb: string,
  prefix: 'stage refused' | 'restore refused',
): void {
  // Filesystem-first short circuit is load-bearing for corruption salvage:
  // when a real payload is present, --skip-integrity-check must not query a
  // damaged but potentially recoverable DB merely to validate this invariant.
  if (isRealDirectory(join(staging, 'skills'))) return
  if (dbHasSkillRows(incomingDb)) {
    throw new Error(
      `${prefix}: backup contains skill rows but no matching skills filesystem payload`,
    )
  }
}

export function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}
