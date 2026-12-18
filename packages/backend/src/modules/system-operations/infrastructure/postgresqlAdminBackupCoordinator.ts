// RFC-349 — System Operations' backup of a live PostgreSQL generation. The active database contributes only logical
// chunks (one repeatable-read snapshot); the archive envelope, the publication, the receipt and the attempt records are
// the backup use case's (RFC-716), the same as SQLite's.
//
// RFC-359 W9：备份的「应用侧资产」（workflow YAML、live worktree）没有 provider 差异；本文件只保留真正按引擎分叉的那一半
// ——逻辑快照的取法。RFC-717: those members are their owners' participants (`BackupArchiveMembers`, bound by bootstrap).
// RFC-716: `postgresqlProviderBackup.ts` merged here (one adapter, one file); its two error codes nobody threw are gone.

import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { readDatabaseGeneration } from '@/platform/persistence/generationStore'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/logicalDatabaseExport'
import {
  openPostgresqlLogicalSource,
  type PostgresqlLogicalSource,
} from '@/platform/persistence/postgresqlLogicalSource'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { AdminBackupCoordinatorPort } from '../application/ports/adminBackupCoordinator'
import type { BackupSnapshotPort } from '../application/ports/backupOperations'
import type { BackupArchiveMembers } from '../application/ports/backupArchiveMembers'
import { assemblePortableBackupPayload } from './local/portableBackupPayload'
import { createLocalBackupPort } from '../application/backupOperations'
import { createLocalBackupOperations } from './local/localBackupOperations'
import { portablePayloadSummary } from './local/sqliteBackupSnapshot'
import { readRestoreBinding } from './local/restoreBinding'

export class PostgresqlProviderBackupError extends Error {
  constructor(
    public readonly code: 'postgresql-backup-generation',
    message: string,
  ) {
    super(message)
    this.name = 'PostgresqlProviderBackupError'
  }
}

type PostgresqlLogicalSourceFactory = (input: {
  readonly runtime: PostgresqlDatabaseRuntime
  readonly generationId: string
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
}) => Promise<PostgresqlLogicalSource>

export interface CreatePostgresqlBackupSnapshotOptions {
  /** RFC-549: the binary's schema history. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly runtime: PostgresqlDatabaseRuntime
  /** The provider-neutral client the members read (workflow rows, live task rows). */
  readonly db: PersistenceDb
  /** RFC-717: the archive members (bootstrap binds the owners' participants). */
  readonly members: BackupArchiveMembers
  readonly appHome: string
  readonly operationsRoot?: string
  readonly generationPointerPath?: string
  readonly contract: LogicalSchemaContract
  /** Infrastructure test seam; production always uses the repeatable-read source. */
  readonly openLogicalSource?: PostgresqlLogicalSourceFactory
}

/** The portable snapshot of the live PostgreSQL generation (the pointer must name the runtime's generation). */
export function createPostgresqlBackupSnapshot(
  options: CreatePostgresqlBackupSnapshotOptions,
): BackupSnapshotPort {
  const contract = options.contract
  return Object.freeze({
    provider: 'postgresql' as const,
    source() {
      const binding = readRestoreBinding(options.appHome)
      return { generationId: binding.generationId, pointerDigest: binding.pointerDigest }
    },
    async assemble(root, request) {
      const generation = readDatabaseGeneration({
        pointerPath:
          options.generationPointerPath ?? join(options.appHome, 'database-generation.json'),
        migrationsDir: options.operationsRoot ?? join(options.appHome, 'database-migrations'),
        expectedSchemaDigest: contract.digest,
      }).payload
      if (
        generation.provider !== options.runtime.provider ||
        options.runtime.generationId !== generation.generationId
      )
        throw new PostgresqlProviderBackupError(
          'postgresql-backup-generation',
          'backup requires the active PostgreSQL generation',
        )
      const sourceFactory = options.openLogicalSource ?? openPostgresqlLogicalSource
      const payload = await assemblePortableBackupPayload({
        root,
        appHome: options.appHome,
        kind: request.kind,
        includeWorktrees: request.includeWorktrees,
        createdAt: request.createdAt,
        db: options.db,
        members: options.members,
        async exportDatabase({ logicalArtifactRoot, operationId }) {
          const source = await sourceFactory({
            runtime: options.runtime,
            generationId: generation.generationId,
            contract,
            schemaHistory: options.schemaHistory,
          })
          let receipt: Awaited<ReturnType<typeof exportLogicalDatabaseArtifact>>
          try {
            const snapshot = await source.preflight()
            receipt = await exportLogicalDatabaseArtifact({
              operationId,
              sourceProvider: 'postgresql',
              sourceGenerationId: generation.generationId,
              source: {
                provider: 'postgresql',
                readMetadata: () => {
                  if (!source.readMetadata) throw new Error('epoch2-metadata-source-required')
                  return source.readMetadata()
                },
                assertUnchanged: () => source.assertUnchanged(snapshot),
                readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
              },
              expectedTableRows: snapshot.tableRows,
              contract,
              metaTables: options.schemaHistory.metaTables,
              artifactRoot: logicalArtifactRoot,
              now: () => Date.now(),
            })
          } finally {
            await source.close()
          }
          return {
            // PostgreSQL restore is gated by the logical schema digest rather than the immutable SQLite Drizzle
            // migration-axis compatibility field.
            migration: { lastHash: null, lastCreatedAt: null },
            database: {
              format: 'agent-workflow-logical-database-v1',
              provider: 'postgresql',
              sourceGenerationId: generation.generationId,
              schemaDigest: contract.digest,
              logicalPath: 'database/logical',
              envelopeFileDigest: receipt.envelopeFileDigest,
              rawSqlitePath: null,
            },
          }
        },
      })
      return portablePayloadSummary(payload)
    },
  } satisfies BackupSnapshotPort)
}

/**
 * RFC-432: a deployment's PostgreSQL backup coordinator factory — the standalone selection is this local one (manual
 * and scheduled backups through the backup use case; the preparation participant runs for both, RFC-426); a hosted
 * deployment selects its platform backup instead.
 */
export function createPostgresqlAdminBackupCoordinator(input: {
  readonly headContract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly contract: LogicalSchemaContract
  readonly runtime: PostgresqlDatabaseRuntime
  /** Provider-neutral client for the application-owned rows the archive carries. */
  readonly db: PersistenceDb
  /** RFC-717: the archive members (bootstrap binds the owners' participants). */
  readonly members: BackupArchiveMembers
  readonly appHome: string
  /** Application-owned preparation such as portable asset consistency checks. */
  readonly prepare?: () => Promise<void> | void
  /** Infrastructure test seam; production builds the PostgreSQL snapshot above. */
  readonly snapshot?: (options: CreatePostgresqlBackupSnapshotOptions) => BackupSnapshotPort
}): AdminBackupCoordinatorPort {
  const snapshotOptions: CreatePostgresqlBackupSnapshotOptions = {
    schemaHistory: input.schemaHistory,
    runtime: input.runtime,
    db: input.db,
    members: input.members,
    appHome: input.appHome,
    contract: input.contract,
  }
  const operations = createLocalBackupOperations({
    appHome: input.appHome,
    snapshot: () => (input.snapshot ?? createPostgresqlBackupSnapshot)(snapshotOptions),
    prepare: async () => {
      await input.prepare?.()
    },
  })
  // The deployment's scheduled backup asks this port for `SCHEDULED_BACKUP_REQUEST`: it prepares, as RFC-426 wants.
  return createLocalBackupPort(operations)
}
