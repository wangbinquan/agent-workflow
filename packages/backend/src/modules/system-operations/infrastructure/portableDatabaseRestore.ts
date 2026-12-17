import { persistenceDialect } from '@/platform/persistence/nativeDialect'
// RFC-349 — provider-neutral logical restore from a V2 platform backup.
// The target remains inactive: generation-pointer activation is a separate
// coordinator checkpoint after database and filesystem application both pass.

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
  type LogicalDatabaseRestoreProgress,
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

export interface PortableRestoreFilesystemAssets {
  apply(input: {
    readonly stagingDirectory: string
    readonly manifest: BackupManifestV2
  }): Promise<PortableRestoreFilesystemReceipt | void>
}

export interface PortableRestoreFilesystemReceipt {
  readonly config: boolean
  readonly skills: boolean
}

interface RestorePortableDatabaseBackupCommonOptions {
  readonly headContract: LogicalSchemaContract
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly tarballPath: string
  readonly appHome: string
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
  readonly filesystem: PortableRestoreFilesystemAssets
  readonly now?: () => number
  readonly onProgress?: (progress: LogicalDatabaseRestoreProgress) => void
}

export interface PortableRestoreTargetHandle {
  readonly target: LogicalDatabaseRestoreTarget
  afterApply?(input: PortableRestoreAfterApplyInput): Promise<void>
  close(): Promise<void>
}

export interface PortableRestoreAfterApplyInput {
  readonly stagingDirectory: string
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly receipt: LogicalDatabaseRestoreReceipt
}

export interface PortableRestoreTargetFactoryInput {
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
}

export type RestorePortableDatabaseBackupOptions = RestorePortableDatabaseBackupCommonOptions &
  (
    | Readonly<{
        target: LogicalDatabaseRestoreTarget
        openTarget?: never
      }>
    | Readonly<{
        target?: never
        openTarget(input: PortableRestoreTargetFactoryInput): Promise<PortableRestoreTargetHandle>
      }>
  )

export interface PortableDatabaseRestoreResult {
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly receipt: LogicalDatabaseRestoreReceipt
  readonly filesystem: PortableRestoreFilesystemReceipt
}

export interface InspectPortableDatabaseBackupOptions {
  readonly headContract: LogicalSchemaContract
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly tarballPath: string
  readonly appHome: string
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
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
  const stagingDirectory = join(
    options.appHome,
    'backups',
    `.logical-inspect-${options.restoreOperationId}-${crypto.randomUUID()}`,
  )
  mkdirSync(stagingDirectory, { recursive: true })
  try {
    await extractTarGz(options.tarballPath, stagingDirectory)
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
    return Object.freeze({ manifest, envelope, verification })
  } finally {
    if (existsSync(stagingDirectory)) {
      rmSync(stagingDirectory, { recursive: true, force: true })
    }
  }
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
  readonly onProgress?: (progress: LogicalDatabaseRestoreProgress) => void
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
    onProgress: options.onProgress,
  })
}

export async function restorePortableDatabaseBackup(
  options: RestorePortableDatabaseBackupOptions,
): Promise<PortableDatabaseRestoreResult> {
  const stagingDirectory = join(
    options.appHome,
    'backups',
    `.logical-restore-${options.restoreOperationId}`,
  )
  if (existsSync(stagingDirectory)) {
    rmSync(stagingDirectory, { recursive: true, force: true })
  }
  mkdirSync(stagingDirectory, { recursive: true })
  try {
    await extractTarGz(options.tarballPath, stagingDirectory)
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

    const opened =
      options.openTarget === undefined
        ? null
        : await options.openTarget({
            manifest,
            envelope,
            restoreOperationId: options.restoreOperationId,
            contract: options.contract,
          })
    const target = opened?.target ?? options.target
    if (target === undefined) {
      throw new PortableDatabaseRestoreError(
        'portable-restore-envelope',
        'portable database restore has no target adapter',
      )
    }
    try {
      const receipt = await restoreLogicalDatabaseBackup({
        headContract: options.headContract,
        artifactRoot: join(stagingDirectory, manifest.database.logicalPath),
        expectedEnvelopeFileDigest: manifest.database.envelopeFileDigest,
        restoreOperationId: options.restoreOperationId,
        contract: sourceContract,
        targetContract: options.contract,
        schemaHistory: options.schemaHistory,
        target,
        now: options.now,
        onProgress: options.onProgress,
      })
      const filesystem = (await options.filesystem.apply({ stagingDirectory, manifest })) ?? {
        config: false,
        skills: false,
      }
      await opened?.afterApply?.({ stagingDirectory, manifest, envelope, receipt })
      return Object.freeze({ manifest, envelope, receipt, filesystem: Object.freeze(filesystem) })
    } finally {
      await opened?.close()
    }
  } finally {
    if (existsSync(stagingDirectory)) {
      rmSync(stagingDirectory, { recursive: true, force: true })
    }
  }
}
