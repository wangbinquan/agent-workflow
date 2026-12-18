// RFC-716 — `restorePortableDatabaseBackup`, moved here from `modules/system-operations/infrastructure/
// portableDatabaseRestore.ts` (production-dead since RFC-715: the restore operation extracts once and replays the
// extracted archive). RFC-349 / RFC-359 T19h's round-trip and target-factory cases keep using it: extract the archive,
// read and validate its manifest / envelope / source contract (the production reader), replay the logical database into
// the target, apply the filesystem half, then the target's after-apply hook.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { extractTarGz } from '@/platform/persistence/archive'
import type { LogicalDatabaseBackupEnvelope } from '@/platform/persistence/logicalDatabaseExport'
import {
  restoreLogicalDatabaseBackup,
  type LogicalDatabaseRestoreProgress,
  type LogicalDatabaseRestoreReceipt,
  type LogicalDatabaseRestoreTarget,
} from '@/platform/persistence/logicalDatabaseRestore'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { BackupManifestV2 } from '@/platform/persistence/sqlite/systemBackupManifest'
import {
  PortableDatabaseRestoreError,
  readExtractedPortableDatabaseBackup,
} from '@/modules/system-operations/infrastructure/portableDatabaseRestore'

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

export interface PortableRestoreTargetHandle {
  readonly target: LogicalDatabaseRestoreTarget
  afterApply?(input: {
    readonly stagingDirectory: string
    readonly manifest: BackupManifestV2
    readonly envelope: LogicalDatabaseBackupEnvelope
    readonly receipt: LogicalDatabaseRestoreReceipt
  }): Promise<void>
  close(): Promise<void>
}

export interface PortableRestoreTargetFactoryInput {
  readonly manifest: BackupManifestV2
  readonly envelope: LogicalDatabaseBackupEnvelope
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
}

export type RestorePortableDatabaseBackupOptions = {
  readonly headContract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly tarballPath: string
  readonly appHome: string
  readonly restoreOperationId: string
  readonly contract: LogicalSchemaContract
  readonly filesystem: PortableRestoreFilesystemAssets
  readonly now?: () => number
  readonly onProgress?: (progress: LogicalDatabaseRestoreProgress) => void
} & (
  | Readonly<{ target: LogicalDatabaseRestoreTarget; openTarget?: never }>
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

export async function restorePortableDatabaseBackup(
  options: RestorePortableDatabaseBackupOptions,
): Promise<PortableDatabaseRestoreResult> {
  const stagingDirectory = join(
    options.appHome,
    'backups',
    `.logical-restore-${options.restoreOperationId}`,
  )
  if (existsSync(stagingDirectory)) rmSync(stagingDirectory, { recursive: true, force: true })
  mkdirSync(stagingDirectory, { recursive: true })
  try {
    await extractTarGz(options.tarballPath, stagingDirectory)
    const { manifest, envelope, sourceContract } = await readExtractedPortableDatabaseBackup({
      stagingDirectory,
      headContract: options.headContract,
      schemaHistory: options.schemaHistory,
      contract: options.contract,
    })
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
    if (target === undefined)
      throw new PortableDatabaseRestoreError(
        'portable-restore-envelope',
        'portable database restore has no target adapter',
      )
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
    if (existsSync(stagingDirectory)) rmSync(stagingDirectory, { recursive: true, force: true })
  }
}
