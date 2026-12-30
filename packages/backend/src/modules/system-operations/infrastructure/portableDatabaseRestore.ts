import { persistenceDialect } from '@/platform/persistence/nativeDialect'
// RFC-349 — provider-neutral logical restore from a V2 platform backup.
// The target remains inactive: generation-pointer activation is a separate
// coordinator checkpoint after database and filesystem application both pass.
// RFC-716: the extract-and-restore helper only tests called (`restorePortableDatabaseBackup`, production-dead since
// RFC-715) moved to `tests/helpers/portableDatabaseRestore.ts`; the restore operation replays an extracted archive.

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  readLogicalDatabaseBackupEnvelope,
  type LogicalDatabaseBackupEnvelope,
} from '@/platform/persistence/logicalDatabaseExport'
import {
  verifyLogicalDatabaseArtifactTree,
  restoreLogicalDatabaseBackup,
  resolveLogicalDatabaseRestoreSourceContract,
  type LogicalDatabaseArtifactVerification,
  type LogicalDatabaseRestoreReceipt,
  type LogicalDatabaseRestoreTarget,
} from '@/platform/persistence/logicalDatabaseRestore'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import {
  readManifest,
  type BackupManifestV2,
} from '@/platform/persistence/sqlite/systemBackupManifest'
import { extractTarGz } from '@/platform/persistence/archive'

export class PortableDatabaseRestoreError extends Error {
  constructor(
    public readonly code:
      | 'portable-restore-manifest'
      | 'portable-restore-schema'
      | 'portable-restore-envelope',
    message: string,
  ) {
    super(message)
    this.name = 'PortableDatabaseRestoreError'
  }
}

export interface InspectPortableDatabaseBackupOptions {
  readonly headContract: LogicalSchemaContract
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly tarballPath: string
  readonly appHome: string
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
  /** RFC-749: refuses an unpacked backup this release does not take, before anything else is read from it. */
  readonly admitArchive: (extracted: string) => Promise<void>
  /**
   * RFC-717: further checks over the extracted archive once the database payload verified (the restore door's member
   * checks), run before the extraction is removed.
   */
  readonly inspectExtracted?: (
    extracted: string,
    verification: LogicalDatabaseArtifactVerification,
  ) => Promise<void>
}

export interface PortableDatabaseBackupInspection {
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly verification: LogicalDatabaseArtifactVerification
}

function validateEnvelope(
  manifest: BackupManifestV2,
  envelope: LogicalDatabaseBackupEnvelope,
  contract: LogicalSchemaContract,
): void {
  if (
    manifest.database.schemaDigest !== contract.digest ||
    envelope.payload.schemaDigest !== contract.digest
  ) {
    throw new PortableDatabaseRestoreError(
      'portable-restore-schema',
      'portable database restore schema does not match this binary',
    )
  }
  if (
    manifest.database.provider !== envelope.payload.sourceProvider ||
    manifest.database.sourceGenerationId !== envelope.payload.sourceGenerationId ||
    manifest.database.schemaDigest !== envelope.payload.schemaDigest ||
    envelope.payload.activeTableCount !== contract.activeTableCount ||
    envelope.payload.archiveOnlyTableCount !== contract.archiveOnlyTableCount ||
    (persistenceDialect(manifest.database.provider).sourceLocationKind !== 'sqlite-file' &&
      manifest.database.rawSqlitePath !== null)
  ) {
    throw new PortableDatabaseRestoreError(
      'portable-restore-envelope',
      'portable database restore manifest and logical envelope differ',
    )
  }
}

async function sourceContractForRestore(
  manifest: BackupManifestV2,
  targetContract: LogicalSchemaContract,
  headContract: LogicalSchemaContract,
  schemaHistory: SchemaHistoryRuntime,
): Promise<LogicalSchemaContract> {
  try {
    return await resolveLogicalDatabaseRestoreSourceContract({
      sourceSchemaDigest: manifest.database.schemaDigest,
      headContract,
      targetContract,
      schemaHistory,
    })
  } catch {
    throw new PortableDatabaseRestoreError(
      'portable-restore-schema',
      'portable database restore schema does not match this binary',
    )
  }
}

/**
 * Verify the complete portable artifact without opening or mutating a target.
 * System Operations uses this before it admits a staged restore, so corrupt
 * uploads never create a pending marker and PostgreSQL target preflight can
 * remain a separate read-mostly decision.
 */
export async function inspectPortableDatabaseBackup(
  options: InspectPortableDatabaseBackupOptions,
): Promise<PortableDatabaseBackupInspection> {
  // RFC-716: the inspection directory carries its writer's pid, so the backup sweep removes one a killed plan left.
  const stagingDirectory = join(
    options.appHome,
    'backups',
    `.logical-inspect-${process.pid}-${crypto.randomUUID().replaceAll('-', '')}`,
  )
  mkdirSync(stagingDirectory, { recursive: true })
  try {
    await extractTarGz(options.tarballPath, stagingDirectory)
    await options.admitArchive(stagingDirectory)
    const manifest = readManifest(stagingDirectory)
    if (manifest?.manifestVersion !== 2) {
      throw new PortableDatabaseRestoreError(
        'portable-restore-manifest',
        'portable database restore requires a valid V2 backup manifest',
      )
    }
    let envelope: LogicalDatabaseBackupEnvelope
    try {
      envelope = readLogicalDatabaseBackupEnvelope({
        artifactRoot: join(stagingDirectory, manifest.database.logicalPath),
        expectedFileDigest: manifest.database.envelopeFileDigest,
      })
    } catch {
      throw new PortableDatabaseRestoreError(
        'portable-restore-envelope',
        'portable database restore logical envelope is corrupt',
      )
    }
    const sourceContract = await sourceContractForRestore(
      manifest,
      options.contract,
      options.headContract,
      options.schemaHistory,
    )
    validateEnvelope(manifest, envelope, sourceContract)
    const verification = verifyLogicalDatabaseArtifactTree({
      artifactRoot: join(stagingDirectory, manifest.database.logicalPath),
      expectedManifestDigest: envelope.payload.logicalManifestDigest,
      expectedLegacyArchiveFileDigest: envelope.payload.legacyArchiveFileDigest,
      contract: sourceContract,
    })
    await options.inspectExtracted?.(stagingDirectory, verification)
    return Object.freeze({ manifest, envelope, verification })
  } finally {
    if (existsSync(stagingDirectory)) {
      rmSync(stagingDirectory, { recursive: true, force: true })
    }
  }
}

/** RFC-717: the incoming row count per logical table, as the verified logical manifest records it. */
export function logicalTableRows(
  verification: Pick<LogicalDatabaseArtifactVerification, 'manifest'>,
): Record<string, number> {
  return Object.fromEntries(
    verification.manifest.payload.tables.map((entry) => [entry.table, entry.rowCount]),
  )
}

/**
 * RFC-715 — the manifest, envelope and source contract of an archive already extracted into `stagingDirectory`
 * (the restore operation keeps its extraction for config, skills and captured worktrees).
 */
export async function readExtractedPortableDatabaseBackup(options: {
  readonly stagingDirectory: string
  readonly headContract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly contract: LogicalSchemaContract
}): Promise<{
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly sourceContract: LogicalSchemaContract
}> {
  const manifest = readManifest(options.stagingDirectory)
  if (manifest?.manifestVersion !== 2) {
    throw new PortableDatabaseRestoreError(
      'portable-restore-manifest',
      'portable database restore requires a valid V2 backup manifest',
    )
  }
  let envelope: LogicalDatabaseBackupEnvelope
  try {
    envelope = readLogicalDatabaseBackupEnvelope({
      artifactRoot: join(options.stagingDirectory, manifest.database.logicalPath),
      expectedFileDigest: manifest.database.envelopeFileDigest,
    })
  } catch {
    throw new PortableDatabaseRestoreError(
      'portable-restore-envelope',
      'portable database restore logical envelope is corrupt',
    )
  }
  const sourceContract = await sourceContractForRestore(
    manifest,
    options.contract,
    options.headContract,
    options.schemaHistory,
  )
  validateEnvelope(manifest, envelope, sourceContract)
  return Object.freeze({ manifest, envelope, sourceContract })
}

/** RFC-715 — replay an extracted archive into `target` (prepare → copy → metadata → finalize: target stage `verified`). */
export async function replayExtractedPortableDatabaseBackup(options: {
  readonly stagingDirectory: string
  readonly headContract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly contract: LogicalSchemaContract
  readonly restoreOperationId: string
  readonly target: LogicalDatabaseRestoreTarget
  readonly now?: () => number
}): Promise<LogicalDatabaseRestoreReceipt> {
  const { manifest, sourceContract } = await readExtractedPortableDatabaseBackup(options)
  return await restoreLogicalDatabaseBackup({
    headContract: options.headContract,
    artifactRoot: join(options.stagingDirectory, manifest.database.logicalPath),
    expectedEnvelopeFileDigest: manifest.database.envelopeFileDigest,
    restoreOperationId: options.restoreOperationId,
    contract: sourceContract,
    targetContract: options.contract,
    schemaHistory: options.schemaHistory,
    target: options.target,
    now: options.now,
  })
}
