// RFC-716 — the SQLite halves of a backup: the portable snapshot of the live database (VACUUM INTO on a worker thread,
// then the logical export read from that immutable copy — moved from `platform/persistence/sqlite/systemProviderBackup
// .ts`'s `createBackup`), and the raw byte copies the pre-migration and pre-restore copies take. Platform keeps the
// neutral mechanisms (`vacuumIntoOffThread`, the raw payload); the use case is System Operations'.
// RFC-717: the archive envelope is System Operations' own (`portableBackupPayload.ts`), its members the owners'
// participants (`BackupArchiveMembers`, bound by bootstrap); every skills copy keeps symbolic links verbatim.
import type { Database } from 'bun:sqlite'
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/logicalDatabaseExport'
import { createFileDigestInput } from '@/platform/persistence/migration/fileDigestInput'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { fileSnapshotTrackerOf } from '@/platform/persistence/fileSnapshots'
import { liveSchemaOf } from '@/platform/persistence/sessionTables'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
import { assembleRawDbPayload } from '@/platform/persistence/sqlite/rawDbSnapshot'
import { copyTreePreservingLinks } from '@/platform/persistence/treeCopy'
import { readDbMigrationIdentity } from '@/platform/persistence/sqlite/systemBackupManifest'
import {
  readLiveSqliteGeneration,
  vacuumIntoOffThread,
} from '@/platform/persistence/sqlite/systemProviderBackup'
import type {
  BackupPayloadSummary,
  BackupSnapshotPort,
  RawCopyPort,
} from '../../application/ports/backupOperations'
import type { BackupArchiveMembers } from '../../application/ports/backupArchiveMembers'
import { assemblePortableBackupPayload, type PortableBackupPayload } from './portableBackupPayload'
import { readRestoreBinding } from './restoreBinding'

/** A portable snapshot of the live SQLite generation (the database client the session opened). */
export function createSqliteBackupSnapshot(input: {
  readonly appHome: string
  readonly contract: LogicalSchemaContract
  readonly db: DbClient
  /** RFC-717: the archive members (bootstrap binds the owners' participants). */
  readonly members: BackupArchiveMembers
}): BackupSnapshotPort {
  const { appHome, contract } = input
  return Object.freeze({
    provider: 'sqlite' as const,
    source() {
      const binding = readRestoreBinding(appHome)
      return { generationId: binding.generationId, pointerDigest: binding.pointerDigest }
    },
    async assemble(root, request): Promise<BackupPayloadSummary> {
      const generation = readLiveSqliteGeneration(appHome, contract.digest)
      const payload = await assemblePortableBackupPayload({
        root,
        appHome,
        kind: request.kind,
        includeWorktrees: request.includeWorktrees,
        createdAt: request.createdAt,
        db: input.db,
        members: input.members,
        async exportDatabase({ stagingDirectory, logicalArtifactRoot, operationId }) {
          const sqlite = (input.db as unknown as { $client: Database }).$client
          if (typeof sqlite?.exec !== 'function')
            throw new Error('backup: drizzle client does not expose $client')
          const dbDest = join(stagingDirectory, 'db.sqlite')
          // RFC-311 (audit L3-1): the whole-file copy runs on a worker thread with its own read-only connection so
          // the daemon's synchronous connection keeps serving. In-memory databases (tests) keep the same-thread path.
          const dbFile =
            (sqlite.query('PRAGMA database_list;').get() as { file?: string } | null)?.file ?? ''
          if (dbFile === '') sqlite.exec(`VACUUM INTO '${dbDest.replaceAll("'", "''")}'`)
          else await vacuumIntoOffThread(sqlite, dbFile, dbDest, fileSnapshotTrackerOf(input.db))
          // RFC-349: the portable payload is read from the immutable VACUUM snapshot, never from the live connection.
          // RFC-549: the meta tables come from the live schema the backed-up database was bound with.
          const metaTables = liveSchemaOf(input.db).history.metaTables
          const logicalSource = openSqliteLogicalSource({ path: dbDest, contract, metaTables })
          let logicalBackup: Awaited<ReturnType<typeof exportLogicalDatabaseArtifact>>
          try {
            const sourceSnapshot = await logicalSource.preflight()
            logicalBackup = await exportLogicalDatabaseArtifact({
              operationId,
              sourceProvider: 'sqlite',
              sourceGenerationId: generation.payload.generationId,
              source: {
                provider: 'sqlite',
                readMetadata: () => {
                  if (!logicalSource.readMetadata)
                    throw new Error('epoch2-metadata-source-required')
                  return logicalSource.readMetadata()
                },
                assertUnchanged: () => logicalSource.assertUnchanged(sourceSnapshot),
                readChunk: (table, afterKey, limit) =>
                  logicalSource.readChunk(table, afterKey, limit),
              },
              expectedTableRows: sourceSnapshot.tableRows,
              contract,
              metaTables,
              artifactRoot: logicalArtifactRoot,
              now: () => Date.now(),
            })
          } finally {
            await logicalSource.close()
          }
          return {
            migration: readDbMigrationIdentity(dbDest) ?? { lastHash: null, lastCreatedAt: null },
            database: {
              format: 'agent-workflow-logical-database-v1',
              provider: 'sqlite',
              sourceGenerationId: generation.payload.generationId,
              schemaDigest: contract.digest,
              logicalPath: 'database/logical',
              envelopeFileDigest: logicalBackup.envelopeFileDigest,
              rawSqlitePath: 'db.sqlite',
            },
          }
        },
      })
      return portablePayloadSummary(payload)
    },
  } satisfies BackupSnapshotPort)
}

/** The receipt half of an assembled portable payload (shared by both providers and the hosted builder). */
export function portablePayloadSummary(payload: PortableBackupPayload): BackupPayloadSummary {
  const manifest = payload.manifest
  return {
    manifest: {
      manifestVersion: 2,
      kind: manifest.kind,
      appVersion: manifest.appVersion,
      createdAt: manifest.createdAt,
      provider: manifest.database.provider,
      schemaDigest: manifest.database.schemaDigest,
      sourceGenerationId: manifest.database.sourceGenerationId,
      migration: manifest.migration,
    },
    members: {
      db: true,
      config: payload.contents.config,
      skillsFiles: payload.contents.skills,
      workflows: payload.contents.workflows,
      worktrees:
        payload.worktrees === null
          ? null
          : {
              captured: payload.worktrees.captured,
              skipped: payload.worktrees.skipped.map((entry) => ({
                taskId: entry.taskId,
                reason: entry.reason.slice(0, 500),
              })),
            },
    },
    snapshotAt: payload.snapshotAt,
    sourceIntegrity: null,
    source: null,
    migration: null,
    pairedWith: null,
  }
}

function countFiles(directory: string): number {
  if (!existsSync(directory)) return 0
  let count = 0
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true }))
      if (entry.isDirectory()) stack.push(join(current, entry.name))
      else count++
  }
  return count
}

async function fileDigest(path: string): Promise<string> {
  const hash = createSha256DigestBuilder()
  await createFileDigestInput().update(hash, path)
  return `sha256:${hash.digestHex()}`
}

/** Raw byte copies of the SQLite file (pre-migration, pre-restore) and of the configuration / skills (pre-restore-fs). */
export function createSqliteRawCopyPort(appHome: string): RawCopyPort {
  return Object.freeze({
    facts(dbPath) {
      try {
        const stat = statSync(dbPath)
        return stat.isFile() ? { sizeBytes: stat.size, mtimeMs: stat.mtimeMs } : null
      } catch {
        return null
      }
    },
    digest: fileDigest,
    async assembleDatabase(root, request) {
      const payload = assembleRawDbPayload({
        root,
        kind: request.kind,
        appHome,
        dbPath: request.dbPath,
        createdAt: request.createdAt,
      })
      const source =
        request.digest && payload.source !== null
          ? { ...payload.source, digest: await fileDigest(join(root, 'db.sqlite')) }
          : null
      return {
        integrity: payload.integrity,
        summary: {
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
            skillsFiles: payload.copied.skills ? countFiles(join(root, 'skills')) : 0,
            workflows: null,
            worktrees: null,
          },
          snapshotAt: request.createdAt,
          source,
        },
      }
    },
    hasFilesystemState: () =>
      existsSync(join(appHome, 'config.json')) || existsSync(join(appHome, 'skills')),
    async assembleFilesystem(root) {
      // RFC-213 impl-gate P1-4: the FILESYSTEM state a restore destroys — config.json and skills/ (no manifest, as
      // before: `pre-restore-fs-<epochMs>.tar.gz`).
      mkdirSync(root, { recursive: true })
      const config = existsSync(join(appHome, 'config.json'))
      if (config) cpSync(join(appHome, 'config.json'), join(root, 'config.json'))
      const skills = existsSync(join(appHome, 'skills'))
      if (skills) copyTreePreservingLinks(join(appHome, 'skills'), join(root, 'skills'))
      return {
        manifest: null,
        members: {
          db: false,
          config,
          skillsFiles: skills ? countFiles(join(root, 'skills')) : 0,
          workflows: null,
          worktrees: null,
        },
        snapshotAt: null,
        sourceIntegrity: null,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  } satisfies RawCopyPort)
}
